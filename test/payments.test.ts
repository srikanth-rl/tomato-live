import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { actors, placeOrder, signedWebhook, startServer, type Actors, type Server } from './helpers.js';

describe('payment webhook', () => {
  let s: Server;
  let a: Actors;
  let order: { id: string; total: number };

  before(async () => {
    s = await startServer();
    a = (await actors(s, { restaurants: 1, customers: 1 })).body;
    order = (await placeOrder(s, a.customers[0], a.restaurants[0].id)).body;
  });
  after(() => s.close());

  const event = (id: string) => ({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });

  it('rejects a forged signature', async () => {
    const raw = JSON.stringify(event('evt_forged'));
    const res = await s.call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'ab'.repeat(32)}` } });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'INVALID_SIGNATURE');

    const missing = await s.call('POST', '/api/payments/webhook', { raw });
    assert.equal(missing.status, 401);
  });

  it('rejects a body changed after signing', async () => {
    const { sign } = await import('../src/modules/payments/signature.js');
    const raw = JSON.stringify(event('evt_tamper'));
    const header = sign('whsec_aiopen_r2_test', raw);
    const res = await s.call('POST', '/api/payments/webhook', { raw: raw.replace(String(order.total), '1'), headers: { 'x-signature': header } });
    assert.equal(res.status, 401);
  });

  it('rejects a stale timestamp', async () => {
    const res = await signedWebhook(s, event('evt_old'), Math.floor(Date.now() / 1000) - 3600);
    assert.equal(res.status, 401);
  });

  it('rejects a wrong amount', async () => {
    const res = await signedWebhook(s, { id: 'evt_cheap', type: 'payment.succeeded', data: { order_id: order.id, amount: 1 } });
    assert.equal(res.status, 422);
  });

  it('marks the order paid once, rejects replays and ignores duplicates', async () => {
    const { sign } = await import('../src/modules/payments/signature.js');
    const raw = JSON.stringify(event('evt_1'));
    const header = sign('whsec_aiopen_r2_test', raw);
    const send = () => s.call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': header } });

    const first = await send();
    assert.equal(first.status, 200);
    assert.equal(first.body.outcome, 'paid');

    const replay = await send();
    assert.equal(replay.status, 409);
    assert.equal(replay.body.error.code, 'REPLAYED');

    const resigned = await signedWebhook(s, event('evt_1'), Math.floor(Date.now() / 1000) - 5);
    assert.equal(resigned.status, 200);
    assert.equal(resigned.body.duplicate, true);

    const { rows } = await s.pool.query(`SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND type = 'payment_paid'`, [order.id]);
    assert.equal(rows[0].n, 1);
    const got = await s.call('GET', `/api/orders/${order.id}`, { token: a.customers[0].token });
    assert.equal(got.body.payment_status, 'PAID');
  });
});
