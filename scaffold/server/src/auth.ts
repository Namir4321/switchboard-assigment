import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from './config.js';
import { getRedis } from './redis.js';

export interface WorkspaceClaim {
  id: string;
  role: string;
}

export interface SessionUser {
  sub: string;
  name?: string;
  email?: string;
  workspaces: WorkspaceClaim[];
}

declare global {
  namespace Express {
    interface Request {
      user?: SessionUser;
      workspaceId?: string;
    }
  }
}

interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

let cachedDiscovery: OidcDiscovery | undefined;
let cachedJwks: ReturnType<typeof createRemoteJWKSet> | undefined;

async function getOidc(): Promise<{ discovery: OidcDiscovery; jwks: ReturnType<typeof createRemoteJWKSet> }> {
  if (!cachedDiscovery || !cachedJwks) {
    const res = await fetch(`${config.oidc.issuer}/.well-known/openid-configuration`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
    cachedDiscovery = (await res.json()) as OidcDiscovery;
    cachedJwks = createRemoteJWKSet(new URL(cachedDiscovery.jwks_uri));
  }
  return { discovery: cachedDiscovery, jwks: cachedJwks };
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export async function getSessionFromCookieHeader(cookieHeader: string | undefined): Promise<SessionUser | null> {
  const sid = parseCookies(cookieHeader).sb_session;
  if (!sid) return null;
  const raw = await getRedis().get(`sess:${sid}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SessionUser;
  } catch {
    return null;
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const user = await getSessionFromCookieHeader(req.headers.cookie);
    if (!user) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    req.user = user;
    next();
  } catch (err) {
    console.error('auth error:', err);
    res.status(500).json({ error: 'auth error' });
  }
}

export function requireWorkspaceMember(req: Request, res: Response, next: NextFunction): void {
  const workspace =
    (typeof req.query.workspace === 'string' && req.query.workspace) ||
    (typeof req.params.workspace === 'string' && req.params.workspace) ||
    (req.body && typeof req.body.workspace === 'string' && req.body.workspace) ||
    '';

  if (!workspace) {
    res.status(400).json({ error: 'workspace is required' });
    return;
  }

  const user = req.user;
  if (!user) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  const member = user.workspaces.find((w) => w.id === workspace);
  if (!member) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }

  req.workspaceId = workspace;
  next();
}

export function createAuthRouter(): Router {
  const router = express.Router();

  router.get('/auth/login', async (_req: Request, res: Response) => {
    try {
      const { discovery } = await getOidc();
      const state = crypto.randomBytes(16).toString('base64url');
      const nonce = crypto.randomBytes(16).toString('base64url');
      const codeVerifier = crypto.randomBytes(32).toString('base64url');
      const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

      await getRedis().set(`pkce:${state}`, JSON.stringify({ codeVerifier, nonce }), 'EX', 300);

      const authUrl = new URL(discovery.authorization_endpoint);
      authUrl.searchParams.set('client_id', config.oidc.clientId);
      authUrl.searchParams.set('redirect_uri', config.oidc.redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('nonce', nonce);
      authUrl.searchParams.set('scope', 'openid profile email');

      res.redirect(302, authUrl.toString());
    } catch (err) {
      console.error('login error:', err);
      res.status(500).json({ error: 'login failed' });
    }
  });

  router.get('/auth/callback', async (req: Request, res: Response) => {
    try {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!code || !state) {
        return res.status(400).json({ error: 'missing code or state' });
      }

      const rawPkce = await getRedis().getdel(`pkce:${state}`);
      if (!rawPkce) {
        return res.status(400).json({ error: 'invalid or expired state' });
      }
      const { codeVerifier, nonce } = JSON.parse(rawPkce) as { codeVerifier: string; nonce: string };

      const { discovery, jwks } = await getOidc();
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.oidc.redirectUri,
        code_verifier: codeVerifier,
        client_id: config.oidc.clientId,
      });
      if (config.oidc.clientSecret) {
        form.set('client_secret', config.oidc.clientSecret);
      }

      const tokenRes = await fetch(discovery.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: AbortSignal.timeout(5000),
      });

      if (!tokenRes.ok) {
        const text = await tokenRes.text().catch(() => '');
        return res.status(401).json({ error: 'token exchange failed', detail: text });
      }

      const tokenBody = (await tokenRes.json()) as { id_token?: string };
      if (!tokenBody.id_token) {
        return res.status(401).json({ error: 'missing id_token' });
      }

      const { payload } = await jwtVerify(tokenBody.id_token, jwks, {
        issuer: discovery.issuer,
        audience: config.oidc.clientId,
      });

      if (payload.nonce !== nonce || typeof payload.sub !== 'string') {
        return res.status(401).json({ error: 'invalid id_token' });
      }

      const workspaces = Array.isArray(payload.workspaces)
        ? (payload.workspaces as WorkspaceClaim[]).filter(
            (w) => w && typeof w.id === 'string' && typeof w.role === 'string',
          )
        : [];

      const sessionUser: SessionUser = {
        sub: payload.sub,
        name: typeof payload.name === 'string' ? payload.name : undefined,
        email: typeof payload.email === 'string' ? payload.email : undefined,
        workspaces,
      };

      const sid = crypto.randomBytes(24).toString('base64url');
      await getRedis().set(`sess:${sid}`, JSON.stringify(sessionUser), 'EX', 86400);

      res.cookie('sb_session', sid, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 86400 * 1000,
      });

      res.redirect(302, config.webOrigin);
    } catch (err) {
      console.error('callback error:', err);
      res.status(500).json({ error: 'callback failed' });
    }
  });

  router.post('/auth/logout', async (req: Request, res: Response) => {
    const sid = parseCookies(req.headers.cookie).sb_session;
    if (sid) {
      await getRedis().del(`sess:${sid}`);
    }
    res.clearCookie('sb_session', { path: '/' });
    res.json({ ok: true });
  });

  return router;
}
