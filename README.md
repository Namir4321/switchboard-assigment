# Switchboard

Shared multi-tenant customer support inbox built on Node 22, Express, MongoDB, Redis, WebSockets, and React.

## Prerequisites

- Node.js 22+
- Docker Desktop (or local MongoDB `:27017` and Redis `:6379` + `npm run mocks`)

## Quick start (clean clone)

```bash
npm run up                  # starts MongoDB, Redis, Pigeon (:4010), Mock IdP (:4020), Paybox (:4030)
# (If running without Docker, start local MongoDB & Redis and run `npm run mocks` in another terminal.)

npm run scaffold:install    # installs server and web dependencies
npm run doctor              # verify all dependencies and ports
```

Run the backend and React app in separate terminals:

```bash
npm run scaffold:server     # server on http://localhost:4000
npm run scaffold:web        # React UI on http://localhost:5173
```

Open `http://localhost:5173` and sign in via the Mock IdP.

## Checks and tests

Stop `scaffold:server` before running the check harness (the harness starts its own server instances behind a load balancer on `:4000`):

```bash
npm --prefix scaffold/server test
npm --prefix scaffold/server run typecheck
npm --prefix scaffold/web run typecheck
npm run check               # Level 1
npm run check:full          # Levels 1, 2, 3, and 5 -> writes CHECK_REPORT.json
```
