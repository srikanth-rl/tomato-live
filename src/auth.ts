import fastifyJwt from '@fastify/jwt';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.js';
import { forbidden, unauthorized } from './errors.js';
import { rateLimit } from './lib/rateLimit.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Principal {
  sub: string;
  role: Role;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: Principal;
    user: Principal;
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    authorize: (...roles: Role[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    signToken: (p: Principal) => string;
  }
  interface FastifyContextConfig {
    rateLimit?: number;
  }
}

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 32);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string | null) {
  const [scheme, salt, hash] = stored?.split('$') ?? [];
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

export const authPlugin = fp(async (app: FastifyInstance) => {
  await app.register(fastifyJwt, { secret: config.jwtSecret, sign: { expiresIn: '24h' } });

  app.decorate('signToken', (p: Principal) => app.jwt.sign({ sub: p.sub, role: p.role }));

  app.decorate('authorize', (...roles: Role[]) => async (req: FastifyRequest, reply: FastifyReply) => {
    const queryToken = (req.query as Record<string, string> | undefined)?.token;
    try {
      if (queryToken && !req.headers.authorization) req.user = app.jwt.verify<Principal>(queryToken);
      else await req.jwtVerify();
    } catch {
      throw unauthorized();
    }
    if (roles.length && !roles.includes(req.user.role)) throw forbidden();
    await rateLimit(reply, `u:${req.user.sub}`, req.routeOptions.config.rateLimit);
  });
});
