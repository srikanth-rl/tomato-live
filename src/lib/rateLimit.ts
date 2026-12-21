import type { FastifyReply } from 'fastify';
import { config } from '../config.js';
import { AppError } from '../errors.js';
import { redis } from '../redis.js';

export async function rateLimit(reply: FastifyReply, key: string, limit = config.rateLimit.perMinute, windowMs = 60_000) {
  if (!config.rateLimit.enabled) return;
  const window = Math.floor(Date.now() / windowMs);
  const k = `rl:${key}:${window}`;
  const [[, count]] = (await redis.multi().incr(k).pexpire(k, windowMs).exec()) as [[unknown, number]];
  const remaining = Math.max(0, limit - count);
  reply.header('x-ratelimit-limit', limit).header('x-ratelimit-remaining', remaining);
  if (count > limit) {
    const retryAfter = Math.ceil(((window + 1) * windowMs - Date.now()) / 1000);
    reply.header('retry-after', retryAfter);
    throw new AppError(429, 'RATE_LIMITED', `Too many requests, retry in ${retryAfter}s`);
  }
}
