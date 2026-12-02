/**
 * Camera share links — a read-only, expiring view of the camera for someone without a login.
 *
 * A link is `/share/<token>`: a small page with the live stream and the print's progress.
 * It works whether or not authentication is on (`auth.ts`) because the routes are served
 * before the gate, and it grants nothing else — no API, no `/ws`, no commands.
 *
 * - **Tokens** are 32 random bytes (base64url). Only their SHA-256 is stored, so the
 *   share list (`<DATA_DIR>/share-links.json`) is not a list of working links; the link
 *   is shown once, when it is created.
 * - **Expiry** is either a duration, or "until this print ends" (capped at 7 days). Print
 *   mode ends on the store's `print_completed` / `print_failed`, and — in case the service
 *   was down when that happened — on a sweep that sees the printer not printing for two
 *   minutes. Viewers of a link that expires or is revoked are disconnected immediately.
 *
 * Managed (authenticated) at:
 *   GET  /api/shares               — active links (no tokens)
 *   POST /api/shares               — { label?, durationSec? | untilPrintEnds: true } → { share, token }
 *   POST /api/shares/:id/revoke    — end a link now
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { createHash, randomBytes } from 'crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import type { StateStore, PrintEvent } from './state-store.js';
import type { ServiceConfig } from './config.js';
import { addStreamClient } from './rest-api.js';
import { getLogger } from './logger.js';

const log = getLogger('Share');

export interface ShareLink {
  id: string;
  tokenHash: string;
  label: string;
  createdAt: number;
  expiresAt: number;
  untilPrintEnds: boolean;
  /** The print a print-bound link was made for. */
  printFilename: string | null;
}

/** What the management API returns — never the token hash. */
export type ShareLinkView = Omit<ShareLink, 'tokenHash'> & { viewers: number };

export const MAX_ACTIVE_SHARES = 20;
export const MAX_VIEWERS_PER_SHARE = 10;
export const MIN_DURATION_SEC = 5 * 60;
export const MAX_DURATION_SEC = 7 * 24 * 3600;
/** Print mode's safety cap: a print that never reports an end must not leak a link forever. */
export const PRINT_MODE_CAP_SEC = 7 * 24 * 3600;
const NOT_PRINTING_GRACE_MS = 2 * 60 * 1000;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Validate a create request. Returns the error message, or the normalised request. */
export function parseCreateRequest(
  body: unknown,
  printing: boolean,
): { label: string; durationSec: number | null; untilPrintEnds: boolean } | string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'Invalid body';
  const b = body as Record<string, unknown>;
  const label = typeof b.label === 'string' ? b.label.trim().slice(0, 60) : '';
  if (b.untilPrintEnds === true) {
    if (!printing) return 'No print is running — choose a duration instead';
    return { label, durationSec: null, untilPrintEnds: true };
  }
  const d = b.durationSec;
  if (typeof d !== 'number' || !Number.isInteger(d))
    return 'durationSec must be a whole number of seconds';
  if (d < MIN_DURATION_SEC || d > MAX_DURATION_SEC) {
    return `durationSec must be between ${MIN_DURATION_SEC} and ${MAX_DURATION_SEC}`;
  }
  return { label, durationSec: d, untilPrintEnds: false };
}

/** The link list plus its expiry rules. Free of HTTP so it can be tested directly. */
export class ShareStore {
  private links: ShareLink[] = [];

  constructor(
    private path: string,
    private now: () => number = Date.now,
  ) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
      if (Array.isArray(raw)) {
        this.links = raw.filter(
          (l): l is ShareLink =>
            typeof l === 'object' &&
            l !== null &&
            typeof (l as ShareLink).id === 'string' &&
            typeof (l as ShareLink).tokenHash === 'string' &&
            typeof (l as ShareLink).expiresAt === 'number',
        );
      }
    } catch {
      /* no file yet */
    }
    this.removeExpired();
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.links, null, 2), { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch (err) {
      log.warn(`Could not save share links: ${(err as Error).message}`);
    }
  }

  list(): ShareLink[] {
    return [...this.links];
  }

  create(
    req: { label: string; durationSec: number | null; untilPrintEnds: boolean },
    printFilename: string | null,
  ): { link: ShareLink; token: string } | string {
    this.removeExpired();
    if (this.links.length >= MAX_ACTIVE_SHARES) {
      return `At most ${MAX_ACTIVE_SHARES} active links — revoke one first`;
    }
    const token = randomBytes(32).toString('base64url');
    const t = this.now();
    const link: ShareLink = {
      id: randomBytes(6).toString('hex'),
      tokenHash: hashToken(token),
      label: req.label,
      createdAt: t,
      expiresAt: t + (req.untilPrintEnds ? PRINT_MODE_CAP_SEC : (req.durationSec ?? 0)) * 1000,
      untilPrintEnds: req.untilPrintEnds,
      printFilename: req.untilPrintEnds ? printFilename : null,
    };
    this.links.push(link);
    this.save();
    return { link, token };
  }

  /** The live link for a token, or null (unknown, revoked or expired). */
  resolve(token: string): ShareLink | null {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
    const h = hashToken(token);
    const link = this.links.find((l) => l.tokenHash === h);
    if (!link || link.expiresAt <= this.now()) return null;
    return link;
  }

  /** Remove by id. Returns the removed link. */
  revoke(id: string): ShareLink | null {
    const i = this.links.findIndex((l) => l.id === id);
    if (i < 0) return null;
    const [link] = this.links.splice(i, 1);
    this.save();
    return link;
  }

  /** Remove time-expired links; returns their ids. */
  removeExpired(): string[] {
    const t = this.now();
    const gone = this.links.filter((l) => l.expiresAt <= t).map((l) => l.id);
    if (gone.length) {
      this.links = this.links.filter((l) => l.expiresAt > t);
      this.save();
    }
    return gone;
  }

  /** The print ended: remove every print-bound link; returns their ids. */
  endPrintLinks(): string[] {
    const gone = this.links.filter((l) => l.untilPrintEnds).map((l) => l.id);
    if (gone.length) {
      this.links = this.links.filter((l) => !l.untilPrintEnds);
      this.save();
    }
    return gone;
  }
}

// ── HTTP layer ─────────────────────────────────────────────────────────

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const PUBLIC_HEADERS = {
  'Cache-Control': 'no-store',
  // The token is in the URL: never send it on as a Referer, never index the page.
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Frame-Options': 'SAMEORIGIN',
};

export class ShareLinks {
  private store: ShareStore;
  /** Open viewer streams per link id, so expiry/revoke can cut them off. */
  private viewers = new Map<string, Set<ServerResponse>>();
  private notPrintingSince: number | null = null;
  private timer: ReturnType<typeof setInterval>;

  constructor(
    private state: StateStore,
    private config: ServiceConfig,
    path: string,
  ) {
    this.store = new ShareStore(path);
    state.on('print_event', (e: PrintEvent) => {
      if (e.type === 'print_completed' || e.type === 'print_failed') {
        this.end(this.store.endPrintLinks(), 'print ended');
      }
    });
    this.timer = setInterval(() => this.sweep(), 15_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private isPrinting(): boolean {
    return this.state.status?.machine_status?.status === 2;
  }

  private sweep(): void {
    this.end(this.store.removeExpired(), 'expired');
    // Safety net for a missed print_completed (e.g. the service was down at the time).
    if (this.state.status && !this.isPrinting()) {
      this.notPrintingSince ??= Date.now();
      if (Date.now() - this.notPrintingSince >= NOT_PRINTING_GRACE_MS) {
        this.end(this.store.endPrintLinks(), 'printer idle');
      }
    } else {
      this.notPrintingSince = null;
    }
  }

  private end(ids: string[], why: string): void {
    for (const id of ids) {
      const set = this.viewers.get(id);
      if (set) for (const res of set) res.destroy();
      this.viewers.delete(id);
      log.info(`Share link ${id} closed (${why})`);
    }
  }

  private view(l: ShareLink): ShareLinkView {
    const { tokenHash: _h, ...rest } = l;
    return { ...rest, viewers: this.viewers.get(l.id)?.size ?? 0 };
  }

  /** Public routes — mounted BEFORE the auth gate. */
  handlePublic(req: IncomingMessage, res: ServerResponse): boolean {
    const path = (req.url || '').split('?')[0];
    const m = /^\/share\/([^/]+)(\/stream|\/status)?$/.exec(path);
    if (!m) return false;
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' });
      res.end();
      return true;
    }
    const link = this.store.resolve(m[1]);
    const sub = m[2] ?? '';

    if (!link) {
      if (sub) json(res, 410, { error: 'This link has expired or was revoked' });
      else {
        res.writeHead(410, { 'Content-Type': 'text/html; charset=utf-8', ...PUBLIC_HEADERS });
        res.end(sharePageHtml(true));
      }
      return true;
    }

    if (sub === '/status') {
      const s = this.state.status;
      const ms = s?.machine_status;
      const ps = s?.print_status;
      json(res, 200, {
        printing: ms?.status === 2,
        filename: ps?.filename || null,
        progress: ms?.progress ?? 0,
        layer: ps?.current_layer ?? null,
        totalLayers: ps?.total_layer || this.state.fileTotalLayers || null,
        remainingSec: ps?.remaining_time_sec ?? null,
        nozzle: s?.extruder?.temperature ?? null,
        bed: s?.heater_bed?.temperature ?? null,
        expiresAt: link.untilPrintEnds ? null : link.expiresAt,
        untilPrintEnds: link.untilPrintEnds,
        label: link.label,
      });
      return true;
    }

    if (sub === '/stream') {
      if (!this.config.cameraEnabled) {
        json(res, 503, { error: 'Camera disabled' });
        return true;
      }
      const set = this.viewers.get(link.id) ?? new Set<ServerResponse>();
      if (set.size >= MAX_VIEWERS_PER_SHARE) {
        json(res, 429, { error: 'Too many viewers on this link' });
        return true;
      }
      set.add(res);
      this.viewers.set(link.id, set);
      res.on('close', () => set.delete(res));
      for (const [k, v] of Object.entries(PUBLIC_HEADERS)) res.setHeader(k, v);
      addStreamClient(res, this.config);
      return true;
    }

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      ...PUBLIC_HEADERS,
      'Content-Security-Policy':
        "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self'",
    });
    res.end(sharePageHtml(false));
    return true;
  }

  /** Management routes — mounted AFTER the auth gate (inside the REST router). */
  handleApi(req: IncomingMessage, res: ServerResponse): boolean {
    const path = (req.url || '').split('?')[0];
    if (path === '/api/shares' && req.method === 'GET') {
      this.end(this.store.removeExpired(), 'expired');
      json(res, 200, {
        shares: this.store.list().map((l) => this.view(l)),
        printing: this.isPrinting(),
      });
      return true;
    }
    if (path === '/api/shares' && req.method === 'POST') {
      readJson(req, res, (body) => {
        const parsed = parseCreateRequest(body, this.isPrinting());
        if (typeof parsed === 'string') return json(res, 400, { error: parsed });
        const created = this.store.create(
          parsed,
          this.state.status?.print_status?.filename || null,
        );
        if (typeof created === 'string') return json(res, 409, { error: created });
        log.info(
          `Share link ${created.link.id} created (${created.link.untilPrintEnds ? 'until print ends' : `${parsed.durationSec}s`})`,
        );
        json(res, 201, { share: this.view(created.link), token: created.token });
      });
      return true;
    }
    const m = /^\/api\/shares\/([a-f0-9]{12})\/revoke$/.exec(path);
    if (m && req.method === 'POST') {
      const link = this.store.revoke(m[1]);
      if (!link) {
        json(res, 404, { error: 'No such link' });
        return true;
      }
      this.end([link.id], 'revoked');
      json(res, 200, { ok: true });
      return true;
    }
    if (path.startsWith('/api/shares')) {
      json(res, 404, { error: 'Not found' });
      return true;
    }
    return false;
  }
}

function readJson(req: IncomingMessage, res: ServerResponse, handle: (b: unknown) => void): void {
  let raw = '';
  let tooBig = false;
  req.on('data', (c: Buffer) => {
    raw += c.toString('utf-8');
    if (raw.length > 4096) tooBig = true;
  });
  req.on('end', () => {
    if (tooBig) return json(res, 413, { error: 'Body too large' });
    try {
      handle(raw.trim() ? JSON.parse(raw) : {});
    } catch {
      json(res, 400, { error: 'Invalid JSON' });
    }
  });
}

// ── The public page ────────────────────────────────────────────────────

/** The public page. Exported for tests. */
export function sharePageHtml(expired: boolean): string {
  const body = expired
    ? `<main class="gone"><h1>Link expired</h1><p>This camera link has expired or was revoked.</p></main>`
    : `<main>
  <div class="frame"><img id="feed" src="" alt="Live camera"><div id="ended" class="ended" hidden>This link has ended.</div></div>
  <section class="info">
    <div class="row"><strong id="title">Live camera</strong><span id="expiry" class="muted"></span></div>
    <div class="bar"><span id="bar"></span></div>
    <div class="row muted" id="meta"></div>
  </section>
</main>
<script>
(function(){
  var base = location.pathname.replace(/\\/$/, '');
  var feed = document.getElementById('feed');
  feed.src = base + '/stream';
  function fmt(s){ if(s==null||s<=0) return '--'; var h=Math.floor(s/3600), m=Math.floor(s%3600/60); return h? h+'h '+m+'m' : m+'m'; }
  function t(v){ return v==null ? '--' : v.toFixed(0)+'°C'; }
  function end(){ document.getElementById('ended').hidden=false; feed.removeAttribute('src'); clearInterval(timer); }
  function tick(){
    fetch(base + '/status', {cache:'no-store'}).then(function(r){
      if (r.status === 410) { end(); return null; }
      return r.ok ? r.json() : null;
    }).then(function(s){
      if(!s) return;
      document.getElementById('title').textContent = s.label || (s.printing && s.filename ? s.filename : (s.printing ? 'Printing' : 'Printer idle'));
      document.getElementById('bar').style.width = (s.printing ? s.progress : 0) + '%';
      var parts = [];
      if (s.printing) { parts.push(s.progress + '%'); if (s.layer!=null) parts.push('Layer ' + s.layer + (s.totalLayers ? '/' + s.totalLayers : '')); parts.push(fmt(s.remainingSec) + ' left'); }
      parts.push('Nozzle ' + t(s.nozzle)); parts.push('Bed ' + t(s.bed));
      document.getElementById('meta').textContent = parts.join('  ·  ');
      document.getElementById('expiry').textContent = s.untilPrintEnds ? 'until the print ends' : 'until ' + new Date(s.expiresAt).toLocaleString([], {dateStyle:'short', timeStyle:'short'});
    }).catch(function(){});
  }
  var timer = setInterval(tick, 5000); tick();
})();
</script>`;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#000000">
<title>Live printer camera</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:#07080b;color:#eef1f7;font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center}
main{width:100%;max-width:1100px;padding:16px}
.frame{position:relative;background:#000;border-radius:16px;overflow:hidden;aspect-ratio:16/9}
.frame img{width:100%;height:100%;object-fit:contain;display:block}
.ended{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.75);font-size:18px}
.ended[hidden]{display:none}
.info{margin-top:12px;padding:14px 16px;border-radius:14px;background:#12151c;border:1px solid #232834}
.row{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 16px}
#title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.muted{color:#8a93a3;font-size:13px}
.bar{height:5px;border-radius:999px;background:#232834;margin:10px 0;overflow:hidden}
.bar span{display:block;height:100%;width:0;background:#5b8cff;transition:width .5s}
.gone{text-align:center}
.gone h1{font-size:22px;margin:0 0 6px}
</style></head><body>${body}</body></html>`;
}
