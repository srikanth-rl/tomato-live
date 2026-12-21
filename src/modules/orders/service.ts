import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Principal } from '../../auth.js';
import { query, tx } from '../../db.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../errors.js';
import { distanceM, estimateEta, promisedAt, randomPointNear, type Point, type RiderFix } from '../../lib/geo.js';
import { publishOrderEvent } from '../../redis.js';
import { enqueueDispatch } from '../dispatch/queue.js';
import { dropJob, getFix, setJob } from '../riders/locations.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

export const FLOW: Record<Status, Status[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

const TIMESTAMP: Record<Status, string> = {
  PLACED: 'created_at',
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: Status;
  payment_status: string;
  items: { name: string; quantity: number; price: number }[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
  prep_minutes: number;
  notes: string | null;
  promised_at: Date;
  cancel_reason: string | null;
  created_at: Date;
  updated_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
}

export interface CreateOrderInput {
  restaurant_id: string;
  items?: { name?: string; item_id?: string; quantity?: number; qty?: number; price?: number; unit_price?: number }[];
  delivery?: Point;
  dropoff?: Point;
  delivery_location?: Point;
  total?: number;
  notes?: string;
}

export const pickup = (o: OrderRow): Point => ({ lat: o.pickup_lat, lng: o.pickup_lng });
export const dropoff = (o: OrderRow): Point => ({ lat: o.drop_lat, lng: o.drop_lng });

export function etaFor(o: OrderRow, fix?: RiderFix | null) {
  return estimateEta(
    {
      status: o.status,
      pickup: pickup(o),
      drop: dropoff(o),
      prepMinutes: o.prep_minutes,
      acceptedAt: o.accepted_at,
      createdAt: o.created_at,
      pickedUpAt: o.picked_up_at,
      riderId: o.rider_id,
    },
    fix,
  );
}

export function toJson(o: OrderRow, fix?: (RiderFix & { online?: boolean }) | null) {
  const eta = etaFor(o, fix);
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    subtotal: o.subtotal,
    delivery_fee: o.delivery_fee,
    currency: 'INR',
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: pickup(o),
    delivery: dropoff(o),
    notes: o.notes,
    eta_seconds: eta?.seconds ?? null,
    eta_at: eta?.at ?? null,
    promised_at: o.promised_at,
    rider_location: fix && o.rider_id ? { lat: fix.lat, lng: fix.lng, at: new Date(fix.ts).toISOString(), online: fix.online ?? true } : null,
    cancel_reason: o.cancel_reason,
    created_at: o.created_at,
    updated_at: o.updated_at,
    paid_at: o.paid_at,
    accepted_at: o.accepted_at,
    ready_at: o.ready_at,
    assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at,
    delivered_at: o.delivered_at,
    cancelled_at: o.cancelled_at,
  };
}

export async function viewOrder(o: OrderRow) {
  const fix = o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP') ? await getFix(o.rider_id) : null;
  return toJson(o, fix);
}

const deliveryFee = (meters: number) => Math.round(25 + Math.max(0, meters / 1000 - 2) * 7);
const round2 = (n: number) => Math.round(n * 100) / 100;

function normalize(input: CreateOrderInput) {
  const items = (input.items ?? []).map((i) => ({
    name: i.name ?? i.item_id ?? 'item',
    quantity: i.quantity ?? i.qty ?? 1,
    price: round2(i.price ?? i.unit_price ?? 0),
  }));
  const itemsTotal = round2(items.reduce((s, i) => s + i.price * i.quantity, 0));
  if (!items.length && input.total === undefined) throw badRequest('Provide items or total', [{ field: 'items', message: 'required' }]);
  return {
    restaurant_id: input.restaurant_id,
    items,
    subtotal: itemsTotal > 0 ? itemsTotal : round2(input.total ?? 0),
    delivery: input.delivery ?? input.dropoff ?? input.delivery_location ?? null,
    notes: input.notes ?? null,
  };
}

const hashOf = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

async function replay(customerId: string, key: string, hash: string) {
  const { rows } = await query('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key]);
  const row = rows[0];
  if (!row) return null;
  if (row.request_hash !== hash) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request body');
  }
  return row as OrderRow;
}

export async function createOrder(customerId: string, key: string, input: CreateOrderInput) {
  const req = normalize(input);
  const hash = hashOf(req);

  const existing = await replay(customerId, key, hash);
  if (existing) return { order: existing, replayed: true };

  const { rows: parties } = await query(
    'SELECT id, role, lat, lng, prep_minutes FROM users WHERE id = ANY($1::uuid[])',
    [[req.restaurant_id, customerId]],
  );
  const restaurant = parties.find((p) => p.id === req.restaurant_id && p.role === 'restaurant');
  if (!restaurant) throw new AppError(422, 'INVALID_RESTAURANT', 'restaurant_id does not reference a restaurant');
  if (restaurant.lat == null) throw new AppError(422, 'INVALID_RESTAURANT', 'Restaurant has no location');
  const customer = parties.find((p) => p.id === customerId);

  const from: Point = { lat: restaurant.lat, lng: restaurant.lng };
  const to: Point = req.delivery ?? (customer?.lat != null ? { lat: customer.lat, lng: customer.lng } : randomPointNear(from, 2500));
  const meters = distanceM(from, to);
  if (meters > 25_000) throw new AppError(422, 'OUT_OF_RANGE', 'Delivery location is too far from the restaurant');

  const fee = deliveryFee(meters);
  const { rows } = await query<OrderRow>(
    `WITH o AS (
       INSERT INTO orders (customer_id, restaurant_id, items, subtotal, delivery_fee, total, pickup_lat, pickup_lng,
                           drop_lat, drop_lng, prep_minutes, notes, idempotency_key, request_hash, promised_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *
     ), e AS (
       INSERT INTO order_events (order_id, type, data) SELECT id, 'placed', jsonb_build_object('total', total) FROM o
     )
     SELECT * FROM o`,
    [
      customerId, req.restaurant_id, JSON.stringify(req.items), req.subtotal, fee, round2(req.subtotal + fee),
      from.lat, from.lng, to.lat, to.lng, restaurant.prep_minutes, req.notes, key, hash,
      promisedAt(from, to, restaurant.prep_minutes),
    ],
  );
  if (rows[0]) return { order: rows[0], replayed: false };

  const raced = await replay(customerId, key, hash);
  if (!raced) throw conflict('CONFLICT', 'Order creation raced, retry');
  return { order: raced, replayed: true };
}

export function canSee(o: Pick<OrderRow, 'customer_id' | 'restaurant_id' | 'rider_id'>, p: Principal) {
  switch (p.role) {
    case 'admin':
      return true;
    case 'customer':
      return o.customer_id === p.sub;
    case 'restaurant':
      return o.restaurant_id === p.sub;
    case 'rider':
      return o.rider_id === p.sub;
  }
}

export async function loadOrder(id: string, p: Principal) {
  const { rows } = await query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  const o = rows[0];
  if (!o) throw notFound('Order');
  if (!canSee(o, p)) {
    if (p.role === 'rider') {
      const offered = await query('SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 LIMIT 1', [id, p.sub]);
      if (offered.rowCount) return o;
    }
    throw notFound('Order');
  }
  return o;
}

function authorizeTransition(o: OrderRow, p: Principal, next: Status) {
  if (!canSee(o, p)) throw notFound('Order');
  if (!FLOW[o.status].includes(next)) {
    throw conflict('ILLEGAL_TRANSITION', `Cannot move order from ${o.status} to ${next}`, {
      from: o.status,
      to: next,
      allowed: FLOW[o.status],
    });
  }
  const allowed: Record<Principal['role'], Status[]> = {
    admin: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
    restaurant: ['ACCEPTED', 'READY', 'CANCELLED'],
    rider: ['PICKED_UP', 'DELIVERED'],
    customer: ['CANCELLED'],
  };
  if (!allowed[p.role].includes(next)) throw forbidden(`A ${p.role} cannot set status ${next}`);
  if (next === 'CANCELLED' && p.role !== 'admin' && !['PLACED', 'ACCEPTED'].includes(o.status)) {
    throw conflict('ILLEGAL_TRANSITION', `Only support can cancel an order that is ${o.status}`);
  }
  if (next === 'ACCEPTED' && o.payment_status !== 'PAID') {
    throw conflict('PAYMENT_REQUIRED', 'Order can be accepted only after payment succeeds');
  }
  if (next === 'PICKED_UP' && !o.rider_id) throw conflict('RIDER_NOT_ASSIGNED', 'No rider has accepted this order yet');
}

async function releaseOnCancel(c: PoolClient, o: OrderRow) {
  const { rows } = await c.query(
    `UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id`,
    [o.id],
  );
  const riders = rows.map((r) => r.rider_id as string);
  if (o.rider_id) riders.push(o.rider_id);
  if (riders.length) await c.query('UPDATE riders SET load = load - 1 WHERE user_id = ANY($1::uuid[])', [riders]);
}

export async function changeStatus(orderId: string, actor: Principal, next: Status, reason?: string) {
  const { before, after } = await tx(async (c) => {
    const { rows } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const o = rows[0];
    if (!o) throw notFound('Order');
    authorizeTransition(o, actor, next);

    const { rows: updated } = await c.query<OrderRow>(
      `UPDATE orders SET status = $2, ${TIMESTAMP[next]} = now(), updated_at = now(), cancel_reason = COALESCE($3, cancel_reason)
       WHERE id = $1 RETURNING *`,
      [orderId, next, next === 'CANCELLED' ? reason ?? `cancelled by ${actor.role}` : null],
    );
    if (next === 'DELIVERED' && o.rider_id) await c.query('UPDATE riders SET load = load - 1 WHERE user_id = $1', [o.rider_id]);
    if (next === 'CANCELLED') await releaseOnCancel(c, o);
    await c.query('INSERT INTO order_events (order_id, type, data) VALUES ($1, $2, $3)', [
      orderId,
      next.toLowerCase(),
      { from: o.status, by: actor.role, actor_id: actor.sub, reason: reason ?? null },
    ]);
    return { before: o, after: updated[0] };
  });

  if (next === 'READY') await enqueueDispatch(orderId);
  if (after.rider_id) {
    if (next === 'PICKED_UP') await setJob(after.rider_id, orderId, jobOf(after));
    if (next === 'DELIVERED' || next === 'CANCELLED') await dropJob(after.rider_id, orderId);
  }
  const view = await viewOrder(after);
  await publishOrderEvent(orderId, {
    type: 'status',
    status: next,
    previous: before.status,
    rider_id: after.rider_id,
    eta_seconds: view.eta_seconds,
    eta_at: view.eta_at,
  });
  return view;
}

export const jobOf = (o: OrderRow) => ({
  status: o.status,
  p: [o.pickup_lat, o.pickup_lng] as [number, number],
  d: [o.drop_lat, o.drop_lng] as [number, number],
});
