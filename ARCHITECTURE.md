# Architecture

## Diagram

```
                       +----------------------------------------------+
 customer / restaurant |               Fastify app (one process)      |
 rider / admin  ------>|  auth | orders | riders | payments | support  |
 payment provider ---->|  ops  | tracking (SSE)                       |
                       +---+-------------+---------------+------------+
                           |             |               |
                      SQL  |   GEOADD,   |  queue.add    |  SUBSCRIBE order:<id>
                           v   ZADD      v               v
                    +-----------+   +-----------+   +----------------+
                    | Postgres  |   |  Redis    |   | BullMQ         |
                    | orders    |   |  GEO set  |   | "dispatch"     |
                    | offers    |   |  last seen|   +-------+--------+
                    | riders    |   |  pub/sub  |           |
                    | events    |   +-----+-----+           v
                    | payments  |         ^          dispatch worker
                    +-----+-----+         |          (GEOSEARCH -> rank ->
                          ^               |           offer in one SQL stmt)
                          |               |
                          +---- sweepers (1s / 5s / 10s) ----+
                               expire offers, mark riders offline,
                               surge, requeue stranded orders
```

Request path vs background path:

- HTTP handlers only read/write state and enqueue. Nothing slow runs inside a request.
- The dispatch worker and sweepers run in the same process (so one free instance is enough) but only talk to Postgres and Redis, so they can be split into their own deployment with `RUN_WORKERS=false` on the API side.
- Every status change and rider ping is published to `order:<id>` on Redis. Each instance has one subscriber and forwards to its open SSE connections.

## Data model

Postgres (`migrations/001_init.sql`):

| Table | Key columns | Notes |
|---|---|---|
| users | id, role, email, password_hash, lat, lng, prep_minutes | one table for all roles; restaurants/customers have a location |
| riders | user_id, capacity, load | `load` = pending offers + active orders, `CHECK (load <= capacity)` |
| orders | id, customer_id, restaurant_id, rider_id, status, payment_status, items, total, pickup/drop lat-lng, idempotency_key, promised_at, a timestamp per stage | `UNIQUE (customer_id, idempotency_key)` |
| offers | id, order_id, rider_id, status, expires_at, distance_m, batched | partial unique: one PENDING and one ACCEPTED per order |
| order_events | order_id, type, data, created_at | timeline used by support and delay classification |
| payment_events | id (provider event id), type, order_id, amount, outcome | primary key makes webhook processing idempotent |

Redis:

| Key | Type | Purpose |
|---|---|---|
| `riders:geo` | GEO | rider positions for nearest search |
| `riders:seen` | ZSET (ms) | last ping, offline after 60s |
| `rider:<id>` | HASH | latest fix (lat, lng, ts, speed) |
| `rider:<id>:jobs` | HASH | active orders of a rider, so a ping can publish ETA without a DB query |
| `order:<id>` | pub/sub | tracking events |
| `whsig:<sig>` | STRING, TTL | replay protection for webhooks |
| `rl:*` | STRING, TTL | rate limit counters |

## Trade-offs

- **Correctness in Postgres, speed in Redis.** Positions change every 5s and are only needed "latest", so they live in Redis and never hit the DB. Assignment must never be wrong, so it relies on row locks, conditional updates and unique/check constraints rather than on worker logic or Redis locks.
- **Offer to one rider at a time.** Matches the brief (30s then next rider) and keeps accept conflicts near zero. Broadcasting to the top few riders would assign faster.
- **Sweeper for expiry instead of a delayed job per offer.** One indexed query per second expires everything due and can't lose a timer if a process restarts.
- **SSE instead of WebSocket.** Tracking is one-way, SSE works through proxies and needs no extra library. Riders send pings over normal HTTP.
- **Straight-line ETA with a road factor.** Cheap and updates on every ping; a routing engine would be more accurate.
- **Workers inside the web process.** Fits the free tier. Splitting them out is a config change, not a code change.
- **AI support with a rules fallback.** Claude answers only from tool results and is overridden if it contradicts the DB; without an API key the same tools feed templates, so the endpoint never depends on a paid service.
