import { Type, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import { keys } from '../../redis.js';
import { bearer, errorResponses, IdParams } from '../../schemas.js';
import { loadOrder, viewOrder } from '../orders/service.js';
import { listen } from './hub.js';

const TERMINAL = new Set(['DELIVERED', 'CANCELLED']);

export default async function trackingRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['tracking'],
        summary: 'Server-Sent Events stream of status, rider location and ETA',
        description:
          'Events: `snapshot` (full order on connect), `status` (state change or rider assigned), `location` (rider ping with eta_seconds), ' +
          '`dispatch` (offer sent to a rider), `rider_offline`. The stream closes after DELIVERED or CANCELLED. ' +
          'Browsers can pass the JWT as `?token=` because EventSource cannot set headers.',
        security: bearer,
        params: IdParams,
        querystring: Type.Object({ token: Type.Optional(Type.String()) }),
        response: errorResponses,
      },
      config: { rateLimit: 120 },
      onRequest: app.authorize(),
    },
    async (req, reply) => {
      const order = await loadOrder(req.params.id, req.user);
      const backlog: string[] = [];
      let live = false;
      const deliver = (message: string) => {
        if (res.writableEnded) return;
        const evt = JSON.parse(message);
        send(evt.type ?? 'message', message);
        if (evt.type === 'status' && TERMINAL.has(evt.status)) res.end();
      };
      const unlisten = TERMINAL.has(order.status)
        ? async () => {}
        : await listen(keys.orderChannel(order.id), (m) => (live ? deliver(m) : backlog.push(m)));
      const snapshot = await viewOrder(order);

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      const send = (event: string, data: string) => res.write(`event: ${event}\ndata: ${data}\n\n`);
      res.write('retry: 3000\n\n');
      send('snapshot', JSON.stringify(snapshot));
      if (TERMINAL.has(order.status)) {
        res.end();
        return;
      }

      live = true;
      backlog.splice(0).forEach(deliver);
      let closed = false;
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        void unlisten();
      };
      res.on('close', cleanup);
      res.on('finish', cleanup);
    },
  );
}
