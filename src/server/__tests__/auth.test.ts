import { describe, expect, it, beforeAll } from 'vitest';
import { mkdtempSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { IncomingMessage, ServerResponse } from 'http';
import {
  LoginLimiter,
  SESSION_COOKIE,
  gateRequest,
  initAuth,
  isAuthorized,
  parseCookies,
  safeNext,
  signSession,
  verifySession,
} from '../auth.js';

const KEY = Buffer.alloc(32, 7);
const API_KEY = 'k'.repeat(32);

function fakeReq(
  url: string,
  headers: Record<string, string> = {},
  method = 'GET',
  remote = '192.168.1.5',
): IncomingMessage {
  return { url, method, headers, socket: { remoteAddress: remote } } as unknown as IncomingMessage;
}

function fakeRes() {
  const out: { status?: number; headers?: Record<string, string>; body?: string } = {};
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      out.status = status;
      out.headers = headers;
      return res;
    },
    end(body?: string) {
      out.body = body;
    },
    setHeader() {},
  } as unknown as ServerResponse;
  return { res, out };
}

describe('session tokens', () => {
  it('verifies a fresh token and rejects expired, tampered or foreign ones', () => {
    const now = 1_000_000;
    const t = signSession(KEY, 'admin', now + 60_000);
    expect(verifySession(KEY, 'admin', t, now)).toBe(true);
    expect(verifySession(KEY, 'admin', t, now + 61_000)).toBe(false);
    expect(verifySession(KEY, 'other', t, now)).toBe(false);
    expect(verifySession(Buffer.alloc(32, 8), 'admin', t, now)).toBe(false);
    const [exp, sig] = t.split('.');
    expect(verifySession(KEY, 'admin', `${Number(exp) + 1}.${sig}`, now)).toBe(false);
    expect(verifySession(KEY, 'admin', undefined, now)).toBe(false);
    expect(verifySession(KEY, 'admin', 'garbage', now)).toBe(false);
  });
});

describe('helpers', () => {
  it('only allows same-origin relative next paths', () => {
    expect(safeNext('/settings')).toBe('/settings');
    expect(safeNext('//evil.example')).toBe('/');
    expect(safeNext('/\\evil.example')).toBe('/');
    expect(safeNext('https://evil.example')).toBe('/');
    expect(safeNext('/login')).toBe('/');
    expect(safeNext(null)).toBe('/');
  });
  it('parses cookies', () => {
    expect(parseCookies('a=1; cc2_session=x.y; b=%20')).toEqual({
      a: '1',
      cc2_session: 'x.y',
      b: ' ',
    });
    expect(parseCookies(undefined)).toEqual({});
  });
});

describe('login limiter', () => {
  it('blocks a client after 5 failures and frees it after the window', () => {
    let t = 0;
    const l = new LoginLimiter(() => t);
    for (let i = 0; i < 5; i++) l.fail('a');
    expect(l.blockedFor('a')).toBeGreaterThan(0);
    expect(l.blockedFor('b')).toBe(0);
    t += 16 * 60 * 1000;
    expect(l.blockedFor('a')).toBe(0);
  });
  it('has a global ceiling across clients', () => {
    const l = new LoginLimiter(() => 0);
    for (let i = 0; i < 30; i++) l.fail(`c${i}`);
    expect(l.blockedFor('fresh')).toBeGreaterThan(0);
  });
});

describe('gate', () => {
  let secretPath = '';
  beforeAll(() => {
    secretPath = join(mkdtempSync(join(tmpdir(), 'auth-')), 'auth-secret');
    initAuth(
      {
        enabled: true,
        username: 'admin',
        password: 'correct horse',
        apiKey: API_KEY,
        sessionDays: 30,
        trustProxy: false,
      },
      secretPath,
    );
  });

  it('writes the secret with mode 600', () => {
    expect(statSync(secretPath).mode & 0o777).toBe(0o600);
  });

  it('redirects pages and 401s APIs without credentials', () => {
    const page = fakeRes();
    expect(gateRequest(fakeReq('/', { accept: 'text/html' }), page.res)).toBe(false);
    expect(page.out.status).toBe(302);
    expect(page.out.headers?.Location).toBe('/login?next=%2F');

    for (const path of ['/api/status', '/mcp', '/octoprint/api/job', '/server/info']) {
      const r = fakeRes();
      expect(gateRequest(fakeReq(path), r.res)).toBe(false);
      expect(r.out.status).toBe(401);
    }
    const post = fakeRes();
    expect(gateRequest(fakeReq('/anything', {}, 'POST'), post.res)).toBe(false);
    expect(post.out.status).toBe(401);
  });

  it('lets public paths through', () => {
    for (const path of [
      '/login',
      '/assets/index-x.js',
      '/icons/icon-192.png',
      '/manifest.json',
      '/sw.js',
    ]) {
      expect(gateRequest(fakeReq(path), fakeRes().res)).toBe(true);
    }
  });

  it('accepts the API key by header or bearer, and rejects a wrong one', () => {
    expect(isAuthorized(fakeReq('/mcp', { 'x-api-key': API_KEY }))).toBe(true);
    expect(isAuthorized(fakeReq('/mcp', { authorization: `Bearer ${API_KEY}` }))).toBe(true);
    expect(isAuthorized(fakeReq('/mcp', { 'x-api-key': `${API_KEY}x` }))).toBe(false);
  });

  it('rejects a cookie signed with another key', () => {
    const forged = signSession(KEY, 'admin', Date.now() + 60_000);
    expect(isAuthorized(fakeReq('/', { cookie: `${SESSION_COOKIE}=${forged}` }))).toBe(false);
  });

  it('keeps /api/health open only for a direct loopback request', () => {
    expect(gateRequest(fakeReq('/api/health', {}, 'GET', '127.0.0.1'), fakeRes().res)).toBe(true);
    const viaProxy = fakeRes();
    expect(
      gateRequest(
        fakeReq('/api/health', { 'x-forwarded-for': '1.2.3.4' }, 'GET', '127.0.0.1'),
        viaProxy.res,
      ),
    ).toBe(false);
    expect(gateRequest(fakeReq('/api/health'), fakeRes().res)).toBe(false);
  });
});
