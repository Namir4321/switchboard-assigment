# Decisions

## What was built

- **Server (`scaffold/server/src/`):**
  - `db.ts` & `redis.ts`: MongoDB connection + repeatable index creation (`inbound`, `conversations`, `outbound`, `frames`, `counters`) and `ioredis` clients (command + pub/sub subscriber). `/healthz` returns `503` until both stores and indexes are ready.
  - `webhooks.ts`: Raw-body HMAC-SHA256 verification (`crypto.timingSafeEqual` with length pre-check), 5-minute replay window, malformed JSON handling (`400`), graceful `200` ignore on unknown event types/workspaces/untracked `client_ref`, idempotent `$setOnInsert` inbound persistence, `occurred_at` ordering, and monotonic status transitions (`queued < sent < delivered = failed`).
  - `outbound.ts`: Durable MongoDB outbox (`202` after insert, unique `(workspace, client_ref)`), background worker with 15s atomic leases (`lockedUntil`) for `SIGKILL` / multi-instance failover, `Idempotency-Key` on every `POST /v1/messages`, Redis Lua token bucket (capacity 8, conservative 3.5/s refill) + shared `cooloff:<workspace>` key for `429 Retry-After` and `503` backoff.
  - `conversations.ts`: Atomic single-statement `updateOne` claiming (`assignee: null | agent` with unique `(workspace, contact)` catching `11000` as `409`), plus open/closed status toggling.
  - `auth.ts` & `api.ts`: OIDC Authorization Code + PKCE (`S256`) verified via `jose` (`createRemoteJWKSet`), Redis-stored PKCE state and sessions, host-only HTTP-only `sb_session` cookie, and unified workspace membership middleware (`401`/`403`).
  - `frames.ts` & `ws.ts`: Per-workspace monotonic `seq` frames persisted in MongoDB and broadcast across instances via Redis Pub/Sub, with `?after=<seq>` replay and gap-free buffering.
- **Frontend (`scaffold/web/src/`):** React shared inbox with Mock IdP login, workspace switcher, paginated/filterable conversation list, claim/close/reopen actions, reply composer with live delivery statuses, and WebSocket gap detection + `?after=` reconnect.
- **Tests (`scaffold/server/test/core.test.ts`):** Unit tests for webhook signature parsing, raw-body HMAC verification, monotonic status transitions, and cookie parsing.

## What was cut

- **E2E encrypted private notes (`PROTOCOL.md`):** Cut to keep scope focused on reliability, crash recovery, multi-instance failover, and tenant isolation.
- **Elasticsearch search & Paybox billing (`BONUS_BILLING.md`):** Cut due to the 2-hour scope.

## Assumptions

- `config.pigeon.apiKeys` defines the known workspaces (`ws_acme`, `ws_globex`).
- `http://localhost` / `http://127.0.0.1` plain HTTP is used in dev/check environments, so session cookies omit `Secure` and `Domain` attributes so both hosts work.

## Known weak spots

- **Non-transactional claim/reply frame emission:** MongoDB runs as a standalone single node (not a replica set), so updating a conversation or inserting an outbox item and calling `emitFrame` are separate writes. A `SIGKILL` right between them can drop the real-time WebSocket notification (though database truth and `/__grader/snapshot` remain intact, and the UI recovers on refresh).
- **Best-effort `seq` Redis lock:** `emitFrame` uses a 1s TTL Redis lock (`lock:seq:<workspace>`) to keep `seq` allocation and Redis Pub/Sub in strict order; under extreme contention (>1s wait) it falls back to proceeding unlocked, in which case clients rely on gap detection and `?after=` reconnect.
- **Outbound `429`/`503` cooldown sharing:** The `cooloff:<workspace>` key is shared across instances, which ensures `0` requests during `Retry-After`, though an in-flight request already dispatched before another instance receives `429` could still hit Pigeon concurrently.
