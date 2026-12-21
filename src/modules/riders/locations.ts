import { config } from '../../config.js';
import { estimateEta, type Point, type RiderFix } from '../../lib/geo.js';
import { keys, redis } from '../../redis.js';

export interface Job {
  status: string;
  p: [number, number];
  d: [number, number];
}

export interface NearbyRider {
  id: string;
  distanceM: number;
}

const SWEEP_LUA = `
local stale = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 500)
if #stale > 0 then
  redis.call('ZREM', KEYS[1], unpack(stale))
  redis.call('ZREM', KEYS[2], unpack(stale))
end
return stale`;

redis.defineCommand('sweepOffline', { numberOfKeys: 2, lua: SWEEP_LUA });

const onlineCutoff = () => Date.now() - config.riderOfflineSec * 1000;

export async function recordPing(riderId: string, p: Point & { speed?: number; heading?: number }) {
  const now = Date.now();
  const fields: Record<string, string | number> = { lat: p.lat, lng: p.lng, ts: now };
  if (p.speed !== undefined) fields.speed = p.speed;
  if (p.heading !== undefined) fields.heading = p.heading;

  const res = await redis
    .pipeline()
    .geoadd(keys.geo, p.lng, p.lat, riderId)
    .zadd(keys.seen, now, riderId)
    .hset(keys.rider(riderId), fields)
    .hgetall(keys.riderJobs(riderId))
    .exec();

  const jobs = (res?.[3]?.[1] ?? {}) as Record<string, string>;
  const orderIds = Object.keys(jobs);
  if (orderIds.length) {
    const fix: RiderFix = { lat: p.lat, lng: p.lng, ts: now, speed: p.speed };
    const pipe = redis.pipeline();
    for (const orderId of orderIds) {
      const job = JSON.parse(jobs[orderId]) as Job;
      const eta = jobEta(job, riderId, fix);
      pipe.publish(
        keys.orderChannel(orderId),
        JSON.stringify({
          type: 'location',
          order_id: orderId,
          status: job.status,
          rider: { id: riderId, lat: p.lat, lng: p.lng, heading: p.heading ?? null },
          eta_seconds: eta?.seconds ?? null,
          eta_at: eta?.at ?? null,
          at: new Date(now).toISOString(),
        }),
      );
    }
    await pipe.exec();
  }
  return { online: true, ts: now, active_orders: orderIds };
}

function jobEta(job: Job, riderId: string, fix: RiderFix) {
  return estimateEta(
    {
      status: job.status,
      pickup: { lat: job.p[0], lng: job.p[1] },
      drop: { lat: job.d[0], lng: job.d[1] },
      prepMinutes: 0,
      createdAt: new Date(),
      riderId,
    },
    fix,
  );
}

export async function getFix(riderId: string): Promise<(RiderFix & { online: boolean }) | null> {
  const h = await redis.hgetall(keys.rider(riderId));
  if (!h.lat) return null;
  const ts = Number(h.ts);
  return {
    lat: Number(h.lat),
    lng: Number(h.lng),
    ts,
    speed: h.speed ? Number(h.speed) : undefined,
    online: ts > onlineCutoff(),
  };
}

export async function onlineFlags(riderIds: string[]) {
  if (!riderIds.length) return [];
  const scores = await redis.zmscore(keys.seen, ...riderIds);
  const cutoff = onlineCutoff();
  return scores.map((s) => s !== null && Number(s) > cutoff);
}

export async function nearbyOnline(center: Point, radiusKm: number, limit = 40): Promise<NearbyRider[]> {
  const raw = (await redis.geosearch(
    keys.geo, 'FROMLONLAT', center.lng, center.lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', limit, 'WITHDIST',
  )) as [string, string][];
  if (!raw.length) return [];
  const online = await onlineFlags(raw.map((r) => r[0]));
  return raw.filter((_, i) => online[i]).map(([id, dist]) => ({ id, distanceM: Math.round(Number(dist) * 1000) }));
}

export async function setJob(riderId: string, orderId: string, job: Job) {
  await redis.hset(keys.riderJobs(riderId), orderId, JSON.stringify(job));
}

export async function dropJob(riderId: string, orderId: string) {
  await redis.hdel(keys.riderJobs(riderId), orderId);
}

export async function sweepOffline(): Promise<string[]> {
  return (redis as any).sweepOffline(keys.seen, keys.geo, onlineCutoff());
}

export async function seedRiders(riders: { id: string; lat: number; lng: number }[]) {
  const now = Date.now();
  const pipe = redis.pipeline();
  for (const r of riders) {
    pipe.geoadd(keys.geo, r.lng, r.lat, r.id).zadd(keys.seen, now, r.id).hset(keys.rider(r.id), { lat: r.lat, lng: r.lng, ts: now });
  }
  await pipe.exec();
}

export async function onlineCount() {
  return redis.zcount(keys.seen, onlineCutoff(), '+inf');
}
