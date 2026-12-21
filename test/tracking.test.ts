import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { actors, NEAR, readyOrder, startServer, waitFor, type Actors, type Server } from './helpers.js';

async function openStream(url: string) {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal });
  const events: { event: string; data: any }[] = [];
  let ended = false;
  const done = (async () => {
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const event = /^event: (.+)$/m.exec(chunk)?.[1];
          const data = /^data: (.+)$/m.exec(chunk)?.[1];
          if (event && data) events.push({ event, data: JSON.parse(data) });
        }
      }
    } catch {}
    ended = true;
  })();
  return { res, events, isEnded: () => ended, close: () => ctrl.abort(), done };
}

describe('live tracking and support', () => {
  let s: Server;
  let a: Actors;

  before(async () => {
    s = await startServer();
    a = (await actors(s, { riders: 1, restaurants: 1, customers: 2 })).body;
    await s.pool.query('UPDATE users SET lat = $1, lng = $2 WHERE role = $3', [NEAR.lat, NEAR.lng, 'restaurant']);
  });
  after(() => s.close());

  it('streams status, rider location and a shrinking ETA until delivery', { timeout: 30_000 }, async () => {
    const rider = a.riders[0];
    const customer = a.customers[0];
    await s.call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: NEAR.lat + 0.004, lng: NEAR.lng } });
    const order = await readyOrder(s, a);

    const denied = await fetch(`${s.base}/api/orders/${order.id}/track?token=${a.customers[1].token}`);
    assert.equal(denied.status, 404);

    const stream = await openStream(`${s.base}/api/orders/${order.id}/track?token=${customer.token}`);
    assert.equal(stream.res.headers.get('content-type'), 'text/event-stream');
    await waitFor(async () => stream.events.find((e) => e.event === 'snapshot'));
    assert.equal(stream.events[0].data.status, 'READY');

    const offer = await waitFor(async () => (await s.call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers[0]);
    await s.call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
    const assigned = await waitFor(async () => stream.events.find((e) => e.event === 'status' && e.data.rider_id === rider.id));
    assert.equal(typeof assigned.data.eta_seconds, 'number');

    await s.call('POST', `/api/orders/${order.id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } });
    const order0 = (await s.call('GET', `/api/orders/${order.id}`, { token: customer.token })).body;
    const far = { lat: order0.delivery.lat + 0.02, lng: order0.delivery.lng };
    const near = { lat: order0.delivery.lat + 0.002, lng: order0.delivery.lng };
    await s.call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: far });
    await s.call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: near });
    const pings = await waitFor(async () => {
      const l = stream.events.filter((e) => e.event === 'location');
      return l.length >= 2 && l;
    });
    assert.equal(pings[0].data.rider.lat, far.lat);
    assert.ok(pings[1].data.eta_seconds < pings[0].data.eta_seconds, 'ETA should drop as the rider gets closer');

    await s.call('POST', `/api/orders/${order.id}/status`, { token: rider.token, body: { status: 'DELIVERED' } });
    await waitFor(async () => stream.isEnded());
    const last = stream.events.at(-1)!;
    assert.equal(last.data.status, 'DELIVERED');
    assert.equal(last.data.eta_seconds, null);
  });

  it('answers support questions from real order data', async () => {
    const order = await readyOrder(s, a, 1);
    const where = await s.call('POST', '/api/support/ask', { token: a.customers[1].token, body: { question: 'Where is my order?' } });
    assert.equal(where.status, 200);
    assert.equal(where.body.order_id, order.id);
    assert.equal(where.body.status, 'READY');
    assert.match(where.body.answer, /packed at the restaurant/);
    assert.ok(where.body.tool_calls.some((c: any) => c.name === 'get_order'));

    await s.pool.query(`UPDATE orders SET ready_at = now() - interval '30 minutes', promised_at = now() - interval '5 minutes' WHERE id = $1`, [order.id]);
    const why = await s.call('POST', '/api/support/ask', { token: a.customers[1].token, body: { question: 'Why is it so late?', order_id: order.id } });
    assert.equal(why.body.intent, 'why_late');
    assert.ok(why.body.tool_calls.some((c: any) => c.name === 'explain_delay'));
    assert.match(why.body.answer, /late because/);

    const foreign = await s.call('POST', '/api/support/ask', { token: a.customers[0].token, body: { question: 'where is it?', order_id: order.id } });
    assert.match(foreign.body.answer, /couldn't find/);
    assert.equal(foreign.body.status, null);

    const ops = await s.call('GET', '/api/ops/delays', { token: a.admin.token });
    const flagged = ops.body.orders.find((o: any) => o.order_id === order.id);
    assert.ok(flagged.late);
    assert.ok(['NO_RIDER_AVAILABLE', 'RIDER_SLOW_TO_PICKUP'].includes(flagged.primary_reason) || flagged.reasons.length > 0);
  });
});
