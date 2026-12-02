import type { Db } from 'mongodb';
import { getRedis } from './redis.js';

export interface FrameDoc {
  workspace: string;
  seq: number;
  key: string;
  payload: Record<string, unknown>;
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
}
