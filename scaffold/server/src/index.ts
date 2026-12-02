import express from 'express';
import { createServer } from 'node:http';
import { createApiRouter } from './api.js';
import { createAuthRouter } from './auth.js';
import { config } from './config.js';
import { ensureIndexes, getDb } from './db.js';
import { createGraderRouter } from './grader.js';
import { startOutboxWorker } from './outbound.js';
import { getRedis } from './redis.js';
import { createWebhookRouter } from './webhooks.js';
import { attachWebSocketServer } from './ws.js';

const app = express();
let ready = false;

app.get('/healthz', (_req, res) => {
  if (!ready) return res.status(503).json({ ok: false });
  res.json({ ok: true });
});

app.use(createWebhookRouter());
app.use(createGraderRouter());
app.use(createAuthRouter());
app.use(createApiRouter());

// Everything else is yours.

async function init(): Promise<void> {
  for (;;) {
    try {
      const db = await getDb();
      await ensureIndexes(db);
      const redis = getRedis();
      await redis.ping();
      ready = true;
      console.log('mongo and redis ready');
      return;
    } catch (err) {
      console.error('waiting for dependencies:', err instanceof Error ? err.message : err);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

// A plain http server, so you can attach WebSockets to it.
const server = createServer(app);
attachWebSocketServer(server);
server.listen(config.port, () => {
  console.log(`server on http://localhost:${config.port}`);
  void init();
  startOutboxWorker(() => ready);
});
