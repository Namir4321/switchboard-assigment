# Switchboard

Switchboard is a multi-tenant shared team inbox for customer support agents. It ingests inbound customer messages and delivery status updates from Pigeon webhooks, persists conversations and a durable outbound reply outbox in MongoDB, coordinates distributed rate limits, sessions, and WebSocket fan-out through Redis, authenticates agents via OpenID Connect (PKCE S256), and serves a real-time React inbox UI.

## Requirements

- Node.js 22+
- Docker (for MongoDB, Redis, Pigeon, Mock IdP, and Paybox)

## Run from a clean clone

```bash
npm run up                  # start MongoDB, Redis, and simulator services
npm run scaffold:install    # install server and web dependencies
npm run start:server        # start API/WebSocket server on PORT (default 4000)
npm run scaffold:web        # start React app on http://localhost:5173
```

## How to test

Stop `npm run start:server` before running `npm run check` or `npm run check:full` (the check harness starts its own server instances behind a load balancer on `:4000`).

```bash
npm run check                           # Level 1 automated check
npm run check:full                      # Levels 1, 2, 3, and 5 -> writes CHECK_REPORT.json
npm --prefix scaffold/server test       # unit tests (4 tests in test/core.test.ts)
```

To run the standalone Level 4 self-check script against a running server (`npm run start:server`):

```bash
node level4-check.mjs
```

## Map of `scaffold/server/src`

- `api.ts` — authenticated workspace REST routes (`/api/me`, conversations, messages, claim, status, reply)
- `auth.ts` — OIDC Authorization Code + PKCE (`S256`) login/callback/logout and Redis session/membership middleware
- `config.ts` — environment-driven configuration with harness development defaults
- `conversations.ts` — atomic conversation claiming (`updateOne` + unique index) and open/closed status updates
- `db.ts` — MongoDB client connection (`getDb`) and repeatable index creation (`ensureIndexes`)
- `frames.ts` — per-workspace monotonic `seq` allocation, MongoDB frame persistence, and Redis Pub/Sub publishing
- `grader.ts` — `x-grader-token`-guarded `/__grader/*` endpoints (`reset`, `snapshot`, `reply`, `claim`)
- `index.ts` — Express + HTTP/WebSocket bootstrap, `/healthz` readiness probe, and outbox worker startup
- `outbound.ts` — durable reply outbox (`queueReply`), Redis Lua token bucket, `Retry-After`/`503` backoff, and lease worker
- `redis.ts` — shared `ioredis` command client (`getRedis`) and Pub/Sub subscriber factory (`createRedisSubscriber`)
- `webhooks.ts` — `POST /webhooks/pigeon` raw-body HMAC verification, timestamp check, deduplication, and status ranking
- `ws.ts` — authenticated `/ws` upgrade handler, Redis `frames:*` fan-out, and `?after=<seq>` replay with buffering
