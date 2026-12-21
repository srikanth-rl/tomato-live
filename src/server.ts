import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate, pool } from './db.js';
import { ensureAdmin } from './modules/auth/routes.js';
import { dispatchQueue } from './modules/dispatch/queue.js';
import { startDispatch } from './modules/dispatch/worker.js';
import { redis, subscriber } from './redis.js';

await migrate();
await ensureAdmin();

const app = await buildApp();
const stopDispatch = config.runWorkers ? startDispatch(app.log) : async () => {};

await app.listen({ port: config.port, host: config.host });

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await stopDispatch();
  await app.close();
  await dispatchQueue().close();
  await Promise.allSettled([pool.end(), redis.quit(), subscriber.quit()]);
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
