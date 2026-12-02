/**
 * A read-only Spoolman-compatible API over the Filament tab's spools (spool-manager.ts),
 * for the OrcaSlicer plugin **Spooler** (github.com/bloodf/spooler), which reads Spoolman.
 *
 *   GET /spoolman/api/v1/info                 { version }
 *   GET /spoolman/api/v1/health               { status }
 *   GET /spoolman/api/v1/spool[?allow_archived=true]
 *   GET /spoolman/api/v1/spool/<id>
 *   GET /spoolman/api/v1/filament[/<id>]
 *   GET /spoolman/api/v1/vendor[/<id>]
 *   GET /spoolman/api/v1/location
 *   GET /spoolman/api/v1/field/<entity>      []   (no extra fields)
 *
 * In Spooler the Spoolman address is `https://<anything>:<API key>@<host>/spoolman`:
 * Spooler keeps the path and turns `user:password@` into HTTP Basic auth, and auth.ts
 * accepts a key as the Basic password. A *slicer-only* key is enough.
 *
 * Shapes follow what Spooler reads (read from its source, 0.39.3): spool `id`,
 * `remaining_weight`, `initial_weight`, `used_weight`, `archived`, `price`, `location`,
 * `registered`, `first_used`, `last_used`, `extra`, `filament`; filament `id`, `name`,
 * `material`, `color_hex` (no `#`), `vendor.name`, `weight`, `density`, `diameter`,
 * `price`, `extra`. Ids are integers, as in Spoolman: a spool's 10-hex-digit id read as a
 * number (< 2^40, exact in JSON). There are no separate filament records here, so each
 * spool is also its own filament, with the same id.
 *
 * READ-ONLY. Writes answer 403 — the Filament tab is the place to edit. `version` is
 * deliberately not a semver: Spooler refuses to send writes when it cannot parse the
 * version, so it does not retry a write every few seconds against a server that will
 * always refuse it.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import type { Spool } from './spool-manager.js';

export const SPOOLMAN_PREFIX = '/spoolman';
export const SPOOLMAN_VERSION = 'elegoo-web (read-only)';

export interface SpoolmanSource {
  spools: Spool[];
  assignments: Record<string, string>;
}

const iso = (t: number | null | undefined) => (t ? new Date(t).toISOString() : null);
const round = (n: number) => Math.round(n * 100) / 100;

/** Spoolman-style integer id for one of our hex ids. */
export const numericId = (id: string) => Number.parseInt(id, 16);

/** "Slot 2", "AMS 2 · Slot 1" — the same wording as the Filament tab. */
export function slotLabel(trayKey: string): string {
  const m = /^canvas_(\d+)_tray_(\d+)$/.exec(trayKey);
  if (!m) return '';
  return Number(m[1]) > 0
    ? `AMS ${Number(m[1]) + 1} · Slot ${Number(m[2]) + 1}`
    : `Slot ${Number(m[2]) + 1}`;
}

/** A small stable id per brand (names are the key). */
function vendorId(name: string): number {
  let h = 0;
  for (const c of name.toLowerCase()) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0;
  return (h % 1_000_000) + 1;
}

function vendor(s: Spool) {
  const name = s.brand.trim() || 'Unknown';
  return {
    id: vendorId(name),
    registered: iso(s.createdAt),
    name,
    empty_spool_weight: s.tareWeightG,
    extra: {},
  };
}

export function toFilament(s: Spool) {
  const colorName = s.colorName?.trim();
  return {
    id: numericId(s.id),
    registered: iso(s.createdAt),
    name:
      colorName && !s.name.toLowerCase().includes(colorName.toLowerCase())
        ? `${s.name} ${colorName}`
        : s.name,
    vendor: vendor(s),
    material: s.material,
    price: s.price,
    density: s.densityGcm3,
    diameter: s.diameterMm,
    weight: s.netWeightG,
    spool_weight: s.tareWeightG,
    color_hex: s.color.replace(/^#/, '').toLowerCase(),
    comment: s.notes || null,
    extra: {},
  };
}

export function toSpool(s: Spool, location: string) {
  const used = Math.max(0, Math.min(s.usedG, s.netWeightG));
  return {
    id: numericId(s.id),
    registered: iso(s.createdAt),
    first_used: s.usedG > 0 ? iso(s.fillStartedAt) : null,
    last_used: iso(s.lastUsedAt),
    filament: toFilament(s),
    price: s.price,
    initial_weight: s.netWeightG,
    spool_weight: s.tareWeightG,
    remaining_weight: round(s.netWeightG - used),
    used_weight: round(used),
    location,
    comment: s.stock > 0 ? `${s.stock} more roll${s.stock === 1 ? '' : 's'} in stock` : null,
    archived: s.archived,
    extra: {},
  };
}

function send(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
  return true;
}

/** Handles `/spoolman/api/v1/*`. Returns false for any other path. */
export function handleSpoolmanApi(
  req: IncomingMessage,
  res: ServerResponse,
  source: () => SpoolmanSource,
): boolean {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname !== SPOOLMAN_PREFIX && !url.pathname.startsWith(`${SPOOLMAN_PREFIX}/`))
    return false;
  const path = url.pathname.slice(SPOOLMAN_PREFIX.length).replace(/\/+$/, '');
  if (!path.startsWith('/api/v1')) {
    return send(res, 404, { message: 'Spoolman-compatible API is at /spoolman/api/v1' });
  }
  const route = path.slice('/api/v1'.length) || '/';

  if (req.method !== 'GET') {
    // Drain the body so the connection is reusable, then refuse.
    req.resume();
    return send(res, 403, {
      message: 'This Spoolman API is read-only — edit spools in the dashboard’s Filament tab.',
    });
  }

  if (route === '/info') {
    return send(res, 200, {
      version: SPOOLMAN_VERSION,
      debug_mode: false,
      automatic_backups: false,
      db_type: 'elegoo-web',
    });
  }
  if (route === '/health') return send(res, 200, { status: 'healthy' });

  const { spools, assignments } = source();
  const where = new Map(Object.entries(assignments).map(([tray, id]) => [id, slotLabel(tray)]));
  const allowArchived = url.searchParams.get('allow_archived') === 'true';
  const visible = spools.filter((s) => allowArchived || !s.archived);

  const byNumeric = (list: Spool[], id: string) =>
    /^\d+$/.test(id) ? list.find((s) => numericId(s.id) === Number(id)) : undefined;

  if (route === '/spool') {
    const out = visible.map((s) => toSpool(s, where.get(s.id) ?? ''));
    res.setHeader('X-Total-Count', String(out.length));
    return send(res, 200, out);
  }
  let m = /^\/spool\/(\d+)$/.exec(route);
  if (m) {
    const s = byNumeric(spools, m[1]);
    return s
      ? send(res, 200, toSpool(s, where.get(s.id) ?? ''))
      : send(res, 404, { message: 'Spool not found' });
  }
  if (route === '/filament') {
    const out = visible.map(toFilament);
    res.setHeader('X-Total-Count', String(out.length));
    return send(res, 200, out);
  }
  m = /^\/filament\/(\d+)$/.exec(route);
  if (m) {
    const s = byNumeric(spools, m[1]);
    return s ? send(res, 200, toFilament(s)) : send(res, 404, { message: 'Filament not found' });
  }
  if (route === '/vendor') {
    const seen = new Map<number, ReturnType<typeof vendor>>();
    for (const s of visible) seen.set(vendor(s).id, vendor(s));
    return send(res, 200, [...seen.values()]);
  }
  m = /^\/vendor\/(\d+)$/.exec(route);
  if (m) {
    const v = spools.map(vendor).find((x) => x.id === Number(m?.[1]));
    return v ? send(res, 200, v) : send(res, 404, { message: 'Vendor not found' });
  }
  if (route === '/location') {
    return send(res, 200, [...new Set([...where.values()].filter(Boolean))]);
  }
  if (/^\/field\/(spool|filament|vendor)$/.test(route)) return send(res, 200, []);
  if (route === '/material') {
    return send(res, 200, [...new Set(visible.map((s) => s.material))]);
  }
  return send(res, 404, { message: `Not available on this read-only Spoolman API: ${route}` });
}
