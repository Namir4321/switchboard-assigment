import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

interface WorkspaceClaim {
  id: string;
  role: string;
}

interface User {
  sub: string;
  name?: string;
  email?: string;
  workspaces: WorkspaceClaim[];
}

interface Conversation {
  workspace: string;
  contact: string;
  assignee: string | null;
  status: 'open' | 'closed';
  lastActivityAt: string;
}

interface Message {
  direction: 'inbound' | 'outbound';
  id: string;
  client_ref?: string;
  text: string;
  status?: string;
  at: string;
}

interface WsFrame {
  seq: number;
  type: string;
  contact?: string;
  message_id?: string;
  text?: string;
  occurred_at?: string;
  created_at?: string;
  client_ref?: string;
  status?: string;
  assignee?: string | null;
}

const PAGE_SIZE = 25;

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [workspace, setWorkspace] = useState<string>('');
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [filter, setFilter] = useState<'all' | 'open' | 'closed'>('all');
  const [selectedContact, setSelectedContact] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  const lastSeqRef = useRef<number | null>(null);
  const selectedContactRef = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    selectedContactRef.current = selectedContact;
  }, [selectedContact]);

  useEffect(() => {
    fetch('/api/me')
      .then((res) => (res.ok ? (res.json() as Promise<User>) : null))
      .catch(() => null)
      .then((u) => {
        setUser(u);
        if (u && u.workspaces.length > 0) {
          setWorkspace((prev) => prev || u.workspaces[0].id);
        }
      });
  }, []);

  const loadConversations = useCallback(async (ws: string, pageOffset: number) => {
    if (!ws) return;
    const res = await fetch(`/api/conversations?workspace=${encodeURIComponent(ws)}&limit=${PAGE_SIZE}&offset=${pageOffset}`);
    if (!res.ok) return;
    const data = (await res.json()) as { conversations: Conversation[]; total: number };
    setConversations(data.conversations);
    setTotal(data.total);
  }, []);

  const loadMessages = useCallback(async (ws: string, contact: string) => {
    const res = await fetch(
      `/api/conversations/${encodeURIComponent(contact)}/messages?workspace=${encodeURIComponent(ws)}`,
    );
    if (!res.ok) return;
    const data = (await res.json()) as { conversation: Conversation | null; messages: Message[] };
    setMessages(data.messages);
    if (data.conversation) {
      setConversations((prev) =>
        prev.map((c) => (c.contact === contact ? data.conversation! : c)),
      );
    }
  }, []);

  useEffect(() => {
    if (!workspace) return;
    setSelectedContact(null);
    setMessages([]);
    setOffset(0);
    setError(null);
    lastSeqRef.current = null;
    void loadConversations(workspace, 0);
  }, [workspace, loadConversations]);

  useEffect(() => {
    if (!workspace) return;
    void loadConversations(workspace, offset);
  }, [workspace, offset, loadConversations]);

  useEffect(() => {
    if (!workspace || !selectedContact) return;
    setError(null);
    void loadMessages(workspace, selectedContact);
  }, [workspace, selectedContact, loadMessages]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, selectedContact]);

  useEffect(() => {
    if (!workspace) return;
    let closed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | undefined;

    const connect = () => {
      if (closed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const afterQuery = lastSeqRef.current !== null ? `&after=${lastSeqRef.current}` : '';
      ws = new WebSocket(`${proto}//${window.location.host}/ws?workspace=${encodeURIComponent(workspace)}${afterQuery}`);

      ws.onopen = () => {
        setWsConnected(true);
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, 1500);
        }
      };

      ws.onmessage = (ev) => {
        let frame: WsFrame;
        try {
          frame = JSON.parse(String(ev.data)) as WsFrame;
        } catch {
          return;
        }
        if (typeof frame.seq !== 'number') return;

        if (lastSeqRef.current !== null && frame.seq > lastSeqRef.current + 1) {
          ws?.close();
          return;
        }
        if (lastSeqRef.current !== null && frame.seq <= lastSeqRef.current) {
          return;
        }
        lastSeqRef.current = frame.seq;

        if (frame.type === 'message.inbound' && frame.contact && frame.message_id) {
          const at = frame.occurred_at || new Date().toISOString();
          setConversations((prev) => {
            const exists = prev.find((c) => c.contact === frame.contact);
            const updated: Conversation = exists
              ? { ...exists, lastActivityAt: at > exists.lastActivityAt ? at : exists.lastActivityAt }
              : {
                  workspace,
                  contact: frame.contact!,
                  assignee: null,
                  status: 'open',
                  lastActivityAt: at,
                };
            return [updated, ...prev.filter((c) => c.contact !== frame.contact)].sort((a, b) =>
              b.lastActivityAt.localeCompare(a.lastActivityAt),
            );
          });

          if (selectedContactRef.current === frame.contact) {
            setMessages((prev) => {
              if (prev.some((m) => m.id === frame.message_id)) return prev;
              const next: Message = {
                direction: 'inbound',
                id: frame.message_id!,
                text: frame.text || '',
                at,
              };
              return [...prev, next].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
            });
          }
        } else if (frame.type === 'message.status' && frame.client_ref && frame.status) {
          if (selectedContactRef.current === frame.contact) {
            setMessages((prev) => {
              const idx = prev.findIndex((m) => m.direction === 'outbound' && m.client_ref === frame.client_ref);
              if (idx >= 0) {
                const copy = [...prev];
                copy[idx] = { ...copy[idx], status: frame.status };
                return copy;
              }
              if (frame.text) {
                const next: Message = {
                  direction: 'outbound',
                  id: frame.client_ref!,
                  client_ref: frame.client_ref,
                  text: frame.text,
                  status: frame.status,
                  at: frame.created_at || new Date().toISOString(),
                };
                return [...prev, next].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
              }
              return prev;
            });
          }
        } else if (frame.type === 'conversation.assigned' && frame.contact) {
          setConversations((prev) => {
            const exists = prev.find((c) => c.contact === frame.contact);
            if (!exists) {
              return [
                {
                  workspace,
                  contact: frame.contact!,
                  assignee: frame.assignee ?? null,
                  status: 'open',
                  lastActivityAt: new Date().toISOString(),
                },
                ...prev,
              ];
            }
            return prev.map((c) =>
              c.contact === frame.contact ? { ...c, assignee: frame.assignee ?? null } : c,
            );
          });
        } else if (frame.type === 'conversation.status' && frame.contact && frame.status) {
          const nextStatus = frame.status === 'closed' ? 'closed' : 'open';
          setConversations((prev) =>
            prev.map((c) => (c.contact === frame.contact ? { ...c, status: nextStatus } : c)),
          );
        }
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [workspace]);

  const filteredConversations = useMemo(() => {
    if (filter === 'all') return conversations;
    return conversations.filter((c) => c.status === filter);
  }, [conversations, filter]);

  const activeConv = useMemo(
    () => conversations.find((c) => c.contact === selectedContact) ?? null,
    [conversations, selectedContact],
  );

  async function handleClaim() {
    if (!workspace || !selectedContact) return;
    setError(null);
    const res = await fetch(
      `/api/conversations/${encodeURIComponent(selectedContact)}/claim?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST' },
    );
    if (res.status === 409) {
      setError('This conversation was just claimed by another agent.');
      void loadConversations(workspace, offset);
      return;
    }
    if (!res.ok) {
      setError('Failed to claim conversation.');
      return;
    }
    setConversations((prev) =>
      prev.map((c) => (c.contact === selectedContact ? { ...c, assignee: user?.sub ?? null } : c)),
    );
  }

  async function handleToggleStatus() {
    if (!workspace || !activeConv) return;
    setError(null);
    const nextStatus = activeConv.status === 'closed' ? 'open' : 'closed';
    const res = await fetch(
      `/api/conversations/${encodeURIComponent(activeConv.contact)}/status?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      },
    );
    if (!res.ok) {
      setError('Failed to update conversation status.');
      return;
    }
    setConversations((prev) =>
      prev.map((c) => (c.contact === activeConv.contact ? { ...c, status: nextStatus } : c)),
    );
  }

  async function handleSendReply(e?: React.FormEvent) {
    e?.preventDefault();
    if (!workspace || !selectedContact || !replyText.trim() || sending) return;
    const text = replyText.trim();
    const clientRef = `web_${crypto.randomUUID()}`;
    setSending(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/conversations/${encodeURIComponent(selectedContact)}/reply?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, client_ref: clientRef }),
        },
      );
      if (!res.ok) {
        setError('Failed to send reply.');
        return;
      }
      setReplyText('');
      setMessages((prev) => {
        if (prev.some((m) => m.client_ref === clientRef)) return prev;
        return [
          ...prev,
          {
            direction: 'outbound',
            id: clientRef,
            client_ref: clientRef,
            text,
            status: 'queued',
            at: new Date().toISOString(),
          },
        ];
      });
    } finally {
      setSending(false);
    }
  }

  async function handleLogout() {
    await fetch('/auth/logout', { method: 'POST' });
    setUser(null);
  }

  if (user === undefined) {
    return <div className="login-shell">Loading…</div>;
  }

  if (!user) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <h1>Switchboard</h1>
          <p>Shared team inbox. Sign in with your workspace account to view and reply to customer conversations.</p>
          <a className="btn btn-primary" href="/auth/login">
            Sign in with Mock IdP
          </a>
        </div>
      </div>
    );
  }

  const currentRole = user.workspaces.find((w) => w.id === workspace)?.role ?? '';

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand">Switchboard</span>
          <select
            className="ws-select"
            value={workspace}
            onChange={(e) => setWorkspace(e.target.value)}
          >
            {user.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.id} ({w.role})
              </option>
            ))}
          </select>
          <span className={`pill ${wsConnected ? 'pill-live' : 'pill-warn'}`}>
            {wsConnected ? 'Live' : 'Reconnecting'}
          </span>
        </div>
        <div className="topbar-right">
          <span className="user-meta">
            {user.name || user.sub} · {currentRole}
          </span>
          <button className="btn" onClick={handleLogout}>
            Sign out
          </button>
        </div>
      </header>

      <div className="workspace-grid">
        <aside className="sidebar">
          <div className="sidebar-tabs">
            {(['all', 'open', 'closed'] as const).map((tab) => (
              <button
                key={tab}
                className={`tab-btn ${filter === tab ? 'active' : ''}`}
                onClick={() => setFilter(tab)}
              >
                {tab[0].toUpperCase() + tab.slice(1)}
              </button>
            ))}
          </div>

          <div className="conv-list">
            {filteredConversations.length === 0 ? (
              <div className="empty-state">No conversations yet</div>
            ) : (
              filteredConversations.map((c) => (
                <button
                  key={c.contact}
                  className={`conv-item ${selectedContact === c.contact ? 'selected' : ''}`}
                  onClick={() => setSelectedContact(c.contact)}
                >
                  <div className="conv-row">
                    <span className="conv-contact">{c.contact}</span>
                    <span className={`pill ${c.status === 'closed' ? 'pill-closed' : 'pill-open'}`}>
                      {c.status}
                    </span>
                  </div>
                  <div className="conv-row conv-sub">
                    <span>{c.assignee ? (c.assignee === user.sub ? 'Claimed by you' : c.assignee) : 'Unassigned'}</span>
                    <span>{formatTime(c.lastActivityAt)}</span>
                  </div>
                </button>
              ))
            )}
          </div>

          <div className="pagination">
            <button
              className="btn"
              disabled={offset === 0}
              onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
            >
              Prev
            </button>
            <span>
              {total === 0 ? '0' : `${offset + 1}-${Math.min(offset + PAGE_SIZE, total)}`} of {total}
            </span>
            <button
              className="btn"
              disabled={offset + PAGE_SIZE >= total}
              onClick={() => setOffset((o) => o + PAGE_SIZE)}
            >
              Next
            </button>
          </div>
        </aside>

        <main className="thread-pane">
          {!selectedContact ? (
            <div className="empty-state">Select a conversation to view messages</div>
          ) : (
            <>
              <div className="thread-header">
                <div>
                  <strong>{selectedContact}</strong>{' '}
                  <span className={`pill ${activeConv?.status === 'closed' ? 'pill-closed' : 'pill-open'}`}>
                    {activeConv?.status ?? 'open'}
                  </span>
                  <div className="conv-sub">
                    Assignee:{' '}
                    {activeConv?.assignee
                      ? activeConv.assignee === user.sub
                        ? `You (${user.sub})`
                        : activeConv.assignee
                      : 'Unassigned'}
                  </div>
                </div>
                <div className="thread-actions">
                  <button
                    className="btn"
                    onClick={handleClaim}
                    disabled={activeConv?.assignee === user.sub}
                  >
                    {activeConv?.assignee === user.sub ? 'Claimed' : 'Claim'}
                  </button>
                  <button className="btn" onClick={handleToggleStatus}>
                    {activeConv?.status === 'closed' ? 'Reopen' : 'Close'}
                  </button>
                </div>
              </div>

              {error && <div className="error-banner">{error}</div>}

              <div className="messages-scroll">
                {messages.map((m) => (
                  <div key={`${m.direction}:${m.id}`} className={`msg-wrap ${m.direction}`}>
                    <div className="msg-bubble">{m.text}</div>
                    <div className="msg-meta">
                      <span>{formatTime(m.at)}</span>
                      {m.direction === 'outbound' && m.status && (
                        <span className={`status-${m.status}`}>{m.status}</span>
                      )}
                    </div>
                  </div>
                ))}
                <div ref={messagesEndRef} />
              </div>

              <form className="composer" onSubmit={handleSendReply}>
                <textarea
                  placeholder="Write a reply…"
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendReply();
                    }
                  }}
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={sending || !replyText.trim()}
                >
                  {sending ? 'Sending…' : 'Send'}
                </button>
              </form>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
