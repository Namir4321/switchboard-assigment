import { MongoClient, type Db } from 'mongodb';
import { config } from './config.js';

let client: MongoClient | undefined;

// Connects on first use. Call from anywhere: const db = await getDb();
export async function getDb(): Promise<Db> {
  if (!client) {
    client = new MongoClient(config.mongoUrl);
    await client.connect();
  }
  return client.db();
}

export async function ensureIndexes(db: Db): Promise<void> {
  await Promise.all([
    db.collection('inbound').createIndex({ workspace: 1, message_id: 1 }, { unique: true }),
    db.collection('inbound').createIndex({ workspace: 1, contact: 1, occurred_at: 1, message_id: 1 }),
    db.collection('conversations').createIndex({ workspace: 1, contact: 1 }, { unique: true }),
    db.collection('conversations').createIndex({ workspace: 1, lastActivityAt: -1 }),
    db.collection('outbound').createIndex({ workspace: 1, client_ref: 1 }, { unique: true }),
    db.collection('outbound').createIndex({ sendState: 1, nextAttemptAt: 1, lockedUntil: 1 }),
    db.collection('frames').createIndex({ workspace: 1, seq: 1 }, { unique: true }),
    db.collection('frames').createIndex({ workspace: 1, key: 1 }, { unique: true }),
  ]);
}
