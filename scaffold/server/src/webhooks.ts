import crypto from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import { config } from './config.js';
import { getDb } from './db.js';
import { emitFrame } from './frames.js';

export const STATUS_RANK: Record<string, number> = {
  queued: 1,
  sent: 2,
  delivered: 3,
  failed: 3,
};

export function canAdvanceStatus(currentStatus: string, nextStatus: string): boolean {
  const curr = STATUS_RANK[currentStatus] ?? 0;
  const next = STATUS_RANK[nextStatus] ?? 0;
  return next > curr;
}

export function parseSignature(header: string | undefined): { t: number; v1: string } | null {
  if (!header) return null;
  let tStr: string | undefined;
  let v1: string | undefined;
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 't') tStr = v;
    else if (k === 'v1') v1 = v;
  }
  if (!tStr || !v1 || !/^\d+$/.test(tStr) || !/^[0-9a-fA-F]{64}$/.test(v1)) {
    return null;
  }
  return { t: Number(tStr), v1: v1.toLowerCase() };
}

export function verifyHmac(
  rawBody: Buffer,
  t: number,
  v1Hex: string,
  secret = config.pigeon.webhookSecret,
): boolean {
  const signedPayload = Buffer.concat([Buffer.from(`${t}.`, 'utf8'), rawBody]);
  const expected = crypto.createHmac('sha256', secret).update(signedPayload).digest();
  const actual = Buffer.from(v1Hex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function createWebhookRouter(): Router {
  const router = express.Router();

  router.post(
    '/webhooks/pigeon',
    express.raw({ type: '*/*', limit: '2mb' }),
    async (req: Request, res: Response) => {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const parsedSig = parseSignature(req.header('x-pigeon-signature'));
      if (!parsedSig || !verifyHmac(rawBody, parsedSig.t, parsedSig.v1)) {
        return res.status(401).json({ error: 'invalid signature' });
      }

      const nowSec = Math.floor(Date.now() / 1000);
      if (Math.abs(nowSec - parsedSig.t) > 300) {
        return res.status(401).json({ error: 'stale timestamp' });
      }

      let event: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawBody.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return res.status(400).json({ error: 'invalid body' });
        }
        event = parsed as Record<string, unknown>;
      } catch {
        return res.status(400).json({ error: 'invalid json' });
      }

      const workspace = typeof event.workspace === 'string' ? event.workspace : '';
      if (!Object.hasOwn(config.pigeon.apiKeys, workspace)) {
        return res.status(200).json({ ok: true, ignored: true });
      }

      const type = typeof event.type === 'string' ? event.type : '';
      const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>;

      try {
        const db = await getDb();

        if (type === 'message.inbound') {
          const messageId = typeof data.message_id === 'string' ? data.message_id : '';
          const from = typeof data.from === 'string' ? data.from : '';
          const text = typeof data.text === 'string' ? data.text : '';
          const occurredAt = new Date(typeof event.occurred_at === 'string' ? event.occurred_at : Date.now());
          if (!messageId || !from || Number.isNaN(occurredAt.getTime())) {
            return res.status(400).json({ error: 'invalid inbound payload' });
          }

          await db.collection('inbound').updateOne(
            { workspace, message_id: messageId },
            { $setOnInsert: { workspace, contact: from, message_id: messageId, text, occurred_at: occurredAt } },
            { upsert: true },
          );

          await db.collection('conversations').updateOne(
            { workspace, contact: from },
            {
              $max: { lastActivityAt: occurredAt },
              $setOnInsert: { workspace, contact: from, assignee: null, status: 'open' },
            },
            { upsert: true },
          );

          await emitFrame(db, workspace, `in:${messageId}`, {
            type: 'message.inbound',
            contact: from,
            message_id: messageId,
            text,
            occurred_at: occurredAt.toISOString(),
          });

          return res.status(200).json({ ok: true });
        }

        if (type === 'message.status') {
          const clientRef = typeof data.client_ref === 'string' ? data.client_ref : '';
          const status = typeof data.status === 'string' ? data.status : '';
          const newRank = STATUS_RANK[status];
          if (!clientRef || !newRank) {
            return res.status(200).json({ ok: true, ignored: true });
          }

          const outbound = db.collection('outbound');
          const existing = await outbound.findOne({ workspace, client_ref: clientRef });
          if (!existing) {
            return res.status(200).json({ ok: true, ignored: true });
          }

          if (canAdvanceStatus(String(existing.status), status)) {
            const allowedPrev = status === 'sent' ? ['queued'] : ['queued', 'sent'];
            const update: Record<string, unknown> = { status };
            if (typeof data.message_id === 'string') {
              update.pigeonId = data.message_id;
            }
            const resUpdate = await outbound.updateOne(
              { workspace, client_ref: clientRef, status: { $in: allowedPrev } },
              { $set: update },
            );
            if (resUpdate.modifiedCount > 0) {
              await emitFrame(db, workspace, `st:${clientRef}:${status}`, {
                type: 'message.status',
                contact: existing.contact,
                client_ref: clientRef,
                status,
              });
            }
          }

          return res.status(200).json({ ok: true });
        }

        return res.status(200).json({ ok: true, ignored: true });
      } catch (err) {
        console.error('webhook error:', err);
        return res.status(500).json({ error: 'internal error' });
      }
    },
  );

  return router;
}
