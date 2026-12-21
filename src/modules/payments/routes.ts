import { Type, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import { config } from '../../config.js';
import { tx } from '../../db.js';
import { AppError, badRequest, conflict } from '../../errors.js';
import { publishOrderEvent, redis } from '../../redis.js';
import { errorResponses } from '../../schemas.js';
import { verifySignature } from './signature.js';

interface PaymentEvent {
  id?: unknown;
  type?: unknown;
  data?: { order_id?: unknown; amount?: unknown };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function paymentRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['payments'],
        summary: 'Mock payment provider webhook',
        description:
          'Header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Bad or stale (>5 min) signatures -> 401. ' +
          'A byte-identical replay -> 409 REPLAYED. A re-signed duplicate of an already processed event id -> 200 with duplicate=true and no side effects.',
        headers: Type.Object({ 'x-signature': Type.Optional(Type.String()) }),
        response: { ...errorResponses, 422: errorResponses[400] },
      },
    },
    async (req, reply) => {
      const raw = req.rawBody ?? '';
      const { signature } = verifySignature(req.headers['x-signature'], raw, config.webhookSecret, config.webhookToleranceSec);
      const fresh = await redis.set(`whsig:${signature}`, '1', 'EX', config.webhookToleranceSec * 2, 'NX');
      if (!fresh) throw conflict('REPLAYED', 'This signed delivery was already received');

      const evt = req.body as PaymentEvent;
      if (typeof evt?.id !== 'string' || !evt.id || typeof evt.type !== 'string') throw badRequest('Event needs id and type');
      const orderId = evt.data?.order_id;
      const amount = Number(evt.data?.amount);
      const needsOrder = evt.type === 'payment.succeeded' || evt.type === 'payment.failed';
      if (needsOrder && (typeof orderId !== 'string' || !UUID.test(orderId))) throw badRequest('data.order_id must be an order id');
      if (evt.type === 'payment.succeeded' && !Number.isFinite(amount)) throw badRequest('data.amount must be a number');

      const outcome = await tx(async (c) => {
        const inserted = await c.query(
          `INSERT INTO payment_events (id, type, order_id, amount, outcome) VALUES ($1, $2, $3, $4, 'received')
           ON CONFLICT (id) DO NOTHING RETURNING id`,
          [evt.id, evt.type, needsOrder ? orderId : null, Number.isFinite(amount) ? amount : null],
        );
        if (!inserted.rowCount) return 'duplicate';
        if (!needsOrder) return 'ignored';

        const { rows } = await c.query('SELECT id, status, total, payment_status FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
        const order = rows[0];
        if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');

        let result: string;
        if (evt.type === 'payment.failed') {
          result = order.payment_status === 'PENDING' ? 'failed' : 'ignored';
          if (result === 'failed') await c.query(`UPDATE orders SET payment_status = 'FAILED', updated_at = now() WHERE id = $1`, [orderId]);
        } else if (Math.abs(amount - order.total) > 0.005) {
          throw new AppError(422, 'AMOUNT_MISMATCH', `Paid ${amount} but order total is ${order.total}`);
        } else if (order.payment_status === 'PAID') {
          result = 'already_paid';
        } else if (order.status === 'CANCELLED') {
          result = 'refund_required';
        } else {
          await c.query(`UPDATE orders SET payment_status = 'PAID', paid_at = now(), updated_at = now() WHERE id = $1`, [orderId]);
          result = 'paid';
        }
        await c.query('UPDATE payment_events SET outcome = $2 WHERE id = $1', [evt.id, result]);
        await c.query(`INSERT INTO order_events (order_id, type, data) VALUES ($1, $2, $3)`, [
          orderId,
          `payment_${result}`,
          { event_id: evt.id, amount },
        ]);
        return result;
      });

      if (outcome === 'paid') await publishOrderEvent(orderId as string, { type: 'status', status: 'PLACED', event: 'payment_succeeded', payment_status: 'PAID' });
      return reply.status(200).send({ received: true, duplicate: outcome === 'duplicate', outcome });
    },
  );
}
