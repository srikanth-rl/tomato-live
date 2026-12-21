import { Type, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import type { Principal } from '../../auth.js';
import { query } from '../../db.js';
import { forbidden, notFound } from '../../errors.js';
import { bearer, errorResponses, IdParams, OrderBody, Uuid } from '../../schemas.js';
import { acceptOffer, declineOffer, pendingOffers } from '../dispatch/service.js';
import { getFix, recordPing } from './locations.js';

const Ping = Type.Object({
  lat: Type.Number({ minimum: -90, maximum: 90 }),
  lng: Type.Number({ minimum: -180, maximum: 180 }),
  speed: Type.Optional(Type.Number({ minimum: 0, maximum: 60, description: 'metres per second' })),
  heading: Type.Optional(Type.Number({ minimum: 0, maximum: 360 })),
}, { examples: [{ lat: 12.9716, lng: 77.5946, speed: 5 }] });

const OfferParams = Type.Object({ id: Uuid, offerId: Uuid });

const self = (p: Principal, riderId: string, allowAdmin = true) => {
  if (p.sub === riderId || (allowAdmin && p.role === 'admin')) return;
  throw forbidden('Riders can only act on their own account');
};

export default async function riderRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  app.post(
    '/api/riders/:id/location',
    {
      schema: { tags: ['riders'], summary: 'Location ping (every ~5s); silence for 60s marks the rider offline', security: bearer, params: IdParams, body: Ping, response: errorResponses },
      config: { rateLimit: 120 },
      onRequest: app.authorize('rider'),
    },
    async (req, reply) => {
      self(req.user, req.params.id, false);
      return reply.status(202).send(await recordPing(req.params.id, req.body));
    },
  );

  app.get(
    '/api/riders/:id',
    { schema: { tags: ['riders'], summary: 'Rider presence, load and last fix', security: bearer, params: IdParams, response: errorResponses }, onRequest: app.authorize('rider', 'admin') },
    async (req) => {
      self(req.user, req.params.id);
      const [{ rows }, fix] = await Promise.all([
        query(
          `SELECT r.capacity, r.load, COALESCE(array_agg(o.id) FILTER (WHERE o.id IS NOT NULL), '{}') AS active_orders
             FROM riders r LEFT JOIN orders o ON o.rider_id = r.user_id AND o.status IN ('READY', 'PICKED_UP')
            WHERE r.user_id = $1 GROUP BY r.user_id`,
          [req.params.id],
        ),
        getFix(req.params.id),
      ]);
      if (!rows[0]) throw notFound('Rider');
      return {
        id: req.params.id,
        ...rows[0],
        online: fix?.online ?? false,
        location: fix ? { lat: fix.lat, lng: fix.lng, at: new Date(fix.ts).toISOString() } : null,
      };
    },
  );

  app.get(
    '/api/riders/:id/offers',
    { schema: { tags: ['dispatch'], summary: 'Pending offers for a rider (each expires 30s after it is made)', security: bearer, params: IdParams, response: errorResponses }, onRequest: app.authorize('rider', 'admin') },
    async (req) => {
      self(req.user, req.params.id);
      return { offers: await pendingOffers(req.params.id) };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      schema: {
        tags: ['dispatch'],
        summary: 'Accept an offer; exactly one rider can win an order and never beyond capacity',
        security: bearer,
        params: OfferParams,
        response: { 200: OrderBody, ...errorResponses },
      },
      onRequest: app.authorize('rider'),
    },
    async (req) => {
      self(req.user, req.params.id, false);
      return acceptOffer(req.params.id, req.params.offerId);
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    { schema: { tags: ['dispatch'], summary: 'Decline an offer so it moves to the next rider now', security: bearer, params: OfferParams, response: errorResponses }, onRequest: app.authorize('rider') },
    async (req) => {
      self(req.user, req.params.id, false);
      return declineOffer(req.params.id, req.params.offerId);
    },
  );
}
