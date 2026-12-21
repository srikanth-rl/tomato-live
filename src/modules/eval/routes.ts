import { Type, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import type { Role } from '../../auth.js';
import { query } from '../../db.js';
import { randomPointNear, type Point } from '../../lib/geo.js';
import { errorResponses, LatLng } from '../../schemas.js';
import { seedRiders } from '../riders/locations.js';

const Actors = Type.Object({
  riders: Type.Optional(Type.Integer({ minimum: 0, maximum: 2000, default: 0 })),
  restaurants: Type.Optional(Type.Integer({ minimum: 0, maximum: 500, default: 0 })),
  customers: Type.Optional(Type.Integer({ minimum: 0, maximum: 5000, default: 0 })),
  near: Type.Optional(LatLng),
  rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 5, default: 2 })),
}, { examples: [{ riders: 3, restaurants: 1, customers: 2, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 }] });

const SPREAD_M: Record<string, number> = { restaurant: 1500, customer: 3500, rider: 2500 };

export default async function evalRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Test hook: create riders, restaurants and customers near a point (EVAL_ENABLED=true only)',
        body: Actors,
        response: errorResponses,
      },
    },
    async (req, reply) => {
      const near: Point = req.body.near ?? { lat: 12.9716, lng: 77.5946 };
      const capacity = req.body.rider_capacity ?? 2;
      const batch = Date.now().toString(36);
      const plan: { role: Role; n: number }[] = [
        { role: 'rider', n: req.body.riders ?? 0 },
        { role: 'restaurant', n: req.body.restaurants ?? 0 },
        { role: 'customer', n: req.body.customers ?? 0 },
      ];

      const roles: string[] = [];
      const names: string[] = [];
      const lats: number[] = [];
      const lngs: number[] = [];
      for (const { role, n } of plan) {
        for (let i = 0; i < n; i++) {
          const p = randomPointNear(near, SPREAD_M[role]);
          roles.push(role);
          names.push(`${role}-${batch}-${i + 1}`);
          lats.push(p.lat);
          lngs.push(p.lng);
        }
      }

      const { rows } = roles.length
        ? await query(
            `WITH u AS (
               INSERT INTO users (role, name, lat, lng)
               SELECT * FROM unnest($1::text[], $2::text[], $3::float8[], $4::float8[])
               RETURNING id, role, lat, lng
             ), r AS (
               INSERT INTO riders (user_id, capacity) SELECT id, $5 FROM u WHERE role = 'rider'
             )
             SELECT * FROM u`,
            [roles, names, lats, lngs, capacity],
          )
        : { rows: [] as any[] };

      const riders = rows.filter((r) => r.role === 'rider');
      await seedRiders(riders);
      const token = (r: { id: string; role: Role }) => app.signToken({ sub: r.id, role: r.role });
      const { rows: admin } = await query(
        `INSERT INTO users (role, name) VALUES ('admin', $1) RETURNING id, role`,
        [`admin-${batch}`],
      );

      return reply.status(200).send({
        riders: riders.map((r) => ({ id: r.id, token: token(r), capacity, location: { lat: r.lat, lng: r.lng } })),
        restaurants: rows.filter((r) => r.role === 'restaurant').map((r) => ({ id: r.id, token: token(r), location: { lat: r.lat, lng: r.lng } })),
        customers: rows.filter((r) => r.role === 'customer').map((r) => ({ id: r.id, token: token(r), location: { lat: r.lat, lng: r.lng } })),
        admin: { id: admin[0].id, token: token(admin[0]) },
      });
    },
  );
}
