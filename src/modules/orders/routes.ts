import { Type, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import { query } from '../../db.js';
import { badRequest } from '../../errors.js';
import { bearer, errorResponses, IdParams, LatLng, OrderBody, Uuid } from '../../schemas.js';
import { changeStatus, createOrder, loadOrder, STATUSES, toJson, viewOrder, type OrderRow, type Status } from './service.js';

const Item = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  item_id: Type.Optional(Type.String({ maxLength: 64 })),
  quantity: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  qty: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  price: Type.Optional(Type.Number({ minimum: 0, maximum: 100_000 })),
  unit_price: Type.Optional(Type.Number({ minimum: 0, maximum: 100_000 })),
});

const CreateOrder = Type.Object({
  restaurant_id: Uuid,
  items: Type.Optional(Type.Array(Item, { minItems: 1, maxItems: 50 })),
  delivery: Type.Optional(LatLng),
  dropoff: Type.Optional(LatLng),
  delivery_location: Type.Optional(LatLng),
  total: Type.Optional(Type.Number({ minimum: 0, maximum: 1_000_000 })),
  notes: Type.Optional(Type.String({ maxLength: 500 })),
}, { examples: [{ restaurant_id: '00000000-0000-0000-0000-000000000000', items: [{ name: 'Masala Dosa', quantity: 2, price: 120 }], delivery: { lat: 12.975, lng: 77.6 } }] });

const StatusChange = Type.Object({
  status: Type.String({ description: `One of ${STATUSES.join(', ')}` }),
  reason: Type.Optional(Type.String({ maxLength: 300 })),
}, { examples: [{ status: 'ACCEPTED' }] });

const ListQuery = Type.Object({
  status: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 20 })),
});

export default async function orderRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  app.post(
    '/api/orders',
    {
      schema: {
        tags: ['orders'],
        summary: 'Place an order (idempotent per customer + Idempotency-Key)',
        security: bearer,
        headers: Type.Object({ 'idempotency-key': Type.String({ minLength: 1, maxLength: 255 }) }),
        body: CreateOrder,
        response: { 201: OrderBody, ...errorResponses, 422: errorResponses[400] },
      },
      onRequest: app.authorize('customer'),
    },
    async (req, reply) => {
      const { order, replayed } = await createOrder(req.user.sub, req.headers['idempotency-key'], req.body);
      reply.header('idempotent-replayed', String(replayed));
      return reply.status(201).send(toJson(order));
    },
  );

  app.get(
    '/api/orders',
    { schema: { tags: ['orders'], summary: 'List orders visible to the caller', security: bearer, querystring: ListQuery }, onRequest: app.authorize() },
    async (req) => {
      const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[req.user.role];
      const params: unknown[] = [req.query.limit ?? 20];
      const where: string[] = [];
      if (col) where.push(`${col} = $${params.push(req.user.sub)}`);
      if (req.query.status) where.push(`status = $${params.push(req.query.status.toUpperCase())}`);
      const { rows } = await query<OrderRow>(
        `SELECT * FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT $1`,
        params,
      );
      return { orders: rows.map((o) => toJson(o)) };
    },
  );

  app.get(
    '/api/orders/:id',
    { schema: { tags: ['orders'], summary: 'Get an order with live ETA', security: bearer, params: IdParams, response: { 200: OrderBody, ...errorResponses } }, onRequest: app.authorize() },
    async (req) => viewOrder(await loadOrder(req.params.id, req.user)),
  );

  app.post(
    '/api/orders/:id/status',
    {
      schema: {
        tags: ['orders'],
        summary: 'Move an order through PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED, or CANCELLED',
        description:
          'Restaurant: ACCEPTED (after payment), READY, CANCELLED (before READY). Rider: PICKED_UP, DELIVERED (assigned rider only). ' +
          'Customer: CANCELLED before READY. Admin: any legal move. Illegal moves return 409 ILLEGAL_TRANSITION.',
        security: bearer,
        params: IdParams,
        body: StatusChange,
        response: { 200: OrderBody, ...errorResponses },
      },
      onRequest: app.authorize(),
    },
    async (req) => {
      const next = req.body.status.toUpperCase() as Status;
      if (!STATUSES.includes(next)) {
        throw badRequest(`Unknown status ${req.body.status}`, [{ field: 'status', message: `must be one of ${STATUSES.join(', ')}` }]);
      }
      return changeStatus(req.params.id, req.user, next, req.body.reason);
    },
  );
}
