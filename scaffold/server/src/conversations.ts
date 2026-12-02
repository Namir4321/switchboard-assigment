import crypto from 'node:crypto';
import { config } from './config.js';
import { getDb } from './db.js';
import { emitFrame } from './frames.js';

export async function claimConversation(
  workspace: string,
  contact: string,
  agent: string,
): Promise<'ok' | 'conflict' | 'not_found'> {
  if (!Object.hasOwn(config.pigeon.apiKeys, workspace)) {
    return 'not_found';
  }

  const db = await getDb();
  const conversations = db.collection('conversations');
  try {
    const r = await conversations.updateOne(
      { workspace, contact, $or: [{ assignee: null }, { assignee: agent }] },
      {
        $set: { assignee: agent },
        $setOnInsert: { workspace, contact, status: 'open', lastActivityAt: new Date() },
      },
      { upsert: true },
    );

    if (r.upsertedCount > 0 || r.modifiedCount > 0) {
      await emitFrame(db, workspace, `claim:${contact}:${crypto.randomUUID()}`, {
        type: 'conversation.assigned',
        contact,
        assignee: agent,
      });
    }
    return 'ok';
  } catch (err: unknown) {
    if ((err as { code?: number })?.code === 11000) {
      return 'conflict';
    }
    throw err;
  }
}

export async function setConversationStatus(
  workspace: string,
  contact: string,
  status: 'open' | 'closed',
): Promise<'ok' | 'not_found'> {
  if (!Object.hasOwn(config.pigeon.apiKeys, workspace)) {
    return 'not_found';
  }
  const db = await getDb();
  const r = await db.collection('conversations').updateOne(
    { workspace, contact },
    { $set: { status } },
  );
  if (r.matchedCount === 0) return 'not_found';
  await emitFrame(db, workspace, `convstatus:${contact}:${status}:${crypto.randomUUID()}`, {
    type: 'conversation.status',
    contact,
    status,
  });
  return 'ok';
}
