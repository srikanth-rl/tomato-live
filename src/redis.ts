import { Redis, type RedisOptions } from 'ioredis';
import type { ConnectionOptions } from 'bullmq';
import { config } from './config.js';

export const createRedis = (opts: RedisOptions = {}) => new Redis(config.redisUrl, { lazyConnect: false, ...opts });

export function connectionOptions(): ConnectionOptions {
  const u = new URL(config.redisUrl);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: Number(u.pathname.slice(1) || 0),
    tls: u.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}

export const redis = createRedis();
export const subscriber = createRedis({ maxRetriesPerRequest: null });

export const keys = {
  geo: 'riders:geo',
  seen: 'riders:seen',
  rider: (id: string) => `rider:${id}`,
  riderJobs: (id: string) => `rider:${id}:jobs`,
  orderChannel: (id: string) => `order:${id}`,
  surge: 'dispatch:surge',
};

export const publishOrderEvent = (orderId: string, event: Record<string, unknown>) =>
  redis.publish(keys.orderChannel(orderId), JSON.stringify({ order_id: orderId, at: new Date().toISOString(), ...event }));
