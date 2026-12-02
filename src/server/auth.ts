/**
 * Authentication — one login for the dashboard, one API key for machines.
 *
 * Off unless `AUTH_PASSWORD` is set, so a LAN install behaves exactly as before. When on,
 * every surface on both HTTP servers requires a credential:
 *
 * - **Browsers** sign in at `/login` and get a session cookie: `HttpOnly`,
 *   `SameSite=Lax` (so a cross-site page can neither read it nor ride it on a POST or a
 *   WebSocket handshake), and `Secure` whenever the request arrived over https — directly
 *   or via a proxy saying `X-Forwarded-Proto: https`. The cookie is stateless and signed
 *   (HMAC-SHA256); the signing key is derived from a random per-install secret *and* the
 *   current credentials, so changing `AUTH_PASSWORD` or `AUTH_USERNAME` signs everyone out.
 * - **Machines** (slicers through the OctoPrint/Moonraker layers, `/mcp` clients, scripts)
 *   send a key as `X-Api-Key: <key>` or `Authorization: Bearer <key>`: either
 *   `AUTH_API_KEY` (full access) or one created in Settings → API keys (api-keys.ts),
 *   which may be limited to the slicer surfaces.
 *
 * Failed logins are rate-limited per client and globally, so a tunnel that makes every
 * client look like 127.0.0.1 still has a ceiling. HTTPS itself is not this module's job:
 * terminate it in front (Cloudflare Tunnel, Caddy, nginx). Over plain http the password
 * crosses the network in clear text.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import type { TLSSocket } from 'tls';
import { createHmac, randomBytes, timingSafeEqual, createHash } from 'crypto';
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'fs';
import { dirname } from 'path';
import { getLogger } from './logger.js';
import { type ApiKeyStore, type Surface, scopeAllows } from './api-keys.js';

const log = getLogger('Auth');

export interface AuthSettings {
  enabled: boolean;
  username: string;
  password: string;
  apiKey: string;
  sessionDays: number;
  /** Take the client address from CF-Connecting-IP / X-Forwarded-For (behind a proxy). */
  trustProxy: boolean;
}

export const SESSION_COOKIE = 'cc2_session';

/** Reachable without signing in: the login page and the static files a PWA install needs. */
const PUBLIC_PATHS = new Set(['/login', '/logout', '/manifest.json', '/sw.js', '/api/auth/status']);
const PUBLIC_PREFIXES = ['/assets/', '/icons/'];

/** Machine surfaces answer 401 JSON; everything else (page loads) redirects to /login. */
const API_PREFIXES = [
  '/api/',
  '/mcp',
  '/octoprint',
  '/moonraker',
  '/server/',
  '/printer/',
  '/machine/',
  '/access/',
  '/spoolman',
];

// ── Rate limiting ──────────────────────────────────────────────────────

const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_CLIENT = 5;
const MAX_GLOBAL = 30;

interface Bucket {
  count: number;
  resetAt: number;
}

export class LoginLimiter {
  private perClient = new Map<string, Bucket>();
  private global: Bucket = { count: 0, resetAt: 0 };

  constructor(private now: () => number = Date.now) {}

  private bucket(b: Bucket | undefined): Bucket {
    const t = this.now();
    if (!b || b.resetAt <= t) return { count: 0, resetAt: t + WINDOW_MS };
    return b;
  }

  /** Seconds until this client may try again, or 0 if it may try now. */
  blockedFor(client: string): number {
    const t = this.now();
    const c = this.bucket(this.perClient.get(client));
    const g = this.bucket(this.global);
    if (c.count >= MAX_PER_CLIENT) return Math.ceil((c.resetAt - t) / 1000);
    if (g.count >= MAX_GLOBAL) return Math.ceil((g.resetAt - t) / 1000);
    return 0;
  }

  fail(client: string): void {
    const c = this.bucket(this.perClient.get(client));
    c.count++;
    this.perClient.set(client, c);
    this.global = this.bucket(this.global);
    this.global.count++;
    if (this.perClient.size > 10_000) this.perClient.clear(); // bound memory
  }

  succeed(client: string): void {
    this.perClient.delete(client);
  }
}

// ── Pure helpers (exported for tests) ──────────────────────────────────

/** Constant-time string compare (via fixed-length digests, so lengths do not leak). */
export function safeEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}

export function signSession(key: Buffer, username: string, expiresAt: number): string {
  const sig = createHmac('sha256', key).update(`v1|${username}|${expiresAt}`).digest('base64url');
  return `${expiresAt}.${sig}`;
}

export function verifySession(
  key: Buffer,
  username: string,
  token: string | undefined,
  now: number,
): boolean {
  if (!token) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const exp = Number(token.slice(0, dot));
  if (!Number.isFinite(exp) || exp <= now) return false;
  return safeEqual(token, signSession(key, username, exp));
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/** Only same-origin relative paths: `/x` yes, `//evil`, `/\evil`, `http://…` no. */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  if (next.startsWith('/login') || next.startsWith('/logout')) return '/';
  return next;
}

export function isPublicPath(path: string): boolean {
  return PUBLIC_PATHS.has(path) || PUBLIC_PREFIXES.some((p) => path.startsWith(p));
}

function isApiPath(path: string): boolean {
  return API_PREFIXES.some((p) => path === p || path.startsWith(p));
}

// ── State ──────────────────────────────────────────────────────────────

let settings: AuthSettings = {
  enabled: false,
  username: '',
  password: '',
  apiKey: '',
  sessionDays: 30,
  trustProxy: false,
};
let signingKey: Buffer = Buffer.alloc(32);
const limiter = new LoginLimiter();

/** Load or create the per-install secret; derive the signing key from it + credentials. */
export function initAuth(next: AuthSettings, secretPath: string): void {
  settings = next;
  if (!settings.enabled) return;
  let secret: Buffer;
  try {
    secret = Buffer.from(readFileSync(secretPath, 'utf-8').trim(), 'base64');
    if (secret.length < 32) throw new Error('short');
  } catch {
    secret = randomBytes(48);
    mkdirSync(dirname(secretPath), { recursive: true });
    writeFileSync(secretPath, secret.toString('base64'), { mode: 0o600 });
    try {
      chmodSync(secretPath, 0o600);
    } catch {
      /* best effort */
    }
  }
  signingKey = createHmac('sha256', secret)
    .update(`${settings.username}\0${settings.password}`)
    .digest();
}

export function authEnabled(): boolean {
  return settings.enabled;
}

function clientAddress(req: IncomingMessage): string {
  if (settings.trustProxy) {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf.trim();
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function isHttps(req: IncomingMessage): boolean {
  if ((req.socket as TLSSocket).encrypted) return true;
  const proto = req.headers['x-forwarded-proto'];
  return typeof proto === 'string' && proto.split(',')[0].trim() === 'https';
}

let keyStore: ApiKeyStore | null = null;

/** The named keys from Settings → API keys (index.ts wires it at startup). */
export function setApiKeyStore(store: ApiKeyStore | null): void {
  keyStore = store;
}

/**
 * The key a request presents: `X-Api-Key`, `Authorization: Bearer <key>`, or
 * `Authorization: Basic` with the key as the password (any user name). Basic is for
 * clients that only take an address — Spooler turns `https://user:<key>@host/spoolman`
 * into exactly that header (spoolman-api.ts).
 */
function presentedKey(req: IncomingMessage): string {
  const x = req.headers['x-api-key'];
  if (typeof x === 'string' && x.trim()) return x.trim();
  const a = req.headers.authorization;
  if (typeof a === 'string' && a.startsWith('Bearer ')) return a.slice(7).trim();
  if (typeof a === 'string' && a.startsWith('Basic ')) {
    const decoded = Buffer.from(a.slice(6).trim(), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon >= 0) return decodeURIComponent(decoded.slice(colon + 1)).trim();
  }
  return '';
}

function hasApiKey(req: IncomingMessage, surface: Surface): boolean {
  const key = presentedKey(req);
  if (!key) return false;
  if (settings.apiKey && safeEqual(key, settings.apiKey)) return true;
  const entry = keyStore?.verify(key);
  if (!entry) return false;
  const path = (req.url || '/').split('?')[0];
  return scopeAllows(entry.scope, surface, path);
}

function hasSession(req: IncomingMessage): boolean {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  return verifySession(signingKey, settings.username, token, Date.now());
}

/**
 * `/api/health` from the host itself (not via a proxy) stays open, so a local health check
 * or the installer's verification keeps working without a key.
 */
function isLocalHealthCheck(req: IncomingMessage, path: string): boolean {
  if (path !== '/api/health') return false;
  const addr = req.socket.remoteAddress || '';
  const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  return loopback && !req.headers['x-forwarded-for'] && !req.headers['cf-connecting-ip'];
}

/** True when the request carries a valid credential (or auth is off). */
export function isAuthorized(req: IncomingMessage, surface: Surface = 'main'): boolean {
  if (!settings.enabled) return true;
  return hasSession(req) || hasApiKey(req, surface);
}

/** A signed-in browser (or auth is off) — not a key. Used where keys must not reach. */
export function isSessionOrOpen(req: IncomingMessage): boolean {
  return !settings.enabled || hasSession(req);
}

/**
 * The gate for an HTTP request. Returns true when the request may proceed; otherwise the
 * response has been written (401 JSON for API paths, a redirect to /login for pages).
 */
export function gateRequest(
  req: IncomingMessage,
  res: ServerResponse,
  surface: Surface = 'main',
): boolean {
  if (!settings.enabled) return true;
  const path = (req.url || '/').split('?')[0];
  if (isPublicPath(path) || isLocalHealthCheck(req, path) || isAuthorized(req, surface))
    return true;

  if (req.method === 'OPTIONS') return true; // CORS preflight carries no credentials
  if (isApiPath(path) || req.method !== 'GET') {
    res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Authentication required' }));
    return false;
  }
  res.writeHead(302, {
    Location: `/login?next=${encodeURIComponent(req.url || '/')}`,
    'Cache-Control': 'no-store',
  });
  res.end();
  return false;
}

// ── Routes: /login, /logout, /api/auth/status ──────────────────────────

const MAX_FORM_BYTES = 4096;

function sessionCookie(req: IncomingMessage, value: string, maxAgeSec: number): string {
  const parts = [
    `${SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function sendLoginPage(res: ServerResponse, status: number, next: string, error = ''): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy':
      "default-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'",
    'Referrer-Policy': 'same-origin',
  });
  res.end(loginPageHtml(next, error));
}

/** Handles the auth routes. Returns false when the path is not one of them. */
export function handleAuthRoute(req: IncomingMessage, res: ServerResponse): boolean {
  const url = new URL(req.url || '/', 'http://localhost');
  const path = url.pathname;

  if (path === '/api/auth/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(
      JSON.stringify({
        enabled: settings.enabled,
        authenticated: settings.enabled ? isAuthorized(req) : true,
        username: settings.enabled && hasSession(req) ? settings.username : null,
      }),
    );
    return true;
  }
  if (!settings.enabled) {
    if (path === '/login' || path === '/logout') {
      res.writeHead(302, { Location: '/' });
      res.end();
      return true;
    }
    return false;
  }

  if (path === '/logout') {
    res.writeHead(303, {
      Location: '/login',
      'Set-Cookie': sessionCookie(req, '', 0),
      'Cache-Control': 'no-store',
    });
    res.end();
    return true;
  }
  if (path !== '/login') return false;

  const next = safeNext(url.searchParams.get('next'));
  if (req.method === 'GET') {
    if (hasSession(req)) {
      res.writeHead(302, { Location: next });
      res.end();
      return true;
    }
    sendLoginPage(res, 200, next);
    return true;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'GET, POST' });
    res.end();
    return true;
  }

  let body = '';
  let tooBig = false;
  req.on('data', (chunk: Buffer) => {
    if (tooBig) return;
    body += chunk.toString('utf-8');
    if (body.length > MAX_FORM_BYTES) tooBig = true;
  });
  req.on('end', () => {
    if (tooBig) {
      res.writeHead(413);
      res.end();
      return;
    }
    const form = new URLSearchParams(body);
    const formNext = safeNext(form.get('next') ?? next);
    const client = clientAddress(req);
    const wait = limiter.blockedFor(client);
    if (wait > 0) {
      res.setHeader('Retry-After', String(wait));
      sendLoginPage(
        res,
        429,
        formNext,
        `Too many attempts. Try again in ${Math.ceil(wait / 60)} min.`,
      );
      return;
    }
    const userOk = safeEqual(form.get('username') ?? '', settings.username);
    const passOk = safeEqual(form.get('password') ?? '', settings.password);
    if (!userOk || !passOk) {
      limiter.fail(client);
      log.warn(`Failed login from ${client}`);
      sendLoginPage(res, 401, formNext, 'Wrong username or password.');
      return;
    }
    limiter.succeed(client);
    const maxAge = settings.sessionDays * 86_400;
    const token = signSession(signingKey, settings.username, Date.now() + maxAge * 1000);
    log.info(`Login from ${client}`);
    res.writeHead(303, {
      Location: formNext,
      'Set-Cookie': sessionCookie(req, token, maxAge),
      'Cache-Control': 'no-store',
    });
    res.end();
  });
  return true;
}

// ── The login page ─────────────────────────────────────────────────────

function loginPageHtml(next: string, error: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0e1117">
<meta name="robots" content="noindex">
<link rel="manifest" href="/manifest.json">
<link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<title>Sign in · Centauri Carbon 2</title>
<style>
:root{--bg:#f3f5f9;--card:#fff;--text:#121620;--muted:#5d6678;--border:#dfe3ec;--accent:#2f6bff;--danger:#d93a3a;--input:#f7f8fb}
@media (prefers-color-scheme:dark){:root{--bg:#0b0d12;--card:#151922;--text:#eef1f7;--muted:#8a93a3;--border:#262c38;--accent:#5b8cff;--danger:#f87171;--input:#10141b}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.card{width:100%;max-width:380px;background:var(--card);border:1px solid var(--border);border-radius:20px;padding:32px 28px;box-shadow:0 20px 50px -20px rgba(0,0,0,.35)}
.brand{display:flex;align-items:center;gap:12px;margin-bottom:24px}
.brand img{width:44px;height:44px;border-radius:12px}
h1{font-size:19px;margin:0;letter-spacing:-.01em}
.sub{color:var(--muted);font-size:13px;margin:0}
label{display:block;font-size:13px;font-weight:600;margin:16px 0 6px}
input{width:100%;padding:12px 14px;border-radius:12px;border:1px solid var(--border);background:var(--input);color:var(--text);font:inherit}
input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 25%,transparent)}
button{width:100%;margin-top:24px;padding:12px;border:0;border-radius:12px;background:var(--accent);color:#fff;font:inherit;font-weight:650;cursor:pointer}
button:hover{filter:brightness(1.08)}
.err{margin-top:16px;padding:10px 12px;border-radius:10px;background:color-mix(in srgb,var(--danger) 12%,transparent);color:var(--danger);font-size:13px}
</style>
</head>
<body>
<main class="card">
  <div class="brand"><img src="/icons/icon-192.png" alt=""><div><h1>Centauri Carbon 2</h1><p class="sub">Sign in to the printer dashboard</p></div></div>
  <form method="post" action="/login">
    <input type="hidden" name="next" value="${escapeHtml(next)}">
    <label for="u">Username</label>
    <input id="u" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus>
    <label for="p">Password</label>
    <input id="p" name="password" type="password" autocomplete="current-password" required>
    ${error ? `<div class="err" role="alert">${escapeHtml(error)}</div>` : ''}
    <button type="submit">Sign in</button>
  </form>
</main>
</body>
</html>`;
}
