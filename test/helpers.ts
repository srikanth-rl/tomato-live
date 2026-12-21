process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5433/tomato_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6380/1';
process.env.EVAL_ENABLED = 'true';
process.env.LOG_LEVEL = 'silent';
process.env.RATE_LIMIT_ENABLED = 'false';
process.env.OFFER_TTL_SEC ??= '3';
process.env.DISPATCH_RETRY_MS ??= '300';
process.env.ANTHROPIC_API_KEY = '';

const SECRET = 'whsec_aiopen_r2_test';
export const NEAR = { lat: 12.9716, lng: 77.5946 };

export interface Res<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export interface Actors {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
  admin: { id: string; token: string };
}

export async function startServer() {
  const { migrate, pool } = await import('../src/db.js');
  const { redis, subscriber } = await import('../src/redis.js');
  await migrate();
  await pool.query('TRUNCATE payment_events, order_events, offers, orders, riders, users CASCADE');
  await redis.flushdb();

  const { buildApp } = await import('../src/app.js');
  const { startDispatch } = await import('../src/modules/dispatch/worker.js');
  const { dispatchQueue } = await import('../src/modules/dispatch/queue.js');
  const app = await buildApp();
  const stop = startDispatch(app.log);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  const call = async <T = any>(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {}): Promise<Res<T>> => {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const payload = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: payload });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  };

  const close = async () => {
    await stop();
    await app.close();
    await dispatchQueue().close();
    await Promise.allSettled([pool.end(), redis.quit(), subscriber.quit()]);
  };

  return { app, base, call, close, pool, redis };
}

export type Server = Awaited<ReturnType<typeof startServer>>;

export async function signedWebhook(s: Server, event: unknown, t = Math.floor(Date.now() / 1000)) {
  const { sign } = await import('../src/modules/payments/signature.js');
  const raw = JSON.stringify(event);
  return s.call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': sign(SECRET, raw, t) } });
}

export const actors = (s: Server, body: Record<string, unknown>) => s.call<Actors>('POST', '/api/eval/actors', { body: { near: NEAR, ...body } });

let seq = 0;
export async function placeOrder(s: Server, customer: { token: string }, restaurantId: string, key = `k-${Date.now()}-${++seq}`) {
  return s.call('POST', '/api/orders', {
    token: customer.token,
    headers: { 'idempotency-key': key },
    body: { restaurant_id: restaurantId, items: [{ name: 'Masala Dosa', quantity: 2, price: 120 }] },
  });
}

export async function pay(s: Server, order: { id: string; total: number }) {
  return signedWebhook(s, { id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
}

export async function readyOrder(s: Server, a: Actors, customerIdx = 0, restaurantIdx = 0) {
  const restaurant = a.restaurants[restaurantIdx];
  const { body: order } = await placeOrder(s, a.customers[customerIdx], restaurant.id);
  await pay(s, order);
  await s.call('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'ACCEPTED' } });
  const ready = await s.call('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'READY' } });
  if (ready.status !== 200) throw new Error(`could not ready order: ${JSON.stringify(ready.body)}`);
  return order as { id: string; total: number };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 10_000, everyMs = 100): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(everyMs);
  }
  throw new Error('condition not met in time');
}
