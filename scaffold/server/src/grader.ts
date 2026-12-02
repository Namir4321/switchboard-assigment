import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { config } from './config.js';
import { claimConversation } from './conversations.js';
import { getDb } from './db.js';
import { queueReply } from './outbound.js';
import { getRedis } from './redis.js';

function requireGraderToken(req: Request, res: Response, next: NextFunction): void {
  if (req.header('x-grader-token') !== config.graderToken) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
}

export function createGraderRouter(): Router {
  const router = express.Router();
  router.use('/__grader', requireGraderToken, express.json());

  router.post('/__grader/reset', async (_req: Request, res: Response) => {
    try {
      const db = await getDb();
      await Promise.all([
        db.collection('inbound').deleteMany({}),
        db.collection('conversations').deleteMany({}),
        db.collection('outbound').deleteMany({}),
        db.collection('frames').deleteMany({}),
        db.collection('counters').deleteMany({}),
      ]);

      const redis = getRedis();
      const patterns = ['bucket:*', 'cooloff:*', 'outage:*', 'lock:seq:*'];
      for (const pattern of patterns) {
        const keys = await redis.keys(pattern);
        if (keys.length > 0) await redis.del(...keys);
      }

      res.json({ ok: true });
    } catch (err) {
      console.error('reset error:', err);
      res.status(500).json({ error: 'reset failed' });
    }
  });

  router.get('/__grader/snapshot', async (_req: Request, res: Response) => {
    try {
      const db = await getDb();
      const workspaces: Record<
        string,
        {
          contacts: Record<string, { inbound: string[]; assignee: string | null }>;
          outbound: Record<string, string>;
        }
      > = {};

      for (const ws of Object.keys(config.pigeon.apiKeys)) {
        workspaces[ws] = { contacts: {}, outbound: {} };
      }

      const [convs, inbounds, outbounds] = await Promise.all([
        db.collection('conversations').find({}).toArray(),
        db.collection('inbound').find({}).sort({ occurred_at: 1, message_id: 1 }).toArray(),
        db.collection('outbound').find({}).toArray(),
      ]);

      for (const c of convs) {
        const ws = String(c.workspace);
        const contact = String(c.contact);
        if (!workspaces[ws]) workspaces[ws] = { contacts: {}, outbound: {} };
        workspaces[ws].contacts[contact] = {
          inbound: [],
          assignee: typeof c.assignee === 'string' ? c.assignee : null,
        };
      }

      for (const m of inbounds) {
        const ws = String(m.workspace);
        const contact = String(m.contact);
        if (!workspaces[ws]) workspaces[ws] = { contacts: {}, outbound: {} };
        if (!workspaces[ws].contacts[contact]) {
          workspaces[ws].contacts[contact] = { inbound: [], assignee: null };
        }
        workspaces[ws].contacts[contact].inbound.push(String(m.message_id));
      }

      for (const o of outbounds) {
        const ws = String(o.workspace);
        if (!workspaces[ws]) workspaces[ws] = { contacts: {}, outbound: {} };
        workspaces[ws].outbound[String(o.client_ref)] = String(o.status);
      }

      res.json({ workspaces });
    } catch (err) {
      console.error('snapshot error:', err);
      res.status(500).json({ error: 'snapshot failed' });
    }
  });

  router.post('/__grader/reply', async (req: Request, res: Response) => {
    try {
      const { workspace, contact, text, client_ref } = (req.body ?? {}) as Record<string, unknown>;
      if (
        typeof workspace !== 'string' ||
        typeof contact !== 'string' ||
        typeof text !== 'string' ||
        typeof client_ref !== 'string' ||
        !workspace ||
        !contact ||
        !text ||
        !client_ref
      ) {
        return res.status(400).json({ error: 'workspace, contact, text, and client_ref are required' });
      }

      const result = await queueReply(workspace, contact, text, client_ref);
      if (result === 'not_found') {
        return res.status(404).json({ error: 'unknown workspace' });
      }
      return res.status(202).json({ ok: true });
    } catch (err) {
      console.error('grader reply error:', err);
      return res.status(500).json({ error: 'reply failed' });
    }
  });

  router.post('/__grader/claim', async (req: Request, res: Response) => {
    try {
      const { workspace, contact, agent } = (req.body ?? {}) as Record<string, unknown>;
      if (
        typeof workspace !== 'string' ||
        typeof contact !== 'string' ||
        typeof agent !== 'string' ||
        !workspace ||
        !contact ||
        !agent
      ) {
        return res.status(400).json({ error: 'workspace, contact, and agent are required' });
      }

      const result = await claimConversation(workspace, contact, agent);
      if (result === 'not_found') return res.status(404).json({ error: 'unknown workspace' });
      if (result === 'conflict') return res.status(409).json({ error: 'already claimed' });
      return res.status(200).json({ ok: true });
    } catch (err) {
      console.error('grader claim error:', err);
      return res.status(500).json({ error: 'claim failed' });
    }
  });

  return router;
}
