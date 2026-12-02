import crypto from 'node:crypto';
import type { Db } from 'mongodb';
import { getRedis } from './redis.js';

export interface FrameDoc {
  workspace: string;
  seq: number;
  key: string;
  payload: Record<string, unknown>;
}

async function withSeqLock<T>(workspace: string, fn: () => Promise<T>): Promise<T> {
  const redis = getRedis();
  const lockKey = `lock:seq:${workspace}`;
  const token = crypto.randomUUID();
  const deadline = Date.now() + 1000;
  let acquired = false;

  while (Date.now() < deadline) {
    const ok = await redis.set(lockKey, token, 'PX', 1000, 'NX');
    if (ok === 'OK') {
      acquired = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 5));
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      await redis
        .eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
          1,
          lockKey,
          token,
        )
        .catch(() => {});
    }
  }
}

export async function emitFrame(
  db: Db,
  workspace: string,
  key: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const frames = db.collection<FrameDoc>('frames');
  const existing = await frames.findOne({ workspace, key }, { projection: { _id: 1 } });
  if (existing) return;

  await withSeqLock(workspace, async () => {
    const recheck = await frames.findOne({ workspace, key }, { projection: { _id: 1 } });
    if (recheck) return;

    const counter = await db.collection<{ _id: string; seq: number }>('counters').findOneAndUpdate(
      { _id: workspace },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: 'after' },
    );
    const seq = counter?.seq ?? 1;
    const fullPayload = { seq, ...payload };

    try {
      await frames.insertOne({ workspace, seq, key, payload: fullPayload });
    } catch (err: unknown) {
      if ((err as { code?: number })?.code === 11000) return;
      throw err;
    }

    await getRedis().publish(`frames:${workspace}`, JSON.stringify(fullPayload));
  });
}
