import { Type, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import { hashPassword, verifyPassword } from '../../auth.js';
import { config } from '../../config.js';
import { query } from '../../db.js';
import { AppError, badRequest, unauthorized } from '../../errors.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { bearer, errorResponses, LatLng } from '../../schemas.js';

const Register = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
  email: Type.String({ format: 'email', maxLength: 200 }),
  password: Type.String({ minLength: 8, maxLength: 200 }),
  role: Type.Union([Type.Literal('customer'), Type.Literal('restaurant'), Type.Literal('rider')]),
  location: Type.Optional(LatLng),
  capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
  prep_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })),
}, { examples: [{ name: 'Asha', email: 'asha@example.com', password: 'password123', role: 'customer', location: { lat: 12.9716, lng: 77.5946 } }] });

const Login = Type.Object(
  { email: Type.String({ format: 'email' }), password: Type.String({ minLength: 1 }) },
  { examples: [{ email: 'asha@example.com', password: 'password123' }] },
);

const publicUser = (u: any) => ({ id: u.id, role: u.role, name: u.name, email: u.email });

export async function ensureAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  await query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'`,
    [config.adminEmail.toLowerCase(), await hashPassword(config.adminPassword)],
  );
}

export default async function authRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  app.post(
    '/api/auth/register',
    { schema: { tags: ['auth'], summary: 'Create a customer, restaurant or rider account', body: Register, response: errorResponses } },
    async (req, reply) => {
      await rateLimit(reply, `ip:${req.ip}:auth`, 30);
      const b = req.body;
      if (b.role === 'restaurant' && !b.location) throw badRequest('Restaurants need a location', [{ field: 'location', message: 'required' }]);
      const { rows } = await query(
        `WITH u AS (
           INSERT INTO users (role, name, email, password_hash, lat, lng, prep_minutes)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (email) DO NOTHING RETURNING *
         ), r AS (
           INSERT INTO riders (user_id, capacity) SELECT id, $8 FROM u WHERE role = 'rider'
         )
         SELECT * FROM u`,
        [b.role, b.name, b.email.toLowerCase(), await hashPassword(b.password), b.location?.lat ?? null, b.location?.lng ?? null, b.prep_minutes ?? 15, b.capacity ?? 2],
      );
      if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
      return reply.status(201).send({ user: publicUser(rows[0]), token: app.signToken({ sub: rows[0].id, role: rows[0].role }) });
    },
  );

  app.post('/api/auth/login', { schema: { tags: ['auth'], summary: 'Exchange email and password for a JWT', body: Login, response: errorResponses } }, async (req, reply) => {
    await rateLimit(reply, `ip:${req.ip}:auth`, 30);
    const { rows } = await query('SELECT * FROM users WHERE email = $1', [req.body.email.toLowerCase()]);
    if (!(await verifyPassword(req.body.password, rows[0]?.password_hash ?? null))) throw unauthorized('Invalid email or password');
    return { user: publicUser(rows[0]), token: app.signToken({ sub: rows[0].id, role: rows[0].role }) };
  });

  app.get('/api/me', { schema: { tags: ['auth'], summary: 'Current principal', security: bearer }, onRequest: app.authorize() }, async (req) => {
    const { rows } = await query('SELECT id, role, name, email, lat, lng FROM users WHERE id = $1', [req.user.sub]);
    return rows[0] ?? { id: req.user.sub, role: req.user.role };
  });
}
