import swagger from '@fastify/swagger';
import Fastify from 'fastify';
import { authPlugin } from './auth.js';
import { config } from './config.js';
import { pool } from './db.js';
import { registerErrorHandling } from './errors.js';
import authRoutes from './modules/auth/routes.js';
import evalRoutes from './modules/eval/routes.js';
import opsRoutes from './modules/ops/routes.js';
import orderRoutes from './modules/orders/routes.js';
import paymentRoutes from './modules/payments/routes.js';
import riderRoutes from './modules/riders/routes.js';
import supportRoutes from './modules/support/routes.js';
import trackingRoutes from './modules/tracking/routes.js';
import { redis } from './redis.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

const DOCS_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Tomato Live API</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: '/docs/json', dom_id: '#ui', persistAuthorization: true })</script>
</body></html>`;

export async function buildApp() {
  const app = Fastify({
    logger: { level: config.logLevel },
    trustProxy: true,
    bodyLimit: 256 * 1024,
    ajv: { customOptions: { removeAdditional: true, coerceTypes: 'array', useDefaults: true } },
  });

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body as string;
    if (!body) return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch {
      const err = Object.assign(new Error('Body is not valid JSON'), { statusCode: 400, code: 'INVALID_JSON' });
      done(err, undefined);
    }
  });

  registerErrorHandling(app);

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Live',
        version: '1.0.0',
        description: 'Order dispatch and live tracking backend. Errors always look like `{ "error": { "code", "message", "details" } }`.',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(authPlugin);

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(trackingRoutes);
  await app.register(riderRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(opsRoutes);
  if (config.evalEnabled) await app.register(evalRoutes);

  app.get('/docs', { schema: { hide: true } }, (_req, reply) => reply.type('text/html').send(DOCS_HTML));
  app.get('/docs/json', { schema: { hide: true } }, () => app.swagger());

  app.get('/health', { schema: { hide: true } }, async (_req, reply) => {
    const [db, cache] = await Promise.allSettled([pool.query('SELECT 1'), redis.ping()]);
    const ok = db.status === 'fulfilled' && cache.status === 'fulfilled';
    return reply.status(ok ? 200 : 503).send({ ok, db: db.status === 'fulfilled', redis: cache.status === 'fulfilled' });
  });

  app.get('/', { schema: { hide: true } }, () => ({ name: 'tomato-live', docs: '/docs', health: '/health' }));

  return app;
}
