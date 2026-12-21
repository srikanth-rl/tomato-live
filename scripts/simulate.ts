import { createHmac } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({
  options: {
    base: { type: 'string', default: process.env.BASE_URL ?? 'http://localhost:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    restaurants: { type: 'string', default: '20' },
    customers: { type: 'string', default: '80' },
    window: { type: 'string', default: '60' },
    speedup: { type: 'string', default: '20' },
    secret: { type: 'string', default: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test' },
  },
});

const BASE = opt.base!.replace(/\/$/, '');
const N_ORDERS = Number(opt.orders);
const WINDOW_MS = Number(opt.window) * 1000;
const SPEED_MPS = 6 * Number(opt.speedup);
const NEAR = { lat: 12.9716, lng: 77.5946 };

type P = { lat: number; lng: number };
interface Actor { id: string; token: string; capacity?: number; location?: P }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] : NaN);

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function step(from: P, to: P, metres: number): [P, boolean] {
  const dy = (to.lat - from.lat) * 111_320;
  const dx = (to.lng - from.lng) * 111_320 * Math.cos((from.lat * Math.PI) / 180);
  const d = Math.hypot(dx, dy);
  if (d <= metres) return [to, true];
  const f = metres / d;
  return [{ lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f }, false];
}

const stats = {
  placed: 0, paid: 0, ready: 0, assigned: 0, delivered: 0, errors: 0,
  acceptConflicts: 0, readyAt: new Map<string, number>(), assignMs: [] as number[], winners: new Map<string, Set<string>>(),
  maxLoadSeen: 0, capacityViolations: 0, sseEvents: 0, sseLocations: 0,
};

let running = true;

async function riderAgent(r: Actor) {
  let pos = r.location ?? NEAR;
  const jobs = new Map<string, { pickup: P; drop: P; picked: boolean }>();
  let lastPing = 0;

  while (running) {
    const now = Date.now();
    const offers = await call('GET', `/api/riders/${r.id}/offers`, r.token);
    for (const o of offers.body?.offers ?? []) {
      const res = await call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
      if (res.status === 200) {
        jobs.set(o.order_id, { pickup: res.body.pickup, drop: res.body.delivery, picked: false });
        const set = stats.winners.get(o.order_id) ?? new Set();
        set.add(r.id);
        stats.winners.set(o.order_id, set);
        stats.assigned++;
        const readyAt = stats.readyAt.get(o.order_id);
        if (readyAt) stats.assignMs.push(Date.now() - readyAt);
        stats.maxLoadSeen = Math.max(stats.maxLoadSeen, jobs.size);
        if (jobs.size > (r.capacity ?? 2)) stats.capacityViolations++;
      } else stats.acceptConflicts++;
    }

    const [orderId, job] = [...jobs.entries()].find(([, j]) => !j.picked) ?? [...jobs.entries()][0] ?? [];
    if (orderId && job) {
      const [next, arrived] = step(pos, job.picked ? job.drop : job.pickup, SPEED_MPS);
      pos = next;
      if (arrived) {
        const status = job.picked ? 'DELIVERED' : 'PICKED_UP';
        const res = await call('POST', `/api/orders/${orderId}/status`, r.token, { status });
        if (res.status === 200 && status === 'PICKED_UP') job.picked = true;
        else if (res.status === 200) {
          jobs.delete(orderId);
          stats.delivered++;
        } else stats.errors++;
      }
    }
    if (now - lastPing >= 5000) {
      lastPing = now;
      await call('POST', `/api/riders/${r.id}/location`, r.token, pos);
    }
    await sleep(1000 - (Date.now() - now) > 0 ? 1000 - (Date.now() - now) : 0);
  }
}

async function placeOrder(i: number, customers: Actor[], restaurants: Actor[]) {
  const customer = pick(customers);
  const restaurant = pick(restaurants);
  const created = await call('POST', '/api/orders', customer.token, { restaurant_id: restaurant.id, items: [{ name: 'Biryani', quantity: 1 + (i % 3), price: 180 }] }, { 'idempotency-key': `sim-${Date.now()}-${i}` });
  if (created.status !== 201) return void stats.errors++;
  stats.placed++;
  const order = created.body;

  const raw = JSON.stringify({ id: `evt_sim_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', opt.secret!).update(`${t}.${raw}`).digest('hex');
  const paid = await call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': `t=${t},v1=${sig}` });
  if (paid.status !== 200) return void stats.errors++;
  stats.paid++;

  await call('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  await sleep(2000 + Math.random() * 4000);
  const ready = await call('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' });
  if (ready.status !== 200) return void stats.errors++;
  stats.ready++;
  stats.readyAt.set(order.id, Date.now());
  if (i < 5) void watch(order.id, customer.token);
}

async function watch(orderId: string, token: string) {
  const res = await fetch(`${BASE}/api/orders/${orderId}/track?token=${token}`);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { value, done } = await reader.read().catch(() => ({ value: '', done: true }));
    if (done) break;
    stats.sseEvents += (value.match(/^event: /gm) ?? []).length;
    stats.sseLocations += (value.match(/^event: location/gm) ?? []).length;
  }
}

async function main() {
  const started = Date.now();
  const res = await call('POST', '/api/eval/actors', undefined, {
    riders: Number(opt.riders), restaurants: Number(opt.restaurants), customers: Number(opt.customers), near: NEAR, rider_capacity: 2,
  });
  if (res.status !== 200) throw new Error(`eval/actors failed: ${JSON.stringify(res.body)}`);
  const { riders, restaurants, customers, admin } = res.body as Record<string, Actor[]> & { admin: Actor };
  console.log(`actors ready: ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

  const agents = riders.map(riderAgent);
  const progress = setInterval(() => {
    console.log(`t+${Math.round((Date.now() - started) / 1000)}s placed=${stats.placed} ready=${stats.ready} assigned=${stats.assigned} delivered=${stats.delivered} errors=${stats.errors}`);
  }, 5000);

  await Promise.all(Array.from({ length: N_ORDERS }, (_, i) => sleep((i / N_ORDERS) * WINDOW_MS).then(() => placeOrder(i, customers, restaurants))));
  const deadline = Date.now() + 180_000;
  while (stats.delivered < stats.ready && Date.now() < deadline) await sleep(1000);
  running = false;
  clearInterval(progress);
  await Promise.all(agents);

  const ops = await call('GET', '/api/ops/stats', admin.token);
  const doubles = [...stats.winners.values()].filter((s) => s.size > 1).length;
  console.log('\n=== simulation summary ===');
  console.table({
    orders_placed: stats.placed,
    orders_ready: stats.ready,
    assigned: stats.assigned,
    delivered: stats.delivered,
    double_assignments: doubles,
    capacity_violations: stats.capacityViolations,
    max_orders_on_one_rider: stats.maxLoadSeen,
    accept_conflicts: stats.acceptConflicts,
    ready_to_assigned_p50_ms: pct(stats.assignMs, 50),
    ready_to_assigned_p95_ms: pct(stats.assignMs, 95),
    sse_events: stats.sseEvents,
    sse_location_events: stats.sseLocations,
    errors: stats.errors,
    elapsed_s: Math.round((Date.now() - started) / 1000),
  });
  console.log('server view:', ops.body);
  process.exit(doubles || stats.capacityViolations || ops.body?.double_assigned > 0 || ops.body?.over_capacity > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
