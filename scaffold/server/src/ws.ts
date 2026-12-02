import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { getSessionFromCookieHeader } from './auth.js';
import { getDb } from './db.js';
import type { FrameDoc } from './frames.js';
import { createRedisSubscriber } from './redis.js';

interface ClientState {
  ws: WebSocket;
  workspace: string;
  lastSeq: number;
  buffering: boolean;
  buffer: Array<Record<string, unknown>>;
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

export function attachWebSocketServer(server: Server): void {
  const wss = new WebSocketServer({ noServer: true });
  const clientsByWorkspace = new Map<string, Set<ClientState>>();

  const sub = createRedisSubscriber();
  sub.on('pmessage', (_pattern, channel, message) => {
    const workspace = channel.startsWith('frames:') ? channel.slice('frames:'.length) : '';
    const clients = clientsByWorkspace.get(workspace);
    if (!clients || clients.size === 0) return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(message) as Record<string, unknown>;
    } catch {
      return;
    }
    const seq = typeof parsed.seq === 'number' ? parsed.seq : -1;

    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (client.buffering) {
        client.buffer.push(parsed);
      } else if (seq > client.lastSeq) {
        client.lastSeq = seq;
        client.ws.send(message);
      }
    }
  });
  void sub.psubscribe('frames:*');

  server.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        return rejectUpgrade(socket, 404, 'Not Found');
      }

      const workspace = url.searchParams.get('workspace') || '';
      if (!workspace) {
        return rejectUpgrade(socket, 400, 'Bad Request');
      }

      const user = await getSessionFromCookieHeader(req.headers.cookie);
      if (!user) {
        return rejectUpgrade(socket, 401, 'Unauthorized');
      }

      if (!user.workspaces.some((w) => w.id === workspace)) {
        return rejectUpgrade(socket, 403, 'Forbidden');
      }

      const afterParam = url.searchParams.get('after');
      const hasAfter = afterParam !== null && afterParam !== '';
      const afterSeq = hasAfter ? Number(afterParam) : undefined;
      if (hasAfter && Number.isNaN(afterSeq)) {
        return rejectUpgrade(socket, 400, 'Invalid after');
      }

      wss.handleUpgrade(req, socket, head, async (ws) => {
        const state: ClientState = {
          ws,
          workspace,
          lastSeq: afterSeq ?? -1,
          buffering: true,
          buffer: [],
        };

        let set = clientsByWorkspace.get(workspace);
        if (!set) {
          set = new Set();
          clientsByWorkspace.set(workspace, set);
        }
        set.add(state);

        ws.on('close', () => {
          set?.delete(state);
          if (set && set.size === 0) clientsByWorkspace.delete(workspace);
        });

        try {
          if (afterSeq !== undefined) {
            const db = await getDb();
            const missed = await db
              .collection<FrameDoc>('frames')
              .find({ workspace, seq: { $gt: afterSeq } })
              .sort({ seq: 1 })
              .toArray();

            for (const doc of missed) {
              if (ws.readyState !== WebSocket.OPEN) return;
              if (doc.seq > state.lastSeq) {
                state.lastSeq = doc.seq;
                ws.send(JSON.stringify(doc.payload));
              }
            }
          }

          state.buffer.sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
          for (const frame of state.buffer) {
            if (ws.readyState !== WebSocket.OPEN) return;
            const seq = typeof frame.seq === 'number' ? frame.seq : -1;
            if (seq > state.lastSeq) {
              state.lastSeq = seq;
              ws.send(JSON.stringify(frame));
            }
          }
          state.buffer = [];
          state.buffering = false;
        } catch (err) {
          console.error('ws replay error:', err);
          ws.close(1011, 'replay failed');
        }
      });
    } catch (err) {
      console.error('ws upgrade error:', err);
      rejectUpgrade(socket, 500, 'Internal Server Error');
    }
  });
}
