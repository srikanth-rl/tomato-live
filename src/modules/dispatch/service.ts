import { config } from '../../config.js';
import { query, tx } from '../../db.js';
import { conflict, notFound } from '../../errors.js';
import { angleDiff, bearing, distanceM, type Point } from '../../lib/geo.js';
import { keys, publishOrderEvent, redis } from '../../redis.js';
import { jobOf, viewOrder, type OrderRow } from '../orders/service.js';
import { nearbyOnline, onlineCount, setJob, type NearbyRider } from '../riders/locations.js';
import { enqueueDispatch } from './queue.js';

const BATCH_PICKUP_M = 600;
const BATCH_MAX_ANGLE = 45;
const BUSY_PENALTY_M = 2000;

interface Candidate extends NearbyRider {
  score: number;
  batched: boolean;
}

let surge = 1;
export const currentSurge = () => surge;

export async function dispatchOrder(orderId: string): Promise<'offered' | 'done' | 'no_rider'> {
  const { rows } = await query(
    `SELECT o.id, o.status, o.rider_id, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng,
            EXISTS (SELECT 1 FROM offers WHERE order_id = o.id AND status = 'PENDING') AS has_pending,
            COALESCE((SELECT array_agg(DISTINCT rider_id) FROM offers
                      WHERE order_id = o.id AND created_at > now() - make_interval(secs => $2)), '{}') AS recent
       FROM orders o WHERE o.id = $1`,
    [orderId, config.dispatch.reofferAfterSec],
  );
  const o = rows[0];
  if (!o || o.status !== 'READY' || o.rider_id || o.has_pending) return 'done';

  const pickup: Point = { lat: o.pickup_lat, lng: o.pickup_lng };
  const heading = bearing(pickup, { lat: o.drop_lat, lng: o.drop_lng });
  const tried = new Set<string>(o.recent);
  const radii = surge >= 1.5 ? config.dispatch.radiiKm.slice(1) : config.dispatch.radiiKm;

  for (const radius of radii) {
    const near = (await nearbyOnline(pickup, radius, 50)).filter((r) => !tried.has(r.id));
    if (!near.length) continue;
    for (const c of (await rank(near, pickup, heading)).slice(0, 8)) {
      const res = await tryOffer(orderId, c);
      if (res === 'offered') return 'offered';
      if (res === 'order_taken') return 'done';
      tried.add(c.id);
    }
  }
  return 'no_rider';
}

async function rank(near: NearbyRider[], pickup: Point, heading: number): Promise<Candidate[]> {
  const { rows } = await query(
    `SELECT r.user_id AS id,
            COALESCE(json_agg(json_build_object('s', o.status, 'p', array[o.pickup_lat, o.pickup_lng], 'd', array[o.drop_lat, o.drop_lng]))
                     FILTER (WHERE o.id IS NOT NULL), '[]') AS jobs
       FROM riders r
       LEFT JOIN orders o ON o.rider_id = r.user_id AND o.status IN ('READY', 'PICKED_UP')
      WHERE r.user_id = ANY($1::uuid[]) AND r.load < r.capacity
      GROUP BY r.user_id`,
    [near.map((n) => n.id)],
  );
  const free = new Map<string, { s: string; p: number[]; d: number[] }[]>(rows.map((r) => [r.id, r.jobs]));
  const bonus = surge >= 1.5 ? 3000 : 1500;

  return near
    .filter((n) => free.has(n.id))
    .map((n) => {
      const jobs = free.get(n.id)!;
      if (!jobs.length) return { ...n, score: n.distanceM, batched: false };
      const batchable = jobs.every(
        (j) =>
          j.s === 'READY' &&
          distanceM(pickup, { lat: j.p[0], lng: j.p[1] }) <= BATCH_PICKUP_M &&
          angleDiff(heading, bearing({ lat: j.p[0], lng: j.p[1] }, { lat: j.d[0], lng: j.d[1] })) <= BATCH_MAX_ANGLE,
      );
      return batchable
        ? { ...n, score: n.distanceM - bonus, batched: true }
        : { ...n, score: n.distanceM + BUSY_PENALTY_M, batched: false };
    })
    .sort((a, b) => a.score - b.score);
}

async function tryOffer(orderId: string, c: Candidate): Promise<'offered' | 'rider_unavailable' | 'order_taken'> {
  try {
    const { rows } = await query(
      `WITH r AS (
         UPDATE riders SET load = load + 1
          WHERE user_id = $2 AND load < capacity
            AND EXISTS (SELECT 1 FROM orders WHERE id = $1 AND status = 'READY' AND rider_id IS NULL)
          RETURNING user_id
       ), ins AS (
         INSERT INTO offers (order_id, rider_id, distance_m, batched, expires_at)
         SELECT $1, user_id, $3, $4, now() + make_interval(secs => $5) FROM r
         RETURNING id, rider_id, distance_m, batched, expires_at
       ), ev AS (
         INSERT INTO order_events (order_id, type, data)
         SELECT $1, 'offer_created', jsonb_build_object('offer_id', id, 'rider_id', rider_id, 'distance_m', distance_m, 'batched', batched)
           FROM ins
       )
       SELECT * FROM ins`,
      [orderId, c.id, c.distanceM, c.batched, config.dispatch.offerTtlSec],
    );
    if (!rows[0]) return 'rider_unavailable';
    await publishOrderEvent(orderId, { type: 'dispatch', state: 'offered', distance_m: c.distanceM });
    return 'offered';
  } catch (err: any) {
    if (err.code === '23505') return 'order_taken';
    throw err;
  }
}

export async function acceptOffer(riderId: string, offerId: string) {
  const result = await tx(async (c) => {
    const { rows } = await c.query<OrderRow>(
      'SELECT * FROM orders WHERE id = (SELECT order_id FROM offers WHERE id = $1) FOR UPDATE',
      [offerId],
    );
    const order = rows[0];
    const { rows: offers } = await c.query('SELECT status, rider_id FROM offers WHERE id = $1', [offerId]);
    if (!order || offers[0]?.rider_id !== riderId) throw notFound('Offer');
    const offerStatus: string = offers[0].status;
    if (offerStatus === 'ACCEPTED') return { order, replay: true };
    if (offerStatus !== 'PENDING') throw conflict('OFFER_NOT_AVAILABLE', `Offer is ${offerStatus.toLowerCase()}`);

    const accepted = await c.query(
      `UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1 AND status = 'PENDING' AND expires_at > now()`,
      [offerId],
    );
    if (!accepted.rowCount) throw conflict('OFFER_EXPIRED', 'Offer expired before it was accepted');

    const { rows: assigned } = await c.query<OrderRow>(
      `UPDATE orders SET rider_id = $2, assigned_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'READY' AND rider_id IS NULL RETURNING *`,
      [order.id, riderId],
    );
    if (!assigned[0]) {
      await c.query(`UPDATE offers SET status = 'CANCELLED' WHERE id = $1`, [offerId]);
      await c.query('UPDATE riders SET load = load - 1 WHERE user_id = $1', [riderId]);
      return { order: null };
    }
    await c.query(`INSERT INTO order_events (order_id, type, data) VALUES ($1, 'rider_assigned', $2)`, [
      order.id,
      { rider_id: riderId, offer_id: offerId },
    ]);
    return { order: assigned[0], replay: false };
  });

  if (!result.order) throw conflict('ORDER_UNAVAILABLE', 'Order is no longer available');
  if (!result.replay) {
    await setJob(riderId, result.order.id, jobOf(result.order));
    const view = await viewOrder(result.order);
    await publishOrderEvent(result.order.id, {
      type: 'status',
      status: result.order.status,
      event: 'rider_assigned',
      rider_id: riderId,
      eta_seconds: view.eta_seconds,
      eta_at: view.eta_at,
    });
    return view;
  }
  return viewOrder(result.order);
}

export async function declineOffer(riderId: string, offerId: string) {
  const { rows } = await query(
    `WITH d AS (
       UPDATE offers SET status = 'DECLINED', responded_at = now()
        WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' RETURNING order_id, rider_id
     ), r AS (
       UPDATE riders SET load = load - 1 FROM d WHERE riders.user_id = d.rider_id
     )
     SELECT order_id FROM d`,
    [offerId, riderId],
  );
  if (!rows[0]) {
    const exists = await query('SELECT status FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
    if (!exists.rowCount) throw notFound('Offer');
    throw conflict('OFFER_NOT_AVAILABLE', `Offer is ${exists.rows[0].status.toLowerCase()}`);
  }
  await enqueueDispatch(rows[0].order_id);
  return { offer_id: offerId, status: 'DECLINED' };
}

export async function pendingOffers(riderId: string) {
  const { rows } = await query(
    `SELECT f.id AS offer_id, f.order_id, f.distance_m, f.batched, f.expires_at, f.created_at,
            o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng, o.total
       FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
      ORDER BY f.created_at`,
    [riderId],
  );
  return rows.map((r) => ({
    offer_id: r.offer_id,
    order_id: r.order_id,
    distance_m: r.distance_m,
    batched: r.batched,
    expires_at: r.expires_at,
    created_at: r.created_at,
    pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
    delivery: { lat: r.drop_lat, lng: r.drop_lng },
    total: r.total,
  }));
}

export async function expireOffers() {
  const { rows } = await query(
    `WITH due AS (
       SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= now()
        ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
     ), e AS (
       UPDATE offers f SET status = 'EXPIRED', responded_at = now() FROM due WHERE f.id = due.id
       RETURNING f.id, f.order_id, f.rider_id
     ), r AS (
       UPDATE riders SET load = riders.load - x.n
         FROM (SELECT rider_id, count(*)::int AS n FROM e GROUP BY rider_id) x
        WHERE riders.user_id = x.rider_id
     ), ev AS (
       INSERT INTO order_events (order_id, type, data)
       SELECT order_id, 'offer_expired', jsonb_build_object('offer_id', id, 'rider_id', rider_id) FROM e
     )
     SELECT DISTINCT order_id FROM e`,
  );
  await Promise.all(rows.map((r) => enqueueDispatch(r.order_id)));
  return rows.length;
}

export async function requeueStranded() {
  const { rows } = await query(
    `SELECT o.id FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.ready_at < now() - interval '5 seconds'
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY o.ready_at LIMIT 200`,
  );
  await Promise.all(rows.map((r) => enqueueDispatch(r.id)));
  return rows.length;
}

export async function refreshSurge() {
  const [{ rows }, online] = await Promise.all([
    query(
      `SELECT (SELECT count(*) FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS waiting,
              (SELECT count(*) FROM riders WHERE load >= capacity) AS full`,
    ),
    onlineCount(),
  ]);
  const supply = Math.max(1, online - rows[0].full);
  surge = Math.round((rows[0].waiting / supply) * 100) / 100;
  await redis.set(keys.surge, JSON.stringify({ surge, waiting: rows[0].waiting, online, at: Date.now() }), 'EX', 60);
  return surge;
}
