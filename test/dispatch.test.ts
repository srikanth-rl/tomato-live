import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { actors, NEAR, readyOrder, sleep, startServer, waitFor, type Actors, type Server } from './helpers.js';

const offsetM = (m: number) => ({ lat: NEAR.lat + m / 111_320, lng: NEAR.lng });

async function invariants(s: Server) {
  const { rows } = await s.pool.query(`
    SELECT
      (SELECT count(*)::int FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x) AS double_accepted,
      (SELECT count(*)::int FROM (SELECT order_id FROM offers WHERE status = 'PENDING' GROUP BY order_id HAVING count(*) > 1) x) AS double_pending,
      (SELECT count(*)::int FROM orders o JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED' WHERE o.rider_id IS DISTINCT FROM f.rider_id) AS mismatched,
      (SELECT count(*)::int FROM riders r WHERE r.load > r.capacity) AS over_capacity,
      (SELECT count(*)::int FROM riders r WHERE r.load <> (
          (SELECT count(*) FROM orders o WHERE o.rider_id = r.user_id AND o.status IN ('READY', 'PICKED_UP')) +
          (SELECT count(*) FROM offers f WHERE f.rider_id = r.user_id AND f.status = 'PENDING'))) AS load_drift,
      (SELECT count(*)::int FROM (SELECT rider_id FROM orders o JOIN riders r ON r.user_id = o.rider_id
          WHERE o.status IN ('READY', 'PICKED_UP') GROUP BY rider_id, r.capacity HAVING count(*) > r.capacity) x) AS rider_overloaded`);
  return rows[0];
}

describe('dispatch', () => {
  let s: Server;

  before(async () => {
    s = await startServer();
  });
  after(() => s.close());
  beforeEach(async () => {
    await s.pool.query('TRUNCATE payment_events, order_events, offers, orders, riders, users CASCADE');
    await s.redis.flushdb();
  });

  async function placeRiders(a: Actors, metres: number[]) {
    await Promise.all(a.riders.map((r, i) => s.call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: offsetM(metres[i]) })));
  }

  async function restaurantAtCenter(a: Actors) {
    await s.pool.query('UPDATE users SET lat = $1, lng = $2 WHERE role = $3', [NEAR.lat, NEAR.lng, 'restaurant']);
  }

  const offersOf = async (r: { id: string; token: string }) => (await s.call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers as { offer_id: string; order_id: string }[];

  it('offers a READY order to the nearest online rider and moves on after the offer expires', async () => {
    const a = (await actors(s, { riders: 3, restaurants: 1, customers: 1 })).body;
    await restaurantAtCenter(a);
    await placeRiders(a, [1500, 200, 800]);
    const order = await readyOrder(s, a);

    const first = await waitFor(async () => (await offersOf(a.riders[1]))[0]);
    assert.equal(first.order_id, order.id);
    assert.equal((await offersOf(a.riders[2])).length, 0);

    const second = await waitFor(async () => (await offersOf(a.riders[2]))[0], 10_000);
    assert.equal(second.order_id, order.id);
    const late = await s.call('POST', `/api/riders/${a.riders[1].id}/offers/${first.offer_id}/accept`, { token: a.riders[1].token });
    assert.equal(late.status, 409);

    const ok = await s.call('POST', `/api/riders/${a.riders[2].id}/offers/${second.offer_id}/accept`, { token: a.riders[2].token });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.rider_id, a.riders[2].id);
  });

  it('skips riders that have gone offline', async () => {
    const a = (await actors(s, { riders: 2, restaurants: 1, customers: 1 })).body;
    await restaurantAtCenter(a);
    await placeRiders(a, [100, 900]);
    await s.redis.zadd('riders:seen', Date.now() - 120_000, a.riders[0].id);
    const order = await readyOrder(s, a);
    const offer = await waitFor(async () => (await offersOf(a.riders[1]))[0]);
    assert.equal(offer.order_id, order.id);
    assert.equal((await offersOf(a.riders[0])).length, 0);
  });

  it('lets exactly one accept win and rejects other riders', async () => {
    const a = (await actors(s, { riders: 2, restaurants: 1, customers: 1 })).body;
    await restaurantAtCenter(a);
    await placeRiders(a, [100, 3000]);
    const order = await readyOrder(s, a);
    const offer = await waitFor(async () => (await offersOf(a.riders[0]))[0]);

    const thief = await s.call('POST', `/api/riders/${a.riders[1].id}/offers/${offer.offer_id}/accept`, { token: a.riders[1].token });
    assert.equal(thief.status, 404);
    const spoof = await s.call('POST', `/api/riders/${a.riders[0].id}/offers/${offer.offer_id}/accept`, { token: a.riders[1].token });
    assert.equal(spoof.status, 403);

    const results = await Promise.all(
      Array.from({ length: 15 }, () => s.call('POST', `/api/riders/${a.riders[0].id}/offers/${offer.offer_id}/accept`, { token: a.riders[0].token })),
    );
    assert.ok(results.every((r) => r.status === 200 && r.body.rider_id === a.riders[0].id));
    const { rows } = await s.pool.query('SELECT load FROM riders WHERE user_id = $1', [a.riders[0].id]);
    assert.equal(rows[0].load, 1);
    const { rows: ev } = await s.pool.query(`SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND type = 'rider_assigned'`, [order.id]);
    assert.equal(ev[0].n, 1);
  });

  it('keeps one live offer per order when many workers dispatch it at once', async () => {
    const a = (await actors(s, { riders: 10, restaurants: 1, customers: 1 })).body;
    await restaurantAtCenter(a);
    await placeRiders(a, a.riders.map((_, i) => 100 + i * 50));
    const order = await readyOrder(s, a);
    const { dispatchOrder } = await import('../src/modules/dispatch/service.js');
    await Promise.all(Array.from({ length: 25 }, () => dispatchOrder(order.id)));
    const { rows } = await s.pool.query(`SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [order.id]);
    assert.equal(rows[0].n, 1);
    assert.deepEqual(await invariants(s), { double_accepted: 0, double_pending: 0, mismatched: 0, over_capacity: 0, load_drift: 0, rider_overloaded: 0 });
  });

  it('never double-assigns or overloads riders under a parallel accept storm', { timeout: 60_000 }, async () => {
    const RIDERS = 15;
    const ORDERS = 45;
    const a = (await actors(s, { riders: RIDERS, restaurants: 3, customers: 10, rider_capacity: 2 })).body;
    await placeRiders(a, a.riders.map((_, i) => (i * 97) % 1500));
    await Promise.all(Array.from({ length: ORDERS }, (_, i) => readyOrder(s, a, i % 10, i % 3)));

    const wins = new Map<string, string[]>();
    let stop = false;
    const loops = a.riders.map(async (r, i) => {
      while (!stop) {
        const offers = await offersOf(r);
        const victims = await offersOf(a.riders[(i + 1) % RIDERS]);
        await Promise.all([
          ...offers.flatMap((o) => [0, 1].map(async () => {
            const res = await s.call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token });
            if (res.status === 200) wins.set(o.order_id, [...new Set([...(wins.get(o.order_id) ?? []), r.id])]);
          })),
          ...victims.map((o) => s.call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token })),
        ]);
        await sleep(50);
      }
    });

    await waitFor(async () => {
      const { rows } = await s.pool.query(`SELECT count(*)::int AS n FROM orders WHERE rider_id IS NOT NULL`);
      return rows[0].n >= RIDERS * 2;
    }, 40_000, 250);
    stop = true;
    await Promise.all(loops);

    for (const riders of wins.values()) assert.equal(riders.length, 1);
    const { rows } = await s.pool.query(`SELECT count(*)::int AS n FROM orders WHERE rider_id IS NOT NULL`);
    assert.equal(rows[0].n, RIDERS * 2);
    assert.deepEqual(await invariants(s), { double_accepted: 0, double_pending: 0, mismatched: 0, over_capacity: 0, load_drift: 0, rider_overloaded: 0 });
  });

  it('frees capacity on delivery so waiting orders get dispatched', { timeout: 30_000 }, async () => {
    const a = (await actors(s, { riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 })).body;
    await restaurantAtCenter(a);
    await placeRiders(a, [100]);
    const rider = a.riders[0];
    const first = await readyOrder(s, a);
    const offer = await waitFor(async () => (await offersOf(rider))[0]);
    await s.call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
    const second = await readyOrder(s, a);
    await sleep(800);
    assert.equal((await offersOf(rider)).length, 0);

    for (const status of ['PICKED_UP', 'DELIVERED']) {
      const res = await s.call('POST', `/api/orders/${first.id}/status`, { token: rider.token, body: { status } });
      assert.equal(res.status, 200);
    }
    const next = await waitFor(async () => (await offersOf(rider))[0], 15_000);
    assert.equal(next.order_id, second.id);
  });
});
