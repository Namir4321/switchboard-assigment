import crypto from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import { requireAuth, requireWorkspaceMember } from './auth.js';
import { claimConversation, setConversationStatus } from './conversations.js';
import { getDb } from './db.js';
import { queueReply } from './outbound.js';

export function createApiRouter(): Router {
  const router = express.Router();
  router.use('/api', express.json());

  router.get('/api/me', requireAuth, (req: Request, res: Response) => {
    const user = req.user!;
    res.json({
      sub: user.sub,
      name: user.name,
      email: user.email,
      workspaces: user.workspaces,
    });
  });

  router.get('/api/conversations', requireAuth, requireWorkspaceMember, async (req: Request, res: Response) => {
    try {
      const workspace = req.workspaceId!;
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
      const offset = Math.max(Number(req.query.offset) || 0, 0);

      const db = await getDb();
      const convs = await db
        .collection('conversations')
        .find({ workspace })
        .sort({ lastActivityAt: -1, contact: 1 })
        .skip(offset)
        .limit(limit)
        .toArray();

      const total = await db.collection('conversations').countDocuments({ workspace });

      res.json({
        workspace,
        total,
        conversations: convs.map((c) => ({
          workspace: c.workspace,
          contact: c.contact,
          assignee: c.assignee ?? null,
          status: c.status ?? 'open',
          lastActivityAt: c.lastActivityAt,
        })),
      });
    } catch (err) {
      console.error('list conversations error:', err);
      res.status(500).json({ error: 'failed to list conversations' });
    }
  });

  router.get(
    '/api/conversations/:contact/messages',
    requireAuth,
    requireWorkspaceMember,
    async (req: Request, res: Response) => {
      try {
        const workspace = req.workspaceId!;
        const contact = String(req.params.contact);
        const db = await getDb();

        const [conv, inbounds, outbounds] = await Promise.all([
          db.collection('conversations').findOne({ workspace, contact }),
          db
            .collection('inbound')
            .find({ workspace, contact })
            .sort({ occurred_at: 1, message_id: 1 })
            .toArray(),
          db
            .collection('outbound')
            .find({ workspace, contact })
            .sort({ createdAt: 1, client_ref: 1 })
            .toArray(),
        ]);

        const messages = [
          ...inbounds.map((m) => ({
            direction: 'inbound' as const,
            id: String(m.message_id),
            text: String(m.text),
            at: new Date(m.occurred_at as Date).toISOString(),
          })),
          ...outbounds.map((o) => ({
            direction: 'outbound' as const,
            id: String(o.client_ref),
            client_ref: String(o.client_ref),
            text: String(o.text),
            status: String(o.status),
            at: new Date(o.createdAt as Date).toISOString(),
          })),
        ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));

        res.json({
          conversation: conv
            ? {
                workspace: conv.workspace,
                contact: conv.contact,
                assignee: conv.assignee ?? null,
                status: conv.status ?? 'open',
                lastActivityAt: conv.lastActivityAt,
              }
            : null,
          messages,
        });
      } catch (err) {
        console.error('get messages error:', err);
        res.status(500).json({ error: 'failed to load messages' });
      }
    },
  );

  router.post(
    '/api/conversations/:contact/claim',
    requireAuth,
    requireWorkspaceMember,
    async (req: Request, res: Response) => {
      try {
        const workspace = req.workspaceId!;
        const contact = String(req.params.contact);
        const result = await claimConversation(workspace, contact, req.user!.sub);
        if (result === 'not_found') return res.status(404).json({ error: 'unknown workspace' });
        if (result === 'conflict') return res.status(409).json({ error: 'already claimed' });
        return res.json({ ok: true, assignee: req.user!.sub });
      } catch (err) {
        console.error('claim error:', err);
        return res.status(500).json({ error: 'claim failed' });
      }
    },
  );

  router.post(
    '/api/conversations/:contact/status',
    requireAuth,
    requireWorkspaceMember,
    async (req: Request, res: Response) => {
      try {
        const workspace = req.workspaceId!;
        const contact = String(req.params.contact);
        const status = req.body?.status;
        if (status !== 'open' && status !== 'closed') {
          return res.status(400).json({ error: 'status must be open or closed' });
        }
        const result = await setConversationStatus(workspace, contact, status);
        if (result === 'not_found') return res.status(404).json({ error: 'conversation not found' });
        return res.json({ ok: true, status });
      } catch (err) {
        console.error('status error:', err);
        return res.status(500).json({ error: 'status update failed' });
      }
    },
  );

  router.post(
    '/api/conversations/:contact/reply',
    requireAuth,
    requireWorkspaceMember,
    async (req: Request, res: Response) => {
      try {
        const workspace = req.workspaceId!;
        const contact = String(req.params.contact);
        const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
        const clientRef =
          typeof req.body?.client_ref === 'string' && req.body.client_ref
            ? req.body.client_ref
            : `web_${crypto.randomUUID()}`;

        if (!text) {
          return res.status(400).json({ error: 'text is required' });
        }

        const result = await queueReply(workspace, contact, text, clientRef);
        if (result === 'not_found') return res.status(404).json({ error: 'unknown workspace' });
        return res.status(202).json({ ok: true, client_ref: clientRef });
      } catch (err) {
        console.error('reply error:', err);
        return res.status(500).json({ error: 'reply failed' });
      }
    },
  );

  return router;
}
