/**
 * API keys — named, revocable credentials for machines (OrcaSlicer, scripts, MCP clients),
 * created in Settings → API keys. Complements `AUTH_API_KEY` from the environment, which
 * keeps working as a full-access key.
 *
 *   GET    /api/keys        — list (never the key itself)
 *   POST   /api/keys        — { name, scope } → { key, entry }; the key is shown this once
 *   DELETE /api/keys/<id>   — revoke
 *
 * Only a signed-in browser session may manage keys: a key can never mint or revoke keys,
 * so a leaked one cannot entrench itself.
 *
 * Stored as SHA-256 hashes in `<DATA_DIR>/api-keys.json` (mode 600). A key is 32 random
 * bytes, so a fast hash is enough — there is nothing to brute-force that a slow one would
 * protect, unlike a password.
 *
 * Scopes:
 * - `slicer` — the slicer surfaces only: the Moonraker port (:7125) and `/octoprint/*`,
 *   `/moonraker/*`, `/spoolman/*` (read-only spool list for OrcaSlicer's Spooler) on the
 *   main port. Enough to upload and start prints from OrcaSlicer;
 *   not the dashboard API (power, schedules, settings, camera shares, …).
 * - `full`   — everything a signed-in user can do.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { createHash, randomBytes } from 'crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { getLogger } from './logger.js';

const log = getLogger('ApiKeys');

export type ApiKeyScope = 'slicer' | 'full';
export const API_KEY_SCOPES: readonly ApiKeyScope[] = ['slicer', 'full'];
export const MAX_API_KEYS = 50;
/** Prefix so a key is recognisable in a config file or a leak scanner. */
export const KEY_PREFIX = 'cc2_';

export interface ApiKeyEntry {
  id: string;
  name: string;
  scope: ApiKeyScope;
  /** sha256(key), hex */
  hash: string;
  /** First characters of the key, to tell keys apart in the list. */
  hint: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** Which server a request arrived on. */
export type Surface = 'main' | 'moonraker';

const SLICER_PREFIXES = ['/octoprint', '/moonraker', '/spoolman'];

/** May a key with `scope` reach `path` on `surface`? Exported for tests. */
export function scopeAllows(scope: ApiKeyScope, surface: Surface, path: string): boolean {
  if (scope === 'full') return true;
  if (surface === 'moonraker') return true;
  return SLICER_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
}

export const hashKey = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex');

export class ApiKeyStore {
  private keys: ApiKeyEntry[] = [];
  private byHash = new Map<string, ApiKeyEntry>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private path: string,
    private now: () => number = Date.now,
  ) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as { keys?: unknown };
      if (Array.isArray(raw.keys)) {
        this.keys = raw.keys.filter(
          (k): k is ApiKeyEntry =>
            !!k &&
            typeof (k as ApiKeyEntry).id === 'string' &&
            typeof (k as ApiKeyEntry).hash === 'string' &&
            API_KEY_SCOPES.includes((k as ApiKeyEntry).scope),
        );
      }
    } catch {
      /* first run */
    }
    this.reindex();
  }

  private reindex(): void {
    this.byHash = new Map(this.keys.map((k) => [k.hash, k]));
  }

  private saveNow(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ keys: this.keys }, null, 2), { mode: 0o600 });
      renameSync(tmp, this.path);
      try {
        chmodSync(this.path, 0o600);
      } catch {
        /* best effort */
      }
    } catch (err) {
      log.warn(`Could not save API keys: ${(err as Error).message}`);
    }
  }

  /** `lastUsedAt` changes on every request; write it at most once a minute. */
  private saveSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.saveNow(), 60_000);
    this.saveTimer.unref?.();
  }

  stop(): void {
    if (this.saveTimer) this.saveNow();
  }

  /** The entry a presented key belongs to, if any. Marks it used. */
  verify(key: string): ApiKeyEntry | null {
    if (!key.startsWith(KEY_PREFIX)) return null;
    const entry = this.byHash.get(hashKey(key));
    if (!entry) return null;
    const now = this.now();
    if (!entry.lastUsedAt || now - entry.lastUsedAt > 60_000) {
      entry.lastUsedAt = now;
      this.saveSoon();
    }
    return entry;
  }

  list(): Omit<ApiKeyEntry, 'hash'>[] {
    return this.keys.map(({ hash: _hash, ...rest }) => rest);
  }

  create(name: string, scope: ApiKeyScope): { key: string; entry: Omit<ApiKeyEntry, 'hash'> } {
    const key = `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
    const entry: ApiKeyEntry = {
      id: randomBytes(6).toString('hex'),
      name,
      scope,
      hash: hashKey(key),
      hint: key.slice(0, KEY_PREFIX.length + 4),
      createdAt: this.now(),
      lastUsedAt: null,
    };
    this.keys.push(entry);
    this.reindex();
    this.saveNow();
    log.info(`API key created: "${name}" (${scope})`);
    const { hash: _hash, ...shown } = entry;
    return { key, entry: shown };
  }

  revoke(id: string): boolean {
    const entry = this.keys.find((k) => k.id === id);
    if (!entry) return false;
    this.keys = this.keys.filter((k) => k !== entry);
    this.reindex();
    this.saveNow();
    log.info(`API key revoked: "${entry.name}"`);
    return true;
  }

  /**
   * `/api/keys*`. `sessionOnly` says whether the request is from a signed-in browser
   * (or auth is off) — keys themselves may not manage keys.
   */
  handleApi(req: IncomingMessage, res: ServerResponse, sessionOnly: boolean): boolean {
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/api/keys' && !path.startsWith('/api/keys/')) return false;
    if (!sessionOnly) {
      json(res, 403, { error: 'API keys can only be managed from a signed-in dashboard' });
      return true;
    }
    if (path === '/api/keys' && req.method === 'GET') {
      json(res, 200, { keys: this.list() });
      return true;
    }
    const del = /^\/api\/keys\/([a-f0-9]{12})$/.exec(path);
    if (del && req.method === 'DELETE') {
      if (this.revoke(del[1])) json(res, 200, { ok: true });
      else json(res, 404, { error: 'No such key' });
      return true;
    }
    if (path === '/api/keys' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c: Buffer) => {
        raw += c.toString();
        if (raw.length > 2048) req.destroy();
      });
      req.on('end', () => {
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(raw || '{}') as Record<string, unknown>;
        } catch {
          json(res, 400, { error: 'Invalid JSON' });
          return;
        }
        const name = typeof body.name === 'string' ? body.name.trim().slice(0, 60) : '';
        const scope = body.scope as ApiKeyScope;
        if (!name) {
          json(res, 400, { error: 'Give the key a name, e.g. "OrcaSlicer laptop"' });
          return;
        }
        if (!API_KEY_SCOPES.includes(scope)) {
          json(res, 400, { error: 'scope must be "slicer" or "full"' });
          return;
        }
        if (this.keys.length >= MAX_API_KEYS) {
          json(res, 409, { error: `At most ${MAX_API_KEYS} keys` });
          return;
        }
        json(res, 201, this.create(name, scope));
      });
      return true;
    }
    json(res, 405, { error: 'Method not allowed' });
    return true;
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
