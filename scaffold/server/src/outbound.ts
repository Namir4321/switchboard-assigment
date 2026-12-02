import type { ObjectId } from 'mongodb';
import { config } from './config.js';
import { getDb } from './db.js';
import { emitFrame } from './frames.js';
import { getRedis } from './redis.js';

interface OutboundDoc {
  _id: ObjectId;
  workspace: string;
  contact: string;
  text: string;
  client_ref: string;
  status: 'queued' | 'sent' | 'delivered' | 'failed';
  sendState: 'pending' | 'done' | 'dead';
  nextAttemptAt: Date;
  lockedUntil: Date | null;
  attempts: number;
  pigeonId: string | null;
  createdAt: Date;
}

const TOKEN_BUCKET_LUA = `
-- KEYS[1]=bucket key, KEYS[2]=cooloff key; ARGV[1]=capacity, ARGV[2]=refill per sec
local cool = redis.call('PTTL', KEYS[2])
if cool > 0 then
  return cool
end
local t = redis.call('TIME')
local now = t[1]*1000 + math.floor(t[2]/1000)
local d = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(d[1]) or tonumber(ARGV[1])
local ts = tonumber(d[2]) or now
tokens = math.min(tonumber(ARGV[1]), tokens + (now-ts)/1000*tonumber(ARGV[2]))
if tokens >= 1 then
  redis.call('HSET', KEYS[1], 'tokens', tokens-1, 'ts', now)
  redis.call('PEXPIRE', KEYS[1], 60000)
  return 0
else
  redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
  redis.call('PEXPIRE', KEYS[1], 60000)
  return math.ceil((1-tokens)/tonumber(ARGV[2])*1000)
end
`;

async function takeWorkspaceToken(workspace: string): Promise<number> {
  const redis = getRedis();
  const res = await redis.eval(
    TOKEN_BUCKET_LUA,
    2,
    `bucket:${workspace}`,
    `cooloff:${workspace}`,
    '8',
    '3.5',
  );
  return Number(res) || 0;
}

async function setWorkspaceCooloff(workspace: string, ms: number): Promise<void> {
  const redis = getRedis();
  await redis.set(`cooloff:${workspace}`, '1', 'PX', Math.max(100, Math.ceil(ms)));
}

export async function queueReply(
  workspace: string,
  contact: string,
  text: string,
  clientRef: string,
): Promise<'ok' | 'not_found'> {
  if (!Object.hasOwn(config.pigeon.apiKeys, workspace)) {
    return 'not_found';
  }

  const db = await getDb();
  const now = new Date();
  let inserted = false;

  try {
    await db.collection('outbound').insertOne({
      workspace,
      contact,
      text,
      client_ref: clientRef,
      status: 'queued',
      sendState: 'pending',
      nextAttemptAt: now,
      lockedUntil: null,
      attempts: 0,
      pigeonId: null,
      createdAt: now,
    });
    inserted = true;
  } catch (err: unknown) {
    if ((err as { code?: number })?.code !== 11000) throw err;
  }

  await db.collection('conversations').updateOne(
    { workspace, contact },
    {
      $max: { lastActivityAt: now },
      $setOnInsert: { workspace, contact, assignee: null, status: 'open' },
    },
    { upsert: true },
  );

  if (inserted) {
    await emitFrame(db, workspace, `st:${clientRef}:queued`, {
      type: 'message.status',
      contact,
      client_ref: clientRef,
      status: 'queued',
      text,
      created_at: now.toISOString(),
    });
  }

  return 'ok';
}

async function processOneJob(): Promise<boolean> {
  const db = await getDb();
  const outbound = db.collection<OutboundDoc>('outbound');
  const now = new Date();

  const job = await outbound.findOneAndUpdate(
    {
      sendState: 'pending',
      nextAttemptAt: { $lte: now },
      $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }],
    },
    { $set: { lockedUntil: new Date(now.getTime() + 15000) } },
    { sort: { nextAttemptAt: 1, createdAt: 1 }, returnDocument: 'after' },
  );

  if (!job) return false;

  const apiKey = config.pigeon.apiKeys[job.workspace];
  if (!apiKey) {
    await outbound.updateOne(
      { _id: job._id },
      { $set: { status: 'failed', sendState: 'dead', lockedUntil: null } },
    );
    return true;
  }

  const waitMs = await takeWorkspaceToken(job.workspace);
  if (waitMs > 0) {
    await outbound.updateOne(
      { _id: job._id },
      { $set: { lockedUntil: null, nextAttemptAt: new Date(Date.now() + waitMs) } },
    );
    return true;
  }

  try {
    const res = await fetch(`${config.pigeon.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'idempotency-key': job.client_ref,
      },
      body: JSON.stringify({
        to: job.contact,
        text: job.text,
        client_ref: job.client_ref,
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (res.ok) {
      const body = (await res.json().catch(() => ({}))) as { id?: string };
      await outbound.updateOne(
        { _id: job._id },
        {
          $set: {
            sendState: 'done',
            lockedUntil: null,
            pigeonId: typeof body.id === 'string' ? body.id : job.pigeonId,
          },
        },
      );
      return true;
    }

    if (res.status === 429) {
      const retryHeader = Number(res.headers.get('retry-after') || '2');
      const retrySec = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : 2;
      const delayMs = retrySec * 1000 + 150;
      await setWorkspaceCooloff(job.workspace, delayMs);
      await outbound.updateOne(
        { _id: job._id },
        {
          $set: { lockedUntil: null, nextAttemptAt: new Date(Date.now() + delayMs) },
          $inc: { attempts: 1 },
        },
      );
      return true;
    }

    if (res.status >= 400 && res.status < 500) {
      const upd = await outbound.updateOne(
        { _id: job._id, status: { $in: ['queued', 'sent'] } },
        { $set: { status: 'failed', sendState: 'dead', lockedUntil: null } },
      );
      if (upd.modifiedCount > 0) {
        await emitFrame(db, job.workspace, `st:${job.client_ref}:failed`, {
          type: 'message.status',
          contact: job.contact,
          client_ref: job.client_ref,
          status: 'failed',
        });
      }
      return true;
    }

    // 5xx (e.g. 503 outage or transient error): exponential backoff and retry forever
    const nextAttempts = job.attempts + 1;
    const backoffMs = Math.min(500 * 2 ** Math.min(nextAttempts, 4), 5000);
    await setWorkspaceCooloff(job.workspace, 400);
    await outbound.updateOne(
      { _id: job._id },
      {
        $set: { lockedUntil: null, nextAttemptAt: new Date(Date.now() + backoffMs) },
        $inc: { attempts: 1 },
      },
    );
    return true;
  } catch {
    // Network error or 5s timeout: retry safely with same Idempotency-Key
    const nextAttempts = job.attempts + 1;
    const backoffMs = Math.min(500 * 2 ** Math.min(nextAttempts, 4), 5000);
    await outbound.updateOne(
      { _id: job._id },
      {
        $set: { lockedUntil: null, nextAttemptAt: new Date(Date.now() + backoffMs) },
        $inc: { attempts: 1 },
      },
    );
    return true;
  }
}

export function startOutboxWorker(isReady: () => boolean): void {
  const loop = async () => {
    for (;;) {
      if (!isReady()) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      try {
        const worked = await processOneJob();
        if (!worked) {
          await new Promise((r) => setTimeout(r, 200));
        }
      } catch (err) {
        console.error('outbox worker error:', err instanceof Error ? err.message : err);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  };
  void loop();
}
