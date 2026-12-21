import { Type, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import { query } from '../../db.js';
import { bearer, errorResponses, IdParams } from '../../schemas.js';
import { currentSurge } from '../dispatch/service.js';
import type { OrderRow } from '../orders/service.js';
import { onlineCount } from '../riders/locations.js';
import { analyze } from '../support/delays.js';
import { listenerCount } from '../tracking/hub.js';

const DelayQuery = Type.Object({
  scope: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('recent')], { default: 'open' })),
  only_late: Type.Optional(Type.Boolean({ default: true })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 100 })),
});

export default async function opsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  app.get(
    '/api/ops/delays',
    {
      schema: {
        tags: ['ops'],
        summary: 'Late and at-risk orders with classified delay reasons',
        description: '`scope=open` checks undelivered orders; `scope=recent` checks orders from the last 24h.',
        security: bearer,
        querystring: DelayQuery,
        response: errorResponses,
      },
      onRequest: app.authorize('admin'),
    },
    async (req) => {
      const recent = req.query.scope === 'recent';
      const { rows } = await query<OrderRow>(
        recent
          ? `SELECT * FROM orders WHERE created_at > now() - interval '24 hours' ORDER BY created_at DESC LIMIT $1`
          : `SELECT * FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY created_at LIMIT $1`,
        [req.query.limit ?? 100],
      );
      const reports = (await analyze(rows)).filter((r) => req.query.only_late === false || r.late || r.at_risk);
      const by_reason: Record<string, number> = {};
      for (const r of reports) by_reason[r.primary_reason] = (by_reason[r.primary_reason] ?? 0) + 1;
      reports.sort((a, b) => b.minutes_late - a.minutes_late);
      return { checked: rows.length, flagged: reports.length, by_reason, orders: reports };
    },
  );

  app.get(
    '/api/ops/orders/:id/delay',
    { schema: { tags: ['ops'], summary: 'Delay classification for one order', security: bearer, params: IdParams, response: errorResponses }, onRequest: app.authorize('admin') },
    async (req, reply) => {
      const { rows } = await query<OrderRow>('SELECT * FROM orders WHERE id = $1', [req.params.id]);
      if (!rows[0]) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Order not found' } });
      return (await analyze(rows))[0];
    },
  );

  app.get(
    '/api/ops/stats',
    { schema: { tags: ['ops'], summary: 'Live dispatch health', security: bearer, response: errorResponses }, onRequest: app.authorize('admin') },
    async () => {
      const [{ rows }, online] = await Promise.all([
        query(
          `SELECT
             (SELECT count(*) FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS waiting_for_rider,
             (SELECT count(*) FROM offers WHERE status = 'PENDING') AS pending_offers,
             (SELECT count(*) FROM orders WHERE status IN ('READY', 'PICKED_UP') AND rider_id IS NOT NULL) AS in_delivery,
             (SELECT count(*) FROM riders WHERE load >= capacity) AS riders_full,
             (SELECT count(*) FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) d) AS double_assigned,
             (SELECT count(*) FROM riders WHERE load > capacity) AS over_capacity`,
        ),
        onlineCount(),
      ]);
      return { ...rows[0], riders_online: online, surge: currentSurge(), sse_listeners: listenerCount() };
    },
  );
}
