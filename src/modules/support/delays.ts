import { config } from '../../config.js';
import { query } from '../../db.js';
import { distanceM, travelSec, type RiderFix } from '../../lib/geo.js';
import { keys, redis } from '../../redis.js';
import { currentSurge } from '../dispatch/service.js';
import { dropoff, etaFor, pickup, type OrderRow } from '../orders/service.js';

export type DelayCode =
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_SLOW_TO_ACCEPT'
  | 'KITCHEN_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDERS_DECLINING'
  | 'RIDER_SLOW_TO_PICKUP'
  | 'SLOW_DELIVERY'
  | 'RIDER_SIGNAL_LOST'
  | 'HIGH_DEMAND'
  | 'UNEXPLAINED'
  | 'ON_TIME';

export interface DelayReason {
  code: DelayCode;
  stage: string;
  minutes_over: number;
  detail: string;
}

export interface DelayReport {
  order_id: string;
  status: string;
  late: boolean;
  at_risk: boolean;
  minutes_late: number;
  promised_at: string;
  eta_at: string | null;
  primary_reason: DelayCode;
  reasons: DelayReason[];
}

interface Context {
  offers: Map<string, { total: number; expired: number; declined: number }>;
  fixes: Map<string, (RiderFix & { online: boolean }) | null>;
}

const MIN = 60_000;
const round = (n: number) => Math.round(n * 10) / 10;

export async function loadContext(orders: OrderRow[]): Promise<Context> {
  const ids = orders.map((o) => o.id);
  const riderIds = [...new Set(orders.filter((o) => o.rider_id).map((o) => o.rider_id!))];
  const [{ rows }, fixRows] = await Promise.all([
    query(
      `SELECT order_id, count(*)::int AS total,
              count(*) FILTER (WHERE status = 'EXPIRED')::int AS expired,
              count(*) FILTER (WHERE status = 'DECLINED')::int AS declined
         FROM offers WHERE order_id = ANY($1::uuid[]) GROUP BY order_id`,
      [ids],
    ),
    riderIds.length ? riderIds.reduce((p, id) => p.hgetall(keys.rider(id)), redis.pipeline()).exec() : Promise.resolve([]),
  ]);
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  const fixes = new Map<string, (RiderFix & { online: boolean }) | null>();
  riderIds.forEach((id, i) => {
    const h = (fixRows?.[i]?.[1] ?? {}) as Record<string, string>;
    fixes.set(id, h.lat ? { lat: +h.lat, lng: +h.lng, ts: +h.ts, speed: h.speed ? +h.speed : undefined, online: +h.ts > cutoff } : null);
  });
  return { offers: new Map(rows.map((r) => [r.order_id, r])), fixes };
}

export function classify(o: OrderRow, ctx: Context, now = Date.now()): DelayReport {
  const reasons: DelayReason[] = [];
  const t = (d: Date | null) => (d ? new Date(d).getTime() : null);
  const open = o.status !== 'DELIVERED' && o.status !== 'CANCELLED';
  const add = (code: DelayCode, stage: string, over: number, detail: string) =>
    reasons.push({ code, stage, minutes_over: round(Math.max(0, over) / MIN), detail });

  const created = t(o.created_at)!;
  const paid = t(o.paid_at);
  const accepted = t(o.accepted_at);
  const ready = t(o.ready_at);
  const assigned = t(o.assigned_at);
  const picked = t(o.picked_up_at);
  const delivered = t(o.delivered_at);
  const until = (end: number | null, waitingIn: boolean) => end ?? (waitingIn ? now : null);

  if (!paid && o.status === 'PLACED' && now - created > 3 * MIN) {
    add('PAYMENT_PENDING', 'payment', now - created - 3 * MIN, 'Payment has not been confirmed by the provider yet');
  }
  if (paid) {
    const end = until(accepted, o.status === 'PLACED');
    if (end && end - paid > 5 * MIN) add('RESTAURANT_SLOW_TO_ACCEPT', 'acceptance', end - paid - 5 * MIN, `Restaurant took ${round((end - paid) / MIN)} min to accept`);
  }
  if (accepted) {
    const end = until(ready, o.status === 'ACCEPTED');
    const budget = (o.prep_minutes + 5) * MIN;
    if (end && end - accepted > budget) add('KITCHEN_DELAY', 'preparation', end - accepted - budget, `Food took ${round((end - accepted) / MIN)} min against a ${o.prep_minutes} min prep time`);
  }
  if (ready) {
    const end = until(assigned, o.status === 'READY' && !o.rider_id);
    const offers = ctx.offers.get(o.id);
    if (end && end - ready > 2 * MIN) {
      add('NO_RIDER_AVAILABLE', 'dispatch', end - ready - 2 * MIN, `Waited ${round((end - ready) / MIN)} min for a rider after ${offers?.total ?? 0} offers`);
    }
    if (offers && offers.expired + offers.declined >= 2) {
      add('RIDERS_DECLINING', 'dispatch', 0, `${offers.expired} offers expired and ${offers.declined} were declined`);
    }
  }
  if (assigned && o.rider_id) {
    const end = until(picked, o.status === 'READY');
    if (end && end - assigned > 15 * MIN) add('RIDER_SLOW_TO_PICKUP', 'pickup', end - assigned - 15 * MIN, `Rider took ${round((end - assigned) / MIN)} min to reach the restaurant`);
  }
  if (picked) {
    const end = until(delivered, o.status === 'PICKED_UP');
    const budget = travelSec(distanceM(pickup(o), dropoff(o))) * 1500 + 5 * MIN;
    if (end && end - picked > budget) add('SLOW_DELIVERY', 'delivery', end - picked - budget, `Delivery leg took ${round((end - picked) / MIN)} min`);
  }
  const fix = o.rider_id ? ctx.fixes.get(o.rider_id) : null;
  if (open && o.rider_id && fix && !fix.online) {
    add('RIDER_SIGNAL_LOST', o.status === 'READY' ? 'pickup' : 'delivery', now - fix.ts, `No location from the rider for ${round((now - fix.ts) / MIN)} min`);
  }
  if (open && o.status === 'READY' && !o.rider_id && currentSurge() >= 1.5) {
    add('HIGH_DEMAND', 'dispatch', 0, `Demand is ${currentSurge()}x the free riders nearby`);
  }

  const eta = open ? etaFor(o, fix) : null;
  const promised = t(o.promised_at)!;
  const finish = delivered ?? (eta ? new Date(eta.at).getTime() : now);
  const minutesLate = round(Math.max(0, finish - promised) / MIN);
  const late = open ? now > promised : (delivered ?? 0) > promised;
  const atRisk = open && !late && finish > promised;
  const primary = [...reasons].sort((a, b) => b.minutes_over - a.minutes_over)[0]?.code ?? (late || atRisk ? 'UNEXPLAINED' : 'ON_TIME');

  return {
    order_id: o.id,
    status: o.status,
    late,
    at_risk: atRisk,
    minutes_late: minutesLate,
    promised_at: new Date(promised).toISOString(),
    eta_at: eta?.at ?? null,
    primary_reason: primary,
    reasons,
  };
}

export async function analyze(orders: OrderRow[]) {
  const ctx = await loadContext(orders);
  return orders.map((o) => classify(o, ctx));
}
