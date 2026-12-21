# Tomato Live

Backend for order dispatch and live tracking (one city, ~50k orders/day). Built with Node + TypeScript, Fastify, Postgres, Redis and BullMQ.

- API docs: `/docs` (Swagger UI), raw spec at `/docs/json`
- Live tracking: SSE on `GET /api/orders/:id/track`

Live: https://tomato-live-h44w.onrender.com (docs at `/docs`). It's on Render's free tier, so the first request after idle can take ~1 minute.

Architecture, data model and trade-offs are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Feature status

| Item | Status |
|---|---|
| M1 auth, roles, validation, error format | done |
| M2 state machine, idempotent create | done |
| M3 rider locations in Redis GEO, offline after 60s | done |
| M4 queue-driven dispatch, 30s offers, concurrency safe | done |
| M5 SSE tracking with live ETA | done |
| M6 signed payment webhook, replay protection | done |
| M7 AI support with tool calls, delay classification | done (Claude needs `ANTHROPIC_API_KEY`, rules fallback otherwise) |
| G1 dispatch race tests | done |
| G2 simulator (riders + orders) | done |
| Bonus: batching, surge-aware assignment, rate limiting | done |
| Frontend | not built (API only) |

## Test logins

- Easiest: `POST /api/eval/actors` with `{"riders": 3, "restaurants": 1, "customers": 2}` returns ready-to-use tokens for every role, including an admin token.
- Admin login: `POST /api/auth/login` with `admin@tomato.dev` and the `ADMIN_PASSWORD` set on the deployment.
- Or register your own: `POST /api/auth/register` with role `customer`, `restaurant` (needs `location`) or `rider`.

## AI usage log

- Used Claude Code (Anthropic) as a coding assistant through the project: scaffolding modules, writing SQL for the dispatch path, the integration tests, the simulator and the Postman collection, and drafting docs.
- Design decisions I made and checked: keeping assignment safety in Postgres constraints, the offer/expiry flow, SSE over WebSocket, the payment replay rules.
- A real bug caught by the race tests: concurrent accepts read a stale offer status after waiting on the order lock; fixed by re-reading the offer after taking the lock.
- Everything was verified by running the test suite, a 300-order/100-rider simulation and the Postman collection against the live deployment.
- The support endpoint itself calls Claude (`claude-opus-5-5`) when a key is configured.

## Quick start

```bash
docker compose up -d        # postgres on 5433, redis on 6380
cp .env.example .env
npm install
npm run dev                 # runs migrations on boot, then http://localhost:3000/docs
```

Tests need a separate database (one time):

```bash
docker compose exec postgres psql -U tomato -c "CREATE DATABASE tomato_test"
npm test
```

There's also a Postman collection in `postman/` that walks through the whole flow (setup, order, payment, dispatch, delivery, support). Import it with the local environment and run it in order, or:

```bash
postman collection run postman/tomato-live.postman_collection.json -e postman/local.postman_environment.json
```

## How it's put together

It's a single deployable, split into modules under `src/modules`:

- `auth` - JWT login/register, roles, rate limiting
- `orders` - state machine, idempotent create, ETA
- `riders` - location pings and the Redis GEO store
- `dispatch` - queue, worker, offers, accept/decline, background sweepers
- `tracking` - SSE gateway
- `payments` - webhook verification
- `support` - AI support endpoint and delay classification
- `ops` - admin reports

Rough flow:

```
client -> Fastify API -> Postgres (orders, offers, events, payments)
                      -> Redis GEO (rider positions, last seen)
                      -> BullMQ "dispatch" queue -> worker -> offer to nearest free rider

Redis pub/sub (order:<id>) -> SSE -> customer
```

The HTTP handlers never do dispatch work themselves. Marking an order READY just puts a job on the queue.

## Auth

JWT bearer tokens with a `role` claim: customer, restaurant, rider or admin. Each route says which roles can call it, and handlers also check ownership (a restaurant can only touch its own orders, a rider only their own offers). Bodies/params/headers are validated with JSON schema (TypeBox), which also feeds the OpenAPI docs.

All errors come back in the same format:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "Cannot move order from PLACED to READY", "details": { "from": "PLACED", "to": "READY", "allowed": ["ACCEPTED", "CANCELLED"] } } }
```

## Orders

Statuses: PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED, or CANCELLED.

- ACCEPTED: restaurant or admin, and only after the payment webhook has marked the order paid
- READY: restaurant or admin (this queues dispatch)
- PICKED_UP / DELIVERED: the assigned rider or admin
- CANCELLED: customer/restaurant while PLACED or ACCEPTED, admin also while READY

Anything else gets a 409. Status changes lock the order row first, so two requests racing on the same order can't both win.

`POST /api/orders` needs an `Idempotency-Key` header. There's a unique index on (customer_id, idempotency_key) and the insert uses `ON CONFLICT DO NOTHING`, so retries (even concurrent ones) return the same order. Same key with a different body is a 422. Replayed responses have `Idempotent-Replayed: true`.

Example:

```http
POST /api/orders
Authorization: Bearer <customer token>
Idempotency-Key: checkout-123

{ "restaurant_id": "...", "items": [{ "name": "Masala Dosa", "quantity": 2, "price": 120 }], "delivery": { "lat": 12.97, "lng": 77.60 } }
```

`delivery` is optional (falls back to the customer's location). I also accept `qty`, `unit_price`, `dropoff` and `delivery_location` since the brief didn't fix a body shape. `total` is the items plus a distance-based delivery fee.

## Rider locations

Pings go to Redis only, no DB write: one pipeline with GEOADD, a ZADD into a "last seen" sorted set, and an HSET with the latest fix. Finding riders is a GEOSEARCH around the restaurant, then a ZMSCORE to drop anyone stale. A small Lua script runs every 5s and removes riders who haven't pinged for 60s; if they had an active order the customer gets a `rider_offline` event.

## Dispatch

When an order becomes READY a job is added to the `dispatch` queue (deduped per order). The worker searches 3km, then 6km, then 10km around the restaurant, ranks the free riders and gives the best one a 30 second offer.

The double-assignment protection lives in Postgres, not in the worker:

- `riders.load` counts pending offers plus active orders. Creating an offer is a single statement that only increments load `WHERE load < capacity`, so a rider can't be offered more than they can carry.
- Partial unique indexes allow only one pending and one accepted offer per order, and there's a check constraint `load <= capacity`. Even if a code path is wrong the DB will refuse it.
- Accept locks the order, checks the offer is still pending and not expired, and only sets `rider_id` if it's still null.
- A sweeper runs every second, expires old offers in bulk (SKIP LOCKED), gives the capacity back and requeues the order for the next rider. Riders who already had that order in the last 3 minutes are skipped.
- If nobody is in range the job retries every 2s, and another sweeper requeues READY orders that somehow have no rider and no live offer.
- Locks are always taken in the same order (order, then offer, then rider) so cancel/accept/expiry can't deadlock.

Riders can also decline (`POST /api/riders/:id/offers/:offerId/decline`), which moves the order on straight away.

## Tracking

```bash
curl -N "http://localhost:3000/api/orders/<id>/track" -H "Authorization: Bearer <token>"
# in a browser: new EventSource(`/api/orders/${id}/track?token=${jwt}`)
```

Events:

- `snapshot` - full order on connect (status, eta, rider location)
- `status` - any status change, payment, rider assigned
- `location` - every rider ping, with a fresh `eta_seconds`
- `dispatch` - an offer was sent to a rider
- `rider_offline` - assigned rider stopped pinging

The stream ends after DELIVERED or CANCELLED and sends a keepalive comment every 15s. Each server instance keeps one Redis subscriber and fans out to its own connections.

ETA is straight-line distance times 1.35 (rough road factor) at 20 km/h, mixed with the rider's own speed if they send it. Before pickup it adds remaining prep time and the trip to the restaurant.

## Payments

`POST /api/payments/webhook` checks `X-Signature: t=<unix>,v1=<hex>` where the hex is HMAC-SHA256 of `"<t>.<raw body>"`, using the raw request bytes and a timing-safe compare.

- bad/missing signature or timestamp older than 5 min: 401
- the exact same signed request sent twice: 409 (replay)
- same event id re-sent with a new signature: 200 with `duplicate: true`, nothing changes
- amount doesn't match the order total: 422
- valid `payment.succeeded`: order gets `payment_status: PAID`

Event ids have a primary key, so an event is processed once no matter how many times it arrives.

## Support (AI)

`POST /api/support/ask` with `{ "question": "...", "order_id": "optional" }`.

The answer only comes from tool calls on real data: `get_order`, `get_live_location`, `explain_delay`, `list_recent_orders`. The tools are scoped to whoever is asking, so you can't ask about someone else's order.

If `ANTHROPIC_API_KEY` is set it uses Claude for the tool loop. I then check the reply: if it didn't call an order tool, or it says delivered/cancelled/on the way when the DB says otherwise, I throw it away and use the rules answer. Without a key the rules engine calls the same tools and fills in templates, so it still works on the free deploy. The response always includes the real `status` from the DB and the list of tool calls.

For ops there's `GET /api/ops/delays` (admin), which classifies late or at-risk orders from their timeline: payment pending, restaurant slow to accept, kitchen delay, no rider available, riders declining, slow pickup, slow delivery, rider signal lost, high demand.

## Extras

- Batching: a rider already holding a READY order from a restaurant within ~600m, going roughly the same direction (within 45 degrees), gets a boost in ranking, so a second order on that route tends to go to them. Those offers have `batched: true`.
- Surge: every 5s I compute waiting orders / free online riders. Above 1.5 the worker starts at the wider radius and leans harder on batching. Shown in `/api/ops/stats`.
- Rate limiting: per user in Redis (1200/min default, lower on pings, SSE and support) and per IP on login/register. Over the limit you get 429 with `Retry-After`.

## Endpoints

```
POST /api/auth/register                         public
POST /api/auth/login                            public
GET  /api/me                                    any role
POST /api/orders                                customer (Idempotency-Key header)
GET  /api/orders                                any role, own orders
GET  /api/orders/:id                            participants, admin
POST /api/orders/:id/status                     see Orders section
GET  /api/orders/:id/track                      participants, admin (SSE)
POST /api/riders/:id/location                   rider (self)
GET  /api/riders/:id                            rider (self), admin
GET  /api/riders/:id/offers                     rider (self), admin
POST /api/riders/:id/offers/:offerId/accept     rider (self)
POST /api/riders/:id/offers/:offerId/decline    rider (self)
POST /api/payments/webhook                      signed
POST /api/support/ask                           customer, admin
GET  /api/ops/delays | /api/ops/stats           admin
POST /api/eval/actors                           only with EVAL_ENABLED=true
```

## Test hooks

- `POST /api/eval/actors` with `{"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}` returns riders/restaurants/customers with ids and tokens (plus an admin token). Riders start online at a random spot near `near` and go offline if they don't ping within 60s.
- `GET /api/riders/:id/offers` returns `{"offers": [{"offer_id", "order_id", ...}]}`.
- Webhook secret is read from `PAYMENT_WEBHOOK_SECRET` (set to `whsec_aiopen_r2_test` on the deployment).

## Tests and simulator

`npm test` runs integration tests against real Postgres and Redis. The dispatch ones cover concurrent accepts on one offer, 25 workers dispatching the same order at once, a storm where riders also try to grab each other's offers, offer expiry moving to the next rider, offline riders being skipped, and capacity coming back after delivery. The rest cover idempotency, transitions, webhooks, SSE and support.

The simulator creates riders that move around, ping every 5s, accept offers, pick up and deliver, while orders get placed, paid and marked ready:

```bash
npm run simulate -- --base http://localhost:3000 --orders 300 --riders 100 --window 120
```

On my laptop with 300 orders over 2 minutes and 100 riders (capacity 2): all 300 assigned and delivered, 0 double assignments, no rider ever over capacity, READY to assigned around 0.5s median / 1s p95 (that includes the simulator polling offers once a second).

## Deploy (free, Render)

`render.yaml` sets up a free web service, a free Key Value (Valkey) instance and a free Postgres.

1. Push the repo to GitHub
2. Render: New -> Blueprint -> pick the repo
3. Add `ANTHROPIC_API_KEY` if you want Claude in support (optional)
4. Open `/health` once it's up

The webhook secret, `EVAL_ENABLED`, JWT secret and admin password are already in the blueprint. The free instance sleeps after 15 min idle, so hit `/health` first and give it a minute to wake up. Free Render Postgres expires after 30 days. Neon and Upstash also work (`DATABASE_SSL=true`, `rediss://` URL), but BullMQ talks to Redis a lot and will eat Upstash's free command quota.

There's a Dockerfile too, and `docker compose --profile app up --build` runs the whole thing in containers.

## Config

See `.env.example`. The main ones:

- `DATABASE_URL`, `DATABASE_SSL`, `REDIS_URL`
- `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET`
- `EVAL_ENABLED` - turns on `/api/eval/actors`
- `ADMIN_EMAIL` / `ADMIN_PASSWORD` - creates an admin login on boot
- `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` (default `claude-opus-5-5`)
- `OFFER_TTL_SEC` (30), `DISPATCH_RADII_KM` (3,6,10), `RIDER_OFFLINE_SEC` (60), `CITY_SPEED_KMPH` (20)
- `RATE_LIMIT_PER_MIN` (1200), `RATE_LIMIT_ENABLED`
- `RUN_WORKERS` - set to false for API-only instances

## Things I'd do next

- Offers go to one rider at a time as the brief asks. Offering to the top 2-3 at once would assign faster but means more failed accepts.
- ETA is straight-line based. A real routing engine (OSRM or Valhalla) would make it much better.
- I only keep each rider's latest position. Storing a sampled track would help with disputes and analytics.
- Workers run inside the web process so it fits on one free instance. To scale, run API instances with `RUN_WORKERS=false` plus a separate worker. All coordination already goes through Postgres and Redis, so nothing else needs to change.
