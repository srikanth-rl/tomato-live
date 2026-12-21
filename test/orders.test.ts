import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { actors, pay, placeOrder, startServer, type Actors, type Server } from './helpers.js';

describe('auth, validation and the order state machine', () => {
  let s: Server;
  let a: Actors;

  before(async () => {
    s = await startServer();
    a = (await actors(s, { riders: 2, restaurants: 2, customers: 3 })).body;
  });
  after(() => s.close());

  it('rejects missing and wrong-role tokens with the standard error shape', async () => {
    const anon = await s.call('POST', '/api/orders', { body: {} });
    assert.equal(anon.status, 401);
    assert.equal(anon.body.error.code, 'UNAUTHORIZED');

    const rider = await placeOrder(s, a.riders[0], a.restaurants[0].id);
    assert.equal(rider.status, 403);
    assert.equal(rider.body.error.code, 'FORBIDDEN');
  });

  it('validates input', async () => {
    const noKey = await s.call('POST', '/api/orders', { token: a.customers[0].token, body: { restaurant_id: a.restaurants[0].id, total: 10 } });
    assert.equal(noKey.status, 400);
    assert.equal(noKey.body.error.code, 'VALIDATION_ERROR');

    const badId = await s.call('GET', '/api/orders/not-a-uuid', { token: a.customers[0].token });
    assert.equal(badId.status, 400);

    const notRestaurant = await placeOrder(s, a.customers[0], a.customers[1].id);
    assert.equal(notRestaurant.status, 422);
  });

  it('creates an order once per idempotency key, even under concurrent retries', async () => {
    const key = 'same-key-123';
    const results = await Promise.all(Array.from({ length: 12 }, () => placeOrder(s, a.customers[0], a.restaurants[0].id, key)));
    assert.ok(results.every((r) => r.status === 201));
    const ids = new Set(results.map((r) => r.body.id));
    assert.equal(ids.size, 1);
    assert.equal(results.filter((r) => r.headers.get('idempotent-replayed') === 'false').length, 1);

    const { rows } = await s.pool.query('SELECT count(*)::int AS n FROM orders WHERE idempotency_key = $1', [key]);
    assert.equal(rows[0].n, 1);

    const reused = await s.call('POST', '/api/orders', {
      token: a.customers[0].token,
      headers: { 'idempotency-key': key },
      body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Other', quantity: 1, price: 5 }] },
    });
    assert.equal(reused.status, 422);
    assert.equal(reused.body.error.code, 'IDEMPOTENCY_KEY_REUSED');

    const otherCustomer = await placeOrder(s, a.customers[1], a.restaurants[0].id, key);
    assert.notEqual(otherCustomer.body.id, results[0].body.id);
  });

  it('returns id, status and total', async () => {
    const { body } = await placeOrder(s, a.customers[0], a.restaurants[0].id);
    assert.equal(body.status, 'PLACED');
    assert.equal(body.total, 240 + body.delivery_fee);
    const got = await s.call('GET', `/api/orders/${body.id}`, { token: a.customers[0].token });
    assert.equal(got.body.id, body.id);
    const stranger = await s.call('GET', `/api/orders/${body.id}`, { token: a.customers[2].token });
    assert.equal(stranger.status, 404);
  });

  it('rejects illegal transitions and only accepts after payment', async () => {
    const { body: order } = await placeOrder(s, a.customers[0], a.restaurants[0].id);
    const restaurant = a.restaurants[0].token;
    const move = (status: string, token = restaurant) => s.call('POST', `/api/orders/${order.id}/status`, { token, body: { status } });

    assert.equal((await move('READY')).body.error.code, 'ILLEGAL_TRANSITION');
    assert.equal((await move('DELIVERED')).status, 409);
    const unpaid = await move('ACCEPTED');
    assert.equal(unpaid.status, 409);
    assert.equal(unpaid.body.error.code, 'PAYMENT_REQUIRED');

    assert.equal((await move('ACCEPTED', a.restaurants[1].token)).status, 404);
    assert.equal((await move('ACCEPTED', a.customers[0].token)).status, 403);

    await pay(s, order);
    assert.equal((await move('ACCEPTED')).body.status, 'ACCEPTED');
    assert.equal((await move('ACCEPTED')).status, 409);
    assert.equal((await move('PLACED')).status, 409);
    assert.equal((await move('PICKED_UP')).status, 409);
    assert.equal((await move('BOGUS')).status, 400);
  });

  it('applies cancellation rules', async () => {
    const { body: order } = await placeOrder(s, a.customers[0], a.restaurants[0].id);
    const cancel = await s.call('POST', `/api/orders/${order.id}/status`, { token: a.customers[0].token, body: { status: 'CANCELLED', reason: 'changed my mind' } });
    assert.equal(cancel.body.status, 'CANCELLED');
    const again = await s.call('POST', `/api/orders/${order.id}/status`, { token: a.customers[0].token, body: { status: 'ACCEPTED' } });
    assert.equal(again.status, 409);

    const { body: second } = await placeOrder(s, a.customers[0], a.restaurants[0].id);
    await pay(s, second);
    for (const status of ['ACCEPTED', 'READY']) {
      await s.call('POST', `/api/orders/${second.id}/status`, { token: a.restaurants[0].token, body: { status } });
    }
    const late = await s.call('POST', `/api/orders/${second.id}/status`, { token: a.customers[0].token, body: { status: 'CANCELLED' } });
    assert.equal(late.status, 409);
    const admin = await s.call('POST', `/api/orders/${second.id}/status`, { token: a.admin.token, body: { status: 'CANCELLED' } });
    assert.equal(admin.body.status, 'CANCELLED');
  });
});
