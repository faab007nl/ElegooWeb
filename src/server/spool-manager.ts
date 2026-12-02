/**
 * Spool management — an inventory of filament spools, which slot each one is loaded in,
 * and how much is left, kept current while printing.
 *
 * The CC2 reports a slot's material, colour and brand but not how much filament is left,
 * so the remaining amount is this module's own bookkeeping:
 *
 * - **Live usage.** `StateStore` already measures extrusion per slot during a print
 *   (`filament_usage`: cumulative mm per tray key). Each increase is charged to the spool
 *   assigned to that slot, converted to grams with *that spool's* diameter and density.
 *   What was already counted for the current print is persisted, so a service restart
 *   mid-print neither loses nor double-counts usage.
 * - **Reconciliation.** When a print completes, the measured total is scaled to the
 *   slicer's own figure for the file (1046 `total_filament_used`, grams), which is the
 *   more accurate of the two. Failed or stopped prints keep the measured amount.
 * - **Alerts.** A spool crossing its low threshold, running empty, or a print starting
 *   with less on the spool than the file needs.
 * - **Corrections.** Re-weigh a spool (gross weight minus the empty spool) or set the
 *   remaining amount directly.
 *
 * Read-only toward the printer: no commands are sent.
 *
 *   GET  /api/spools                       — { spools, assignments, history (latest 100), currentPrint }
 *   GET  /api/spools/history               — { history } (all kept records, for statistics)
 *   POST /api/spools                       — create
 *   POST /api/spools/:id                   — update fields
 *   POST /api/spools/:id/weigh             — { grossWeightG }
 *   POST /api/spools/:id/remaining         — { remainingG }
 *   POST /api/spools/:id/archive           — { archived: boolean }
 *   POST /api/spools/:id/delete
 *   POST /api/spools/assign                — { trayKey, spoolId | null }
 */

import { EventEmitter } from 'events';
import type { IncomingMessage, ServerResponse } from 'http';
import { randomBytes } from 'crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import type { StateStore, PrintEvent, FilamentUsage } from './state-store.js';
import { getLogger } from './logger.js';
import {
  findColorByName,
  MAX_LEARNED_COLORS,
  mergeColors,
  type NamedColor,
} from '../filament-colors.js';

const log = getLogger('Spools');

/** g/cm³ — used when a spool has no density of its own. */
export const MATERIAL_DENSITY: Record<string, number> = {
  PLA: 1.24,
  'PLA+': 1.24,
  'PLA-CF': 1.29,
  PETG: 1.27,
  'PETG-CF': 1.3,
  ABS: 1.04,
  ASA: 1.07,
  TPU: 1.21,
  PA: 1.14,
  'PA-CF': 1.2,
  PC: 1.2,
  HIPS: 1.04,
  PVA: 1.23,
};

export interface Spool {
  id: string;
  name: string;
  brand: string;
  material: string;
  /** #rrggbb */
  color: string;
  /** What the filament's colour is called ("Galaxy Black"); empty = not named. */
  colorName: string;
  diameterMm: number;
  densityGcm3: number;
  /** Filament on a full spool, grams (e.g. 1000). */
  netWeightG: number;
  /** Filament used so far, grams. Remaining = netWeightG - usedG. */
  usedG: number;
  /** Empty spool weight, grams — enables re-weighing. */
  tareWeightG: number | null;
  /** Price paid for the spool, for cost per print. */
  price: number | null;
  /** Alert when remaining drops below this, grams. 0 = off. */
  lowAlertG: number;
  notes: string;
  createdAt: number;
  lastUsedAt: number | null;
  archived: boolean;
  /**
   * Refills. The physical spool (id → QR label, tare weight) stays; each new coil is a
   * "fill". The fields above describe the CURRENT fill; `fills` keeps the finished ones,
   * oldest first, so the history of how many coils went through this spool survives.
   */
  fillNo: number;
  fillStartedAt: number;
  fills: SpoolFill[];
  /** A spool that takes refill coils. Only these can be refilled. */
  refillable: boolean;
  /**
   * Spare, unopened rolls of this same filament. One entry stands for all of them (no
   * duplicate entries in the list); "Next roll" / a refill from stock takes one off.
   */
  stock: number;
  /** Where to buy this filament again (http/https). Empty = none. */
  buyUrl: string;
}

/** One finished fill of a refillable spool. */
export interface SpoolFill {
  fillNo: number;
  name: string;
  brand: string;
  material: string;
  color: string;
  colorName?: string;
  netWeightG: number;
  usedG: number;
  price: number | null;
  startedAt: number;
  endedAt: number;
}

export interface UsageEntry {
  spoolId: string | null;
  trayKey: string;
  grams: number;
  /** Which fill of that spool was used (refills). Absent in records from before refills. */
  fillNo?: number;
}

export interface UsageRecord {
  id: string;
  at: number;
  filename: string;
  outcome: 'completed' | 'failed';
  /** Slicer estimate for the file, grams, when known. */
  estimateG: number | null;
  /** Per slot, after reconciliation. spoolId null = no spool was assigned. */
  entries: UsageEntry[];
}

interface CurrentPrint {
  filename: string;
  startedAt: number;
  /** extruded mm already charged, per tray key */
  countedMm: Record<string, number>;
  /** grams charged this print, per tray key (and the spool it went to) */
  charged: Record<string, { spoolId: string | null; grams: number }>;
  insufficientWarned: boolean;
}

interface Persisted {
  spools: Spool[];
  /** Colour names learned from spools — beyond the built-in list (filament-colors.ts). */
  colors: NamedColor[];
  assignments: Record<string, string>;
  history: UsageRecord[];
  currentPrint: CurrentPrint | null;
}

/** What the AMS link did on its own, for a toast in the browser. */
export interface AmsEvent {
  kind: 'unloaded' | 'auto_assigned' | 'needs_spool';
  trayKey: string;
  spool?: Spool;
  /** needs_spool: what the printer reports in the slot */
  printerType?: string;
  printerColor?: string;
  /** needs_spool: ids of spools that would fit */
  candidates?: string[];
}

interface TrayView {
  loaded: boolean;
  type: string;
  color: string;
}

/** Filament type match: the spool's first word against the printer's type ("PLA Silk" ~ "PLA"). */
export function typeMatches(spoolMaterial: string, printerType: string): boolean {
  const a = spoolMaterial
    .trim()
    .toUpperCase()
    .split(/[\s+-]/)[0];
  const b = printerType
    .trim()
    .toUpperCase()
    .split(/[\s+-]/)[0];
  return !!a && a === b;
}

/** Colour distance in RGB (0 … ~441). */
export function colorDistance(a: string, b: string): number {
  const p = (h: string) => {
    const x = h.replace('#', '');
    return [0, 2, 4].map((i) => Number.parseInt(x.slice(i, i + 2), 16));
  };
  if (!/^#?[0-9a-f]{6}$/i.test(a) || !/^#?[0-9a-f]{6}$/i.test(b)) return Number.POSITIVE_INFINITY;
  const [x, y] = [p(a), p(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

const COLOR_MATCH = 60;

export interface SpoolAlert {
  kind: 'low' | 'empty' | 'insufficient';
  /** null for a multi-filament job checked against the whole AMS. */
  spool: Spool | null;
  remainingG: number;
  neededG?: number;
  trayKey?: string;
}

const HISTORY_LIMIT = 500;
const MAX_SPOOLS = 500;

// ── Pure helpers (exported for tests) ──────────────────────────────────

/** Grams of filament in `mm` of length. */
export function mmToGrams(mm: number, diameterMm: number, density: number): number {
  const radiusCm = diameterMm / 20;
  return (mm / 10) * Math.PI * radiusCm * radiusCm * density;
}

export function remainingG(s: Spool): number {
  return Math.max(0, s.netWeightG - s.usedG);
}

/** Scale factor to bring a measured total to the slicer's, or 1 when it looks wrong. */
export function reconcileFactor(measuredG: number, estimateG: number | null): number {
  if (!estimateG || estimateG <= 0 || measuredG <= 0) return 1;
  const f = estimateG / measuredG;
  // A wildly different figure means something else is off (a resumed print, a
  // mid-print restart before this existed) — keep the measurement rather than guess.
  return f >= 0.5 && f <= 2 ? f : 1;
}

/** Density for a material name: exact, then its first word ("PLA Silk" → PLA), then PLA. */
export function densityFor(material: string): number {
  const m = material.toUpperCase();
  return MATERIAL_DENSITY[m] ?? MATERIAL_DENSITY[m.split(/[\s+]/)[0]] ?? MATERIAL_DENSITY.PLA;
}

function str(v: unknown, max: number, fallback = ''): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : fallback;
}
function num(v: unknown, min: number, max: number): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined;
}

/** Validate and merge spool fields from an untrusted body onto `base`. */
export function applySpoolFields(base: Spool, body: Record<string, unknown>): Spool | string {
  const next = { ...base };
  if ('name' in body) next.name = str(body.name, 80);
  if ('brand' in body) next.brand = str(body.brand, 60);
  // The printer's filament name (e.g. "PLA", "PETG", "PLA Silk"), as in filament-editor.ts.
  if ('material' in body) next.material = str(body.material, 32) || 'PLA';
  if ('color' in body) {
    const c = str(body.color, 9);
    if (!/^#[0-9a-fA-F]{6}$/.test(c)) return 'color must be #rrggbb';
    next.color = c.toLowerCase();
  }
  if ('colorName' in body) next.colorName = str(body.colorName, 40);
  if ('notes' in body) next.notes = str(body.notes, 500);
  if ('buyUrl' in body) {
    const u = str(body.buyUrl, 500);
    if (u) {
      // http(s) only: this is opened in the browser and put in Discord messages.
      let parsed: URL;
      try {
        parsed = new URL(u);
      } catch {
        return 'buyUrl must be a full web address (https://…)';
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
        return 'buyUrl must start with https://';
      next.buyUrl = parsed.href;
    } else {
      next.buyUrl = '';
    }
  }
  if ('stock' in body) {
    const n = body.stock;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 999) {
      return 'stock must be a whole number 0–999';
    }
    next.stock = n;
  }
  if ('refillable' in body) {
    if (typeof body.refillable !== 'boolean') return 'refillable must be true or false';
    next.refillable = body.refillable;
  }
  for (const [key, min, max] of [
    ['diameterMm', 1, 3.5],
    ['densityGcm3', 0.5, 3],
    ['netWeightG', 1, 10_000],
    ['lowAlertG', 0, 10_000],
  ] as const) {
    if (key in body) {
      const v = num(body[key], min, max);
      if (v === undefined) return `${key} must be a number between ${min} and ${max}`;
      next[key] = v;
    }
  }
  for (const key of ['tareWeightG', 'price'] as const) {
    if (key in body) {
      if (body[key] === null || body[key] === '') next[key] = null;
      else {
        const v = num(body[key], 0, 100_000);
        if (v === undefined) return `${key} must be a positive number or null`;
        next[key] = v;
      }
    }
  }
  if (!next.name) next.name = `${next.brand ? `${next.brand} ` : ''}${next.material}`.trim();
  return next;
}

function newSpool(now: number): Spool {
  return {
    id: randomBytes(5).toString('hex'),
    name: '',
    brand: '',
    material: 'PLA',
    color: '#cccccc',
    colorName: '',
    diameterMm: 1.75,
    densityGcm3: MATERIAL_DENSITY.PLA,
    netWeightG: 1000,
    usedG: 0,
    tareWeightG: null,
    price: null,
    lowAlertG: 100,
    notes: '',
    createdAt: now,
    lastUsedAt: null,
    archived: false,
    fillNo: 1,
    fillStartedAt: now,
    fills: [],
    refillable: false,
    stock: 0,
    buyUrl: '',
  };
}

/** Bring a stored spool up to date: spools from before refills become their own fill #1. */
export function migrateSpool(s: Spool): Spool {
  if (typeof s.fillNo !== 'number' || s.fillNo < 1) s.fillNo = 1;
  if (typeof s.fillStartedAt !== 'number') s.fillStartedAt = s.createdAt ?? Date.now();
  if (!Array.isArray(s.fills)) s.fills = [];
  // Before the flag existed any spool could be refilled; one that was is refillable.
  if (typeof s.refillable !== 'boolean') s.refillable = s.fills.length > 0;
  if (typeof s.stock !== 'number' || s.stock < 0) s.stock = 0;
  if (typeof s.buyUrl !== 'string') s.buyUrl = '';
  if (typeof s.colorName !== 'string') s.colorName = '';
  return s;
}

export const MAX_BATCH = 50;

/**
 * Close the current fill into `fills` and start a new one from `body` (fields not given
 * are kept from the previous fill). Returns the error message on bad input.
 */
export function refillSpool(
  spool: Spool,
  body: Record<string, unknown>,
  now: number,
): Spool | string {
  const next = applySpoolFields(spool, body);
  if (typeof next === 'string') return next;
  const finished: SpoolFill = {
    fillNo: spool.fillNo,
    name: spool.name,
    brand: spool.brand,
    material: spool.material,
    color: spool.color,
    colorName: spool.colorName,
    netWeightG: spool.netWeightG,
    usedG: Math.round(Math.min(spool.usedG, spool.netWeightG) * 100) / 100,
    price: spool.price,
    startedAt: spool.fillStartedAt,
    endedAt: now,
  };
  if (typeof body.material === 'string' && !('densityGcm3' in body)) {
    next.densityGcm3 = densityFor(body.material);
  }
  return {
    ...next,
    fills: [...spool.fills, finished],
    fillNo: spool.fillNo + 1,
    fillStartedAt: now,
    usedG: 0,
    archived: false,
  };
}

// ── The manager ────────────────────────────────────────────────────────

export class SpoolManager extends EventEmitter {
  private data: Persisted = {
    spools: [],
    colors: [],
    assignments: {},
    history: [],
    currentPrint: null,
  };
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Last seen state of each Canvas slot; null until the first canvas report (baseline). */
  private trays: Map<string, TrayView> | null = null;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private store: StateStore,
    private path: string,
    private now: () => number = Date.now,
  ) {
    super();
    this.load();
    store.on('filament_usage', (u: FilamentUsage[]) => this.onUsage(u));
    store.on('print_event', (e: PrintEvent) => this.onPrintEvent(e));
    store.on('file_detail', () => this.checkSufficient());
    store.on('canvas', () => this.onCanvas());
    store.on('printer_switched', () => {
      this.trays = null;
    });
  }

  // ── persistence ──
  private load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf-8')) as Partial<Persisted>;
      this.data = {
        spools: Array.isArray(raw.spools) ? raw.spools.map(migrateSpool) : [],
        colors: Array.isArray(raw.colors)
          ? raw.colors.filter(
              (c): c is NamedColor =>
                !!c && typeof c.name === 'string' && /^#[0-9a-f]{6}$/.test(String(c.hex)),
            )
          : [],
        assignments: raw.assignments && typeof raw.assignments === 'object' ? raw.assignments : {},
        history: Array.isArray(raw.history) ? raw.history : [],
        currentPrint: raw.currentPrint ?? null,
      };
      // The external holder used to be a slot; it no longer is.
      delete this.data.assignments.mono;
    } catch {
      /* first run */
    }
  }

  private saveNow(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      renameSync(tmp, this.path);
    } catch (err) {
      log.warn(`Could not save spools: ${(err as Error).message}`);
    }
  }

  /** Usage ticks arrive every few seconds while printing; write at most every 30 s. */
  private saveSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.saveNow(), 30_000);
    this.saveTimer.unref?.();
  }

  /** Coalesce change notifications (the WS broadcast) to one per 2 s. */
  private changed(immediate = false): void {
    if (immediate) {
      if (this.changeTimer) clearTimeout(this.changeTimer);
      this.changeTimer = null;
      this.emit('change', this.snapshot());
      return;
    }
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      this.emit('change', this.snapshot());
    }, 2000);
    this.changeTimer.unref?.();
  }

  stop(): void {
    this.saveNow();
  }

  snapshot() {
    return {
      spools: this.data.spools,
      colors: mergeColors(this.data.colors),
      assignments: this.data.assignments,
      history: this.data.history.slice(0, 100),
      currentPrint: this.data.currentPrint
        ? {
            filename: this.data.currentPrint.filename,
            startedAt: this.data.currentPrint.startedAt,
            charged: this.data.currentPrint.charged,
            estimateG: this.store.fileFilamentGrams,
          }
        : null,
    };
  }

  /** Remember a colour name typed on a spool that no list knows yet. */
  private learnColor(s: Spool): void {
    const name = s.colorName.trim();
    if (!name || findColorByName(mergeColors(this.data.colors), name)) return;
    if (this.data.colors.length >= MAX_LEARNED_COLORS) return;
    this.data.colors.push({ name, hex: s.color });
    log.info(`Learned filament colour "${name}" (${s.color})`);
  }

  private spool(id: string | undefined | null): Spool | undefined {
    return id ? this.data.spools.find((s) => s.id === id) : undefined;
  }

  // ── AMS link ──

  /** The spool that fits what the printer reports in a slot, if exactly one does. */
  private matchesFor(view: TrayView, exceptSlot: string): Spool[] {
    const taken = new Set(
      Object.entries(this.data.assignments)
        .filter(([k]) => k !== exceptSlot)
        .map(([, v]) => v),
    );
    return this.data.spools.filter(
      (s) =>
        !s.archived &&
        !taken.has(s.id) &&
        remainingG(s) > 0 &&
        typeMatches(s.material, view.type) &&
        colorDistance(s.color, view.color) <= COLOR_MATCH,
    );
  }

  private fits(spool: Spool, view: TrayView): boolean {
    return (
      typeMatches(spool.material, view.type) &&
      colorDistance(spool.color, view.color) <= COLOR_MATCH
    );
  }

  /**
   * Follow the AMS. The first report is only a baseline. After that, per slot:
   * - emptied → the spool there is unloaded;
   * - filament inserted, or its type/colour changed (printer screen, an Elegoo RFID tag)
   *   → keep the spool if it still fits; otherwise auto-assign the one free spool that
   *   fits, or ask the user to pick.
   * A Load from this app writes the spool's own type/colour, so it always "still fits".
   */
  private onCanvas(): void {
    const c = this.store.canvas;
    if (!c?.canvas_list) return;
    const next = new Map<string, TrayView>();
    for (const unit of c.canvas_list) {
      for (const t of unit.tray_list ?? []) {
        next.set(`canvas_${unit.canvas_id}_tray_${t.tray_id}`, {
          loaded: t.status !== 0,
          type: t.filament_type || '',
          color: t.filament_color ? `#${t.filament_color.replace('#', '')}` : '',
        });
      }
    }
    const prev = this.trays;
    this.trays = next;
    if (!prev) return;

    let changed = false;
    for (const [key, view] of next) {
      const before = prev.get(key);
      if (!before) continue;
      const assigned = this.spool(this.data.assignments[key]);
      if (before.loaded && !view.loaded) {
        if (assigned) {
          delete this.data.assignments[key];
          changed = true;
          log.info(`AMS ${key} emptied — ${assigned.name} unloaded`);
          this.emit('ams', { kind: 'unloaded', trayKey: key, spool: assigned } satisfies AmsEvent);
        }
        continue;
      }
      const inserted = !before.loaded && view.loaded;
      const edited =
        view.loaded &&
        (before.type !== view.type || before.color.toLowerCase() !== view.color.toLowerCase());
      if (!inserted && !edited) continue;
      if (assigned && this.fits(assigned, view)) continue;
      if (assigned) {
        delete this.data.assignments[key];
        changed = true;
      }
      if (!view.type) continue;
      const matches = this.matchesFor(view, key);
      if (matches.length === 1) {
        this.data.assignments[key] = matches[0].id;
        changed = true;
        log.info(`AMS ${key}: ${view.type} ${view.color} → ${matches[0].name} (auto)`);
        this.emit('ams', {
          kind: 'auto_assigned',
          trayKey: key,
          spool: matches[0],
        } satisfies AmsEvent);
      } else {
        this.emit('ams', {
          kind: 'needs_spool',
          trayKey: key,
          printerType: view.type,
          printerColor: view.color,
          candidates: matches.map((m) => m.id),
        } satisfies AmsEvent);
      }
    }
    if (changed) {
      this.saveNow();
      this.changed(true);
    }
  }

  // ── usage accounting ──
  private ensureCurrentPrint(): CurrentPrint {
    if (!this.data.currentPrint) {
      this.data.currentPrint = {
        filename: this.store.status?.print_status?.filename || '',
        startedAt: this.now(),
        countedMm: {},
        charged: {},
        insufficientWarned: false,
      };
    }
    return this.data.currentPrint;
  }

  private onUsage(usage: FilamentUsage[]): void {
    if (!usage.length) return; // cleared at print start; the next ticks start from 0
    const cp = this.ensureCurrentPrint();
    let any = false;
    for (const u of usage) {
      const counted = cp.countedMm[u.trayKey] ?? 0;
      // Below what we counted = the store's per-print counter restarted.
      const deltaMm = u.extruded_mm >= counted ? u.extruded_mm - counted : u.extruded_mm;
      cp.countedMm[u.trayKey] = u.extruded_mm;
      if (deltaMm <= 0) continue;
      this.charge(cp, u.trayKey, deltaMm);
      any = true;
    }
    if (any) {
      this.saveSoon();
      this.changed();
    }
  }

  private charge(cp: CurrentPrint, trayKey: string, mm: number): void {
    const spoolId = this.data.assignments[trayKey] ?? null;
    const spool = this.spool(spoolId);
    const grams = spool
      ? mmToGrams(mm, spool.diameterMm, spool.densityGcm3)
      : mmToGrams(mm, 1.75, MATERIAL_DENSITY.PLA);
    const entry = cp.charged[trayKey] ?? { spoolId, grams: 0 };
    // A spool swapped mid-print: book what went before to the old one, start fresh.
    if (entry.spoolId !== spoolId) {
      cp.charged[`${trayKey}#${entry.spoolId ?? 'none'}`] = { ...entry };
      entry.spoolId = spoolId;
      entry.grams = 0;
    }
    entry.grams += grams;
    cp.charged[trayKey] = entry;
    if (spool) this.use(spool, grams, trayKey);
  }

  /** Charge (or, negative, refund) grams to a spool and raise threshold alerts. */
  private use(spool: Spool, grams: number, trayKey?: string): void {
    const before = remainingG(spool);
    spool.usedG = Math.max(0, spool.usedG + grams);
    spool.lastUsedAt = this.now();
    const after = remainingG(spool);
    if (before > 0 && after <= 0) {
      this.emit('alert', { kind: 'empty', spool, remainingG: 0, trayKey } satisfies SpoolAlert);
    } else if (spool.lowAlertG > 0 && before > spool.lowAlertG && after <= spool.lowAlertG) {
      this.emit('alert', { kind: 'low', spool, remainingG: after, trayKey } satisfies SpoolAlert);
    }
  }

  private onPrintEvent(e: PrintEvent): void {
    if (e.type === 'print_started' && !e.resumed) {
      this.data.currentPrint = {
        filename: e.filename,
        startedAt: this.now(),
        countedMm: {},
        charged: {},
        insufficientWarned: false,
      };
      this.saveNow();
      this.changed(true);
      return;
    }
    if (e.type === 'print_completed' || e.type === 'print_failed') {
      this.finishPrint(e.type === 'print_completed' ? 'completed' : 'failed', e.filename);
    }
  }

  private finishPrint(outcome: 'completed' | 'failed', filename: string): void {
    const cp = this.data.currentPrint;
    if (!cp) return;
    const entries = Object.entries(cp.charged).map(([key, v]) => ({
      trayKey: key.split('#')[0],
      spoolId: v.spoolId,
      grams: v.grams,
      fillNo: this.spool(v.spoolId)?.fillNo,
    }));
    const measured = entries.reduce((a, e) => a + e.grams, 0);
    const estimate = this.store.fileFilamentGrams;
    if (outcome === 'completed') {
      const f = reconcileFactor(measured, estimate);
      if (f !== 1) {
        for (const e of entries) {
          const delta = e.grams * (f - 1);
          const spool = this.spool(e.spoolId);
          if (spool) this.use(spool, delta, e.trayKey);
          e.grams += delta;
        }
        log.info(
          `Reconciled ${filename}: measured ${measured.toFixed(1)} g → slicer ${estimate?.toFixed(1)} g`,
        );
      }
    }
    if (entries.length) {
      this.data.history.unshift({
        id: randomBytes(5).toString('hex'),
        at: this.now(),
        filename: filename || cp.filename,
        outcome,
        estimateG: estimate ?? null,
        entries: entries.map((e) => ({ ...e, grams: Math.round(e.grams * 100) / 100 })),
      });
      this.data.history.length = Math.min(this.data.history.length, HISTORY_LIMIT);
    }
    this.data.currentPrint = null;
    this.saveNow();
    this.changed(true);
  }

  /**
   * At print start, once the file's estimate is known: is there enough filament?
   * Single-filament job → the spool in the active slot. Multi-filament → the estimate is
   * a total, so compare it with everything loaded in the AMS.
   */
  private checkSufficient(): void {
    const cp = this.data.currentPrint;
    const need = this.store.fileFilamentGrams;
    if (!cp || cp.insufficientWarned || !need) return;
    if (this.store.status?.machine_status?.status !== 2) return;
    const already = Object.values(cp.charged).reduce((a, c) => a + c.grams, 0);
    const shortfall = (left: number) => left < need - already;

    if ((this.store.fileColorCount ?? 1) > 1) {
      const loaded = Object.entries(this.data.assignments)
        .filter(([k]) => k.startsWith('canvas_'))
        .map(([, id]) => this.spool(id))
        .filter((x): x is Spool => !!x);
      if (!loaded.length) return;
      const left = loaded.reduce((a, x) => a + remainingG(x), 0);
      if (shortfall(left)) {
        cp.insufficientWarned = true;
        this.emit('alert', {
          kind: 'insufficient',
          spool: null,
          remainingG: left,
          neededG: need - already,
        } satisfies SpoolAlert);
      }
      return;
    }
    const trayKey = this.activeTrayKey();
    const spool = this.spool(trayKey ? this.data.assignments[trayKey] : null);
    if (!spool) return;
    const left = remainingG(spool);
    if (shortfall(left)) {
      cp.insufficientWarned = true;
      this.emit('alert', {
        kind: 'insufficient',
        spool,
        remainingG: left,
        neededG: need - already,
        trayKey: trayKey!,
      } satisfies SpoolAlert);
    }
  }

  private activeTrayKey(): string | null {
    const c = this.store.canvas;
    if (c?.canvas_list?.length && c.active_tray_id >= 0) {
      return `canvas_${c.active_canvas_id}_tray_${c.active_tray_id}`;
    }
    return null;
  }

  // ── HTTP ──
  handleApi(req: IncomingMessage, res: ServerResponse): boolean {
    const path = (req.url || '').split('?')[0];
    if (!path.startsWith('/api/spools')) return false;

    if (path === '/api/spools' && req.method === 'GET') {
      json(res, 200, this.snapshot());
      return true;
    }
    // Full usage history (up to HISTORY_LIMIT) for the statistics tab; the live snapshot
    // only carries the latest 100 to keep its WebSocket broadcasts small.
    if (path === '/api/spools/history' && req.method === 'GET') {
      json(res, 200, { history: this.data.history });
      return true;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'Method not allowed' });
      return true;
    }

    readJson(req, res, (body) => {
      const done = (status: number, payload: unknown) => {
        if (status < 300) {
          const p = payload as { spool?: Spool } | null;
          if (p?.spool) this.learnColor(p.spool);
          this.saveNow();
          this.changed(true);
        }
        json(res, status, payload);
      };

      if (path === '/api/spools') {
        // `quantity`: add several identical spools at once (e.g. 5× PLA Basic Grey), each
        // with its own id and therefore its own QR label.
        const qty = body.quantity === undefined ? 1 : num(body.quantity, 1, MAX_BATCH);
        if (qty === undefined || !Number.isInteger(qty)) {
          return json(res, 400, { error: `quantity must be a whole number 1–${MAX_BATCH}` });
        }
        if (this.data.spools.length + qty > MAX_SPOOLS)
          return done(409, { error: 'Too many spools' });
        const created: Spool[] = [];
        for (let i = 0; i < qty; i++) {
          const base = newSpool(this.now());
          if (typeof body.material === 'string' && !('densityGcm3' in body)) {
            base.densityGcm3 = densityFor(body.material);
          }
          const s = applySpoolFields(base, body);
          if (typeof s === 'string') return json(res, 400, { error: s });
          created.push(s);
        }
        this.data.spools.push(...created);
        log.info(`Spool${qty > 1 ? `s added: ${qty}×` : ' added:'} ${created[0].name}`);
        return done(201, { spool: created[0], spools: created });
      }

      if (path === '/api/spools/assign') {
        const trayKey = typeof body.trayKey === 'string' ? body.trayKey : '';
        // AMS (Canvas) slots only — the external spool holder is not tracked.
        if (!/^canvas_\d+_tray_\d+$/.test(trayKey)) {
          return json(res, 400, { error: 'Invalid trayKey' });
        }
        const spoolId = body.spoolId;
        if (spoolId === null || spoolId === '') {
          delete this.data.assignments[trayKey];
          return done(200, { ok: true });
        }
        const s = this.spool(typeof spoolId === 'string' ? spoolId : null);
        if (!s || s.archived) return json(res, 404, { error: 'No such spool' });
        // A spool is in one slot at a time.
        for (const [k, v] of Object.entries(this.data.assignments)) {
          if (v === s.id) delete this.data.assignments[k];
        }
        this.data.assignments[trayKey] = s.id;
        return done(200, { ok: true });
      }

      const m =
        /^\/api\/spools\/([a-f0-9]{10})(?:\/(weigh|remaining|archive|delete|refill|merge))?$/.exec(
          path,
        );
      const spool = m ? this.spool(m[1]) : undefined;
      if (!m || !spool) return json(res, 404, { error: 'No such spool' });

      switch (m[2]) {
        case undefined: {
          const next = applySpoolFields(spool, body);
          if (typeof next === 'string') return json(res, 400, { error: next });
          Object.assign(spool, next);
          return done(200, { spool });
        }
        case 'weigh': {
          const gross = num(body.grossWeightG, 0, 20_000);
          if (gross === undefined) return json(res, 400, { error: 'grossWeightG required' });
          const tare = num(body.tareWeightG, 0, 5_000) ?? spool.tareWeightG;
          if (tare == null) return json(res, 400, { error: 'Set the empty spool weight first' });
          spool.tareWeightG = tare;
          spool.usedG = Math.max(0, spool.netWeightG - Math.max(0, gross - tare));
          return done(200, { spool });
        }
        case 'remaining': {
          const r = num(body.remainingG, 0, spool.netWeightG);
          if (r === undefined)
            return json(res, 400, { error: `remainingG must be 0–${spool.netWeightG}` });
          spool.usedG = spool.netWeightG - r;
          return done(200, { spool });
        }
        case 'archive': {
          spool.archived = body.archived !== false;
          if (spool.archived) {
            for (const [k, v] of Object.entries(this.data.assignments)) {
              if (v === spool.id) delete this.data.assignments[k];
            }
          }
          return done(200, { spool });
        }
        case 'refill': {
          // From stock: a new roll of the same filament replaces the empty one — any spool.
          // Otherwise only a refillable spool takes a refill coil.
          const fromStock = body.fromStock === true;
          if (fromStock && spool.stock < 1)
            return json(res, 409, { error: 'No rolls left in stock' });
          if (!fromStock && !spool.refillable) {
            return json(res, 409, { error: 'This spool is not marked as refillable' });
          }
          const { fromStock: _f, ...fields } = body;
          const next = refillSpool(spool, fields, this.now());
          if (typeof next === 'string') return json(res, 400, { error: next });
          if (fromStock) next.stock = spool.stock - 1;
          Object.assign(spool, next);
          log.info(`Spool refilled: ${spool.name} (fill #${spool.fillNo})`);
          return done(200, { spool });
        }
        case 'merge': {
          // Fold identical, untouched duplicates into this entry's stock (keeps the list
          // clean). Untouched = never used, never refilled, not in a slot — nothing of
          // their history is lost by removing them.
          const ids = Array.isArray(body.ids)
            ? body.ids.filter((x): x is string => typeof x === 'string')
            : [];
          const assigned = new Set(Object.values(this.data.assignments));
          const same = (o: Spool) =>
            o.id !== spool.id &&
            !o.archived &&
            o.name.toLowerCase() === spool.name.toLowerCase() &&
            o.brand.toLowerCase() === spool.brand.toLowerCase() &&
            o.material === spool.material &&
            o.color === spool.color &&
            o.netWeightG === spool.netWeightG;
          const merged: string[] = [];
          for (const id of ids) {
            const o = this.spool(id);
            if (!o || !same(o) || o.usedG > 0 || o.fills.length || assigned.has(o.id)) continue;
            spool.stock += 1 + o.stock;
            merged.push(o.id);
          }
          if (!merged.length) {
            return json(res, 409, {
              error: 'Nothing to merge (only unused, unassigned identical spools)',
            });
          }
          this.data.spools = this.data.spools.filter((o) => !merged.includes(o.id));
          log.info(`Merged ${merged.length} spool(s) into ${spool.name} — ${spool.stock} in stock`);
          return done(200, { spool, merged });
        }
        case 'delete': {
          this.data.spools = this.data.spools.filter((s) => s.id !== spool.id);
          for (const [k, v] of Object.entries(this.data.assignments)) {
            if (v === spool.id) delete this.data.assignments[k];
          }
          return done(200, { ok: true });
        }
      }
      return json(res, 404, { error: 'Not found' });
    });
    return true;
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(
  req: IncomingMessage,
  res: ServerResponse,
  handle: (b: Record<string, unknown>) => void,
): void {
  let raw = '';
  let tooBig = false;
  req.on('data', (c: Buffer) => {
    raw += c.toString('utf-8');
    if (raw.length > 16_384) tooBig = true;
  });
  req.on('end', () => {
    if (tooBig) return json(res, 413, { error: 'Body too large' });
    let parsed: unknown;
    try {
      parsed = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      return json(res, 400, { error: 'Invalid JSON' });
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return json(res, 400, { error: 'Expected an object' });
    }
    handle(parsed as Record<string, unknown>);
  });
}
