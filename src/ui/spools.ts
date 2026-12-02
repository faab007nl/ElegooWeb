/**
 * Filament tab — spool inventory, what is loaded where, usage per print, QR labels and
 * scanning. The data lives in the service (`src/server/spool-manager.ts`); this module
 * renders it and calls `/api/spools`.
 *
 * QR flow (replaces Elegoo's RFID): every spool gets a label whose QR code is the URL
 * `<origin>/spool/<id>`. Scanning it with a phone's camera opens the dashboard on that
 * spool (through /login when authentication is on) with Load / Unload. Load records the
 * spool in a slot and, for a Canvas slot, writes its material and colour to the printer
 * (method 2003, the same as the slot editor) — no motors move. The Filament tab also has
 * an in-app scanner where the browser supports it (BarcodeDetector + camera, https only).
 *
 * Layout rule (AGENTS.md): the list re-renders wholesale, so its controls live in the
 * static `#spool-controls` sibling and modals are separate elements.
 */

import QRCode from 'qrcode';
import type { CommandSender } from '../ws-client';
import type { PrinterState } from '../printer-state';
import { $, escapeHtml, escapeAttr, fetchTimeout } from './helpers';
import { toast } from './toast';
import { createFocusTrap } from './focus-trap';
import { confirmDialog } from './confirm-dialog';
import { filamentNames, openFilamentEditor, writeTrayFilament } from './filament-editor';
import { BUILTIN_COLORS, findColorByName, type NamedColor, nameForHex } from '../filament-colors';
import { switchToTab } from './settings';
import { getListSelect, loadUISettings, saveListSelect, saveUISettings } from './ui-settings';
import { type SpoolCalcResult, setSpoolCalcParams } from './spool-calc';
import { renderSpoolStats } from './spool-stats';

export interface Spool {
  id: string;
  name: string;
  brand: string;
  material: string;
  color: string;
  /** What the colour is called ("Galaxy Black"); empty = not named. */
  colorName: string;
  diameterMm: number;
  densityGcm3: number;
  netWeightG: number;
  usedG: number;
  tareWeightG: number | null;
  price: number | null;
  lowAlertG: number;
  notes: string;
  createdAt: number;
  lastUsedAt: number | null;
  archived: boolean;
  /** Refills: the current fill's number, when it started, and the finished fills. */
  fillNo: number;
  fillStartedAt: number;
  fills: SpoolFill[];
  /** Takes refill coils — only these show Refill. */
  refillable: boolean;
  /** Spare unopened rolls of this same filament. */
  stock: number;
  /** Shop link to buy this filament again. */
  buyUrl: string;
}

interface SpoolFill {
  fillNo: number;
  name: string;
  brand: string;
  material: string;
  color: string;
  netWeightG: number;
  usedG: number;
  price: number | null;
  startedAt: number;
  endedAt: number;
}

interface UsageRecord {
  id: string;
  at: number;
  filename: string;
  outcome: 'completed' | 'failed';
  estimateG: number | null;
  entries: { spoolId: string | null; trayKey: string; grams: number; fillNo?: number }[];
}

interface Snapshot {
  spools: Spool[];
  /** Built-in colour names plus the ones learned from spools (filament-colors.ts). */
  colors?: NamedColor[];
  assignments: Record<string, string>;
  history: UsageRecord[];
  currentPrint: {
    filename: string;
    startedAt: number;
    charged: Record<string, { spoolId: string | null; grams: number }>;
    estimateG: number | null;
  } | null;
}

interface Slot {
  key: string;
  label: string;
  canvasId: number | null;
  trayId: number | null;
  printerType: string;
  printerColor: string;
  empty: boolean;
}

let snap: Snapshot = { spools: [], assignments: {}, history: [], currentPrint: null };
let client: CommandSender | null = null;
let lastState: PrinterState | null = null;
let showArchived = false;
let filterText = '';
/** Spool list sort key and material filter — remembered in ui-settings. */
let sortKey = getListSelect('spools-sort') ?? 'remaining';
let materialFilter = getListSelect('spools-material') ?? '';

const SORTS: { key: string; label: string }[] = [
  { key: 'remaining', label: 'Least left first' },
  { key: 'remaining-desc', label: 'Most left first' },
  { key: 'material', label: 'Type (material)' },
  { key: 'brand', label: 'Brand' },
  { key: 'color', label: 'Colour' },
  { key: 'name', label: 'Name' },
  { key: 'recent', label: 'Recently used' },
  { key: 'newest', label: 'Newest first' },
  { key: 'fills', label: 'Most refilled' },
];

/** Hue, then lightness — so greys sit together and colours run round the wheel. */
function colorKey(hex: string): number {
  const [r, g2, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g2, b);
  const min = Math.min(r, g2, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d < 0.08) return 1000 + l; // greys / black / white after the colours, dark → light
  let h = max === r ? ((g2 - b) / d) % 6 : max === g2 ? (b - r) / d + 2 : (r - g2) / d + 4;
  h = (h * 60 + 360) % 360;
  return h + l / 10;
}

const byText = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });

function compareSpools(a: Spool, b: Spool): number {
  switch (sortKey) {
    case 'remaining-desc':
      return remaining(b) - remaining(a);
    case 'material':
      return byText(a.material, b.material) || byText(a.name, b.name);
    case 'brand':
      return byText(a.brand || '~', b.brand || '~') || byText(a.name, b.name);
    case 'color':
      return colorKey(a.color) - colorKey(b.color);
    case 'name':
      return byText(a.name, b.name);
    case 'recent':
      return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0);
    case 'newest':
      return b.createdAt - a.createdAt;
    case 'fills':
      return b.fillNo - a.fillNo || remaining(a) - remaining(b);
    default:
      return remaining(a) - remaining(b);
  }
}

/** Keep the material dropdown's options in step with the inventory, without rebuilding it. */
/** The type buttons ("All", PLA, PETG, …) with spool counts. Lives in the static
 *  controls row; redrawn only when the types or counts change, so a click never lands
 *  on a button that is being replaced. */
function syncMaterialFilter(): void {
  const row = $('spool-material');
  if (!row) return;
  const visible = snap.spools.filter((s) => showArchived || !s.archived);
  const counts = new Map<string, number>();
  for (const s of visible) counts.set(s.material, (counts.get(s.material) ?? 0) + 1);
  const mats = [...counts.keys()].sort(byText);
  if (materialFilter && !mats.includes(materialFilter)) materialFilter = '';
  const want = `${materialFilter}#${mats.map((m) => `${m}:${counts.get(m)}`).join('|')}`;
  if (row.dataset.state === want) return;
  row.dataset.state = want;
  const chip = (value: string, label: string, n: number) =>
    `<button type="button" class="type-chip${value === materialFilter ? ' active' : ''}" data-material="${escapeAttr(value)}" aria-pressed="${value === materialFilter}">${escapeHtml(label)} <span class="type-chip-n">${n}</span></button>`;
  row.innerHTML =
    mats.length > 1
      ? chip('', 'All', visible.length) + mats.map((m) => chip(m, m, counts.get(m)!)).join('')
      : '';
}
let pendingDeepLink: string | null = null;
let modalEl: HTMLElement | null = null;
let releaseModal: (() => void) | null = null;

// ── helpers ──

export const remaining = (s: Spool): number => Math.max(0, s.netWeightG - s.usedG);

function metersLeft(s: Spool): number {
  const r = s.diameterMm / 20; // cm
  return remaining(s) / (s.densityGcm3 * Math.PI * r * r) / 100;
}

function pct(s: Spool): number {
  return s.netWeightG > 0 ? Math.round((remaining(s) / s.netWeightG) * 100) : 0;
}

function g(n: number): string {
  return n >= 100 ? `${Math.round(n)} g` : `${n.toFixed(1)} g`;
}

function money(n: number): string {
  return n.toFixed(2);
}

function spoolById(id: string | null | undefined): Spool | undefined {
  return id ? snap.spools.find((s) => s.id === id) : undefined;
}

/** The spool assigned to an AMS slot key (`canvas_0_tray_1`), for the canvas card. */
export function spoolForTray(key: string): Spool | undefined {
  return spoolById(snap.assignments[key]);
}

function slotOfSpool(id: string): string | null {
  for (const [k, v] of Object.entries(snap.assignments)) if (v === id) return k;
  return null;
}

function slotLabel(key: string): string {
  const m = /^canvas_(\d+)_tray_(\d+)$/.exec(key);
  if (!m) return 'External spool';
  return Number(m[1]) > 0
    ? `AMS ${Number(m[1]) + 1} · Slot ${Number(m[2]) + 1}`
    : `Slot ${Number(m[2]) + 1}`;
}

function slots(): Slot[] {
  const out: Slot[] = [];
  const c = lastState?.canvas;
  for (const unit of c?.canvas_list ?? []) {
    for (const t of unit.tray_list) {
      const key = `canvas_${unit.canvas_id}_tray_${t.tray_id}`;
      out.push({
        key,
        label: slotLabel(key),
        canvasId: unit.canvas_id,
        trayId: t.tray_id,
        printerType: t.filament_name || t.filament_type || '',
        printerColor: t.filament_color ? `#${t.filament_color.replace('#', '')}` : '',
        empty: t.status === 0,
      });
    }
  }
  return out;
}

function isPrinting(): boolean {
  return lastState?.status?.machine_status?.status === 2;
}

/** Rough colour distance, to flag a slot whose printer colour differs from its spool. */
function colorFar(a: string, b: string): boolean {
  const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  if (!/^#[0-9a-f]{6}$/i.test(a) || !/^#[0-9a-f]{6}$/i.test(b)) return false;
  const [x, y] = [p(a), p(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) > 80;
}

async function api(
  path: string,
  body?: unknown,
): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  try {
    const res = await fetchTimeout(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) toast(String(data.error ?? `Request failed (${res.status})`), 'error');
    return { ok: res.ok, data };
  } catch {
    toast('Network error', 'error');
    return { ok: false, data: {} };
  }
}

// ── state in ──

export function setSpoolsSnapshot(data: unknown): void {
  snap = data as Snapshot;
  renderAll();
  maybeOpenDeepLink();
}

export function updateSpoolsPrinterState(state: PrinterState): void {
  lastState = state;
  // The slot list follows the printer; cheap enough to redo, and only when visible.
  if (!$('tools-tab-content')?.classList.contains('hidden')) renderSlots();
  maybeOpenDeepLink();
}

export function onSpoolAlert(alert: Record<string, unknown>): void {
  const spool = alert.spool as Spool | null;
  const name = spool ? spool.name : 'The AMS';
  if (alert.kind === 'insufficient') {
    toast(
      `Not enough filament: this print needs ~${g(Number(alert.neededG))}, ${name} has ${g(Number(alert.remainingG))} left`,
      'warning',
    );
  } else if (alert.kind === 'empty') toast(`${name} is empty`, 'error');
  else toast(`${name} is running low: ${g(Number(alert.remainingG))} left`, 'warning');
}

export async function loadSpools(): Promise<void> {
  const { ok, data } = await api('/api/spools');
  if (ok) setSpoolsSnapshot(data);
}

// ── rendering ──

function renderAll(): void {
  renderStats();
  statsOnSnapshot();
  renderCalcApply();
  renderSlots();
  renderList();
  renderHistory();
  renderCurrent();
}

function swatch(color: string): string {
  return `<span class="spool-swatch" style="background:${escapeAttr(color || '#555')}"></span>`;
}

function bar(s: Spool): string {
  const p = pct(s);
  const tone =
    remaining(s) <= 0 ? 'empty' : s.lowAlertG > 0 && remaining(s) <= s.lowAlertG ? 'low' : '';
  return `<div class="spool-bar ${tone}"><span style="width:${p}%;background:${escapeAttr(s.color)}"></span></div>`;
}

function renderCurrent(): void {
  const el = $('spool-current');
  if (!el) return;
  const cp = snap.currentPrint;
  if (!cp) {
    el.innerHTML = '';
    el.classList.add('hidden');
    return;
  }
  const used = Object.values(cp.charged).reduce((a, c) => a + c.grams, 0);
  el.classList.remove('hidden');
  el.innerHTML = `<strong>Printing ${escapeHtml(cp.filename || '')}</strong>
    <span>${g(used)} used so far${cp.estimateG ? ` of ~${g(cp.estimateG)} (slicer estimate)` : ''}</span>`;
}

let lastSlotsHtml = '';
let slotsDeferred = false;

/**
 * The slot cards hold <select>s, and this runs on every printer status update (several a
 * second while printing). Replacing the HTML closed an open dropdown under the user's
 * finger. So: only touch the DOM when the cards actually changed, and never while one of
 * the selects has focus — redraw once it loses focus instead.
 */
function renderSlots(): void {
  const el = $('spool-slots');
  if (!el) return;
  const active = snap.spools.filter((s) => !s.archived);
  const html = slots()
    .map((slot) => {
      const sp = spoolById(snap.assignments[slot.key]);
      const options = [`<option value="">— Nothing assigned —</option>`]
        .concat(
          active.map(
            (s) =>
              `<option value="${escapeAttr(s.id)}" ${sp?.id === s.id ? 'selected' : ''}>${escapeHtml(s.name)} · ${g(remaining(s))}</option>`,
          ),
        )
        .join('');
      let warn = '';
      if (sp && slot.canvasId !== null && !slot.empty) {
        const typeOff =
          slot.printerType &&
          !slot.printerType.toUpperCase().startsWith(sp.material.split(' ')[0].toUpperCase());
        if (typeOff || colorFar(sp.color, slot.printerColor)) {
          warn = `<div class="slot-warn">The printer reports ${escapeHtml(slot.printerType || 'another filament')} here.
            <button class="btn btn-sm btn-ghost" data-write="${escapeAttr(slot.key)}">Write spool to slot</button></div>`;
        }
      }
      return `<div class="slot-card${slot.empty ? ' slot-empty' : ''}${isPendingPick(slot.key) ? ' attention' : ''}">
        <div class="slot-head">
          <span class="slot-name">${escapeHtml(slot.label)}</span>
          ${slot.printerType ? `<span class="slot-printer">${swatch(slot.printerColor)}${escapeHtml([slot.printerType, colorNameFor(slot.printerColor)].filter(Boolean).join(' · '))}</span>` : slot.canvasId !== null ? '<span class="slot-printer muted">empty</span>' : ''}
        </div>
        ${sp ? `<div class="slot-spool">${swatch(sp.color)}<span>${escapeHtml(sp.name)}${sp.colorName ? ` <span class="muted">${escapeHtml(sp.colorName)}</span>` : ''}</span><span class="muted">${g(remaining(sp))} · ${pct(sp)}%</span></div>${bar(sp)}` : '<div class="slot-spool muted">No spool assigned</div>'}
        <select class="slot-select" data-slot="${escapeAttr(slot.key)}" aria-label="Spool in ${escapeAttr(slot.label)}">${options}</select>
        ${warn}
      </div>`;
    })
    .join('');
  if (html === lastSlotsHtml) return;
  if (el.contains(document.activeElement) && document.activeElement?.tagName === 'SELECT') {
    if (!slotsDeferred) {
      slotsDeferred = true;
      document.activeElement.addEventListener(
        'blur',
        () => {
          slotsDeferred = false;
          renderSlots();
        },
        { once: true },
      );
    }
    return;
  }
  lastSlotsHtml = html;
  el.innerHTML = html;
}

/** Price of the fill a usage entry came from (refills keep their own price). */
function fillPrice(
  s: Spool | undefined,
  fillNo: number | undefined,
): { price: number | null; net: number } {
  if (!s) return { price: null, net: 0 };
  const old = fillNo && fillNo !== s.fillNo ? s.fills.find((f) => f.fillNo === fillNo) : undefined;
  return old ? { price: old.price, net: old.netWeightG } : { price: s.price, net: s.netWeightG };
}

const fmtDate = (t: number) => new Date(t).toLocaleDateString([], { dateStyle: 'medium' });

/** Totals across the inventory, including finished fills of refillable spools. */
function renderStats(): void {
  const el = $('spool-stats');
  if (!el) return;
  if (!snap.spools.length) {
    el.innerHTML = '';
    return;
  }
  const active = snap.spools.filter((s) => !s.archived);
  const emptyNow = active.filter((s) => remaining(s) <= 0).length;
  const finishedFills = snap.spools.reduce((a, s) => a + s.fills.length, 0);
  // A retired (archived) spool whose last fill was used counts as a used coil too.
  const retired = snap.spools.filter((s) => s.archived && s.usedG > 0).length;
  const usedG = snap.spools.reduce(
    (a, s) => a + s.usedG + s.fills.reduce((b, f) => b + f.usedG, 0),
    0,
  );
  const spent = snap.spools.reduce(
    (a, s) => a + (s.price ?? 0) + s.fills.reduce((b, f) => b + (f.price ?? 0), 0),
    0,
  );
  const leftG = active.reduce((a, s) => a + remaining(s) + s.stock * s.netWeightG, 0);
  const rolls = active.reduce((a, s) => a + 1 + s.stock, 0);
  const stat = (v: string, l: string) =>
    `<div class="spool-stat-tile"><strong>${v}</strong><span>${l}</span></div>`;
  el.innerHTML = [
    stat(
      String(rolls),
      `rolls${rolls !== active.length ? ` (${active.length} types)` : ''}${emptyNow ? ` · ${emptyNow} empty` : ''}`,
    ),
    stat(leftG >= 1000 ? `${(leftG / 1000).toFixed(1)} kg` : g(leftG), 'filament on hand'),
    stat(String(finishedFills + retired), 'coils used up'),
    stat(usedG >= 1000 ? `${(usedG / 1000).toFixed(1)} kg` : g(usedG), 'printed in total'),
    spent > 0 ? stat(money(spent), 'spent on filament') : '',
  ].join('');
}

function renderList(): void {
  const el = $('spool-list');
  if (!el) return;
  const q = filterText.toLowerCase();
  syncMaterialFilter();
  const list = snap.spools
    .filter((s) => showArchived || !s.archived)
    .filter((s) => !materialFilter || s.material === materialFilter)
    .filter(
      (s) =>
        !q || `${s.name} ${s.brand} ${s.material} ${s.colorName ?? ''}`.toLowerCase().includes(q),
    )
    .sort((a, b) => Number(a.archived) - Number(b.archived) || compareSpools(a, b));
  if (!list.length) {
    el.innerHTML = `<div class="file-empty">${snap.spools.length ? 'No spools match.' : 'No spools yet — add your first one.'}</div>`;
    return;
  }
  // Identical entries that could be one entry with rolls in stock.
  const plans = new Map<string, { keep: Spool; merge: Spool[]; size: number }>();
  const live = snap.spools.filter((x) => !x.archived);
  for (const x of live) {
    if ([...plans.values()].some((p) => sameFilament(p.keep, x))) continue;
    const group = live.filter((y) => sameFilament(x, y));
    const plan = group.length > 1 ? mergePlan(group) : null;
    if (plan) plans.set(plan.keep.id, { ...plan, size: group.length });
  }
  const hinted = new Set<string>();
  const mergeHint = (x: Spool): string => {
    const plan = [...plans.values()].find((p) => sameFilament(p.keep, x));
    if (!plan || hinted.has(plan.keep.id)) return '';
    hinted.add(plan.keep.id);
    return `<div class="merge-hint">${swatch(plan.keep.color)}<span class="merge-hint-text">${plan.size} identical entries of <strong>${escapeHtml(plan.keep.name)}</strong> <span class="muted">(${escapeHtml(plan.keep.brand)} · ${escapeHtml(plan.keep.material)})</span> — ${plan.merge.length} unused can become rolls in stock</span>
      <button class="btn btn-sm btn-ghost" data-merge="${escapeAttr(plan.keep.id)}" data-ids="${escapeAttr(plan.merge.map((y) => y.id).join(','))}">Combine into one</button></div>`;
  };

  // Sorted by type: a heading per material, with how much of it is on hand.
  let lastGroup = '';
  el.innerHTML = list
    .map((s) => {
      let heading = '';
      if (sortKey === 'material' && !s.archived && s.material !== lastGroup) {
        lastGroup = s.material;
        const same = list.filter((x) => !x.archived && x.material === s.material);
        const total = same.reduce((a, x) => a + remaining(x), 0);
        heading = `<div class="spool-group-head">${escapeHtml(s.material)} <span class="muted">· ${same.length} spool${same.length === 1 ? '' : 's'} · ${g(total)}</span></div>`;
      }
      const where = slotOfSpool(s.id);
      const left = remaining(s);
      const cost =
        s.price != null && s.netWeightG > 0
          ? ` · ${money((s.price * left) / s.netWeightG)} left`
          : '';
      return `${heading}${s.archived ? '' : mergeHint(s)}<div class="spool-item${s.archived ? ' archived' : ''}" data-id="${escapeAttr(s.id)}">
        <div class="spool-item-swatch" style="background:${escapeAttr(s.color)}"></div>
        <div class="spool-item-main">
          <div class="spool-item-title">
            <strong>${escapeHtml(s.name)}</strong>
            ${where ? `<span class="spool-tag">${escapeHtml(slotLabel(where))}</span>` : ''}
            ${s.fillNo > 1 ? `<span class="spool-tag muted" title="Refilled ${s.fills.length}×">fill #${s.fillNo}</span>` : ''}
            ${s.stock > 0 ? `<span class="spool-tag" title="Spare rolls of this filament">+${s.stock} in stock</span>` : ''}
            ${left <= 0 && !s.archived ? '<span class="spool-tag warn">empty</span>' : ''}
            ${s.archived ? '<span class="spool-tag muted">archived</span>' : ''}
          </div>
          <div class="spool-item-sub">${escapeHtml([s.brand, s.material, s.colorName, `${s.diameterMm} mm`].filter(Boolean).join(' · '))}</div>
          ${bar(s)}
          <div class="spool-item-sub">${g(left)} of ${g(s.netWeightG)} (${pct(s)}%) · ≈ ${Math.round(metersLeft(s))} m${cost}</div>
        </div>
        <div class="spool-item-actions">
          ${
            left <= 0 && s.stock > 0 && !s.refillable
              ? `<button class="btn btn-sm btn-primary" data-act="nextroll" title="Open a roll from stock (${s.stock} left)">Next roll</button>`
              : ''
          }
          ${
            s.refillable
              ? `<button class="btn btn-sm ${left <= 0 ? 'btn-primary' : 'btn-ghost'}" data-act="refill" title="New filament on this spool — same QR label">Refill</button>`
              : left <= 0 && !s.archived && s.stock === 0
                ? '<button class="btn btn-sm btn-primary" data-act="archive" title="Used up — keep it in the history">Archive</button>'
                : ''
          }
          ${
            s.buyUrl
              ? `<a class="btn btn-sm ${s.stock === 0 && (left <= 0 || (s.lowAlertG > 0 && left <= s.lowAlertG)) ? 'btn-primary' : 'btn-ghost'}" href="${escapeAttr(s.buyUrl)}" target="_blank" rel="noopener noreferrer" title="Buy more of this filament">🛒 Buy</a>`
              : ''
          }
          ${s.archived ? '' : `<button class="btn btn-sm btn-ghost" data-act="load">Load</button>`}
          <button class="btn btn-sm btn-ghost" data-act="qr">QR</button>
          <button class="btn btn-sm btn-ghost" data-act="edit">Edit</button>
        </div>
      </div>`;
    })
    .join('');
}

function renderHistory(): void {
  const el = $('spool-history');
  if (!el) return;
  if (!snap.history.length) {
    el.innerHTML =
      '<div class="file-empty">No prints recorded yet. Usage is recorded from the next print on.</div>';
    return;
  }
  el.innerHTML = snap.history
    .slice(0, 50)
    .map((h) => {
      const total = h.entries.reduce((a, e) => a + e.grams, 0);
      let cost = 0;
      const chips = h.entries
        .map((e) => {
          const s = spoolById(e.spoolId);
          const fp = fillPrice(s, e.fillNo);
          if (fp.price != null && fp.net > 0) cost += (fp.price * e.grams) / fp.net;
          const old =
            s && e.fillNo && e.fillNo !== s.fillNo
              ? s.fills.find((f) => f.fillNo === e.fillNo)
              : undefined;
          const label = old ? `${old.name} (fill #${old.fillNo})` : (s?.name ?? 'Unassigned');
          return `<span class="usage-chip">${swatch(old?.color ?? s?.color ?? '#666')}${escapeHtml(label)} ${g(e.grams)}</span>`;
        })
        .join('');
      return `<div class="usage-row">
        <div class="usage-head">
          <span class="usage-file" title="${escapeAttr(h.filename)}">${h.outcome === 'completed' ? '✅' : '❌'} ${escapeHtml(h.filename)}</span>
          <span class="muted">${new Date(h.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</span>
        </div>
        <div class="usage-chips">${chips}<span class="muted">${g(total)}${cost ? ` · ${money(cost)}` : ''}</span></div>
      </div>`;
    })
    .join('');
}

// ── modals ──

function openModal(title: string, bodyHtml: string, wide = false): HTMLElement {
  closeModal();
  modalEl ??= (() => {
    const el = document.createElement('div');
    el.id = 'spool-modal';
    el.className = 'modal-overlay hidden';
    el.addEventListener('click', (e) => {
      if (e.target === el) closeModal();
    });
    document.body.appendChild(el);
    return el;
  })();
  modalEl.innerHTML = `<div class="modal-content spool-modal${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="spool-modal-title">
      <div class="modal-header"><h3 id="spool-modal-title">${escapeHtml(title)}</h3>
        <button class="btn btn-sm btn-ghost" data-close aria-label="Close">✕</button></div>
      <div class="modal-body">${bodyHtml}</div></div>`;
  modalEl.querySelector('[data-close]')?.addEventListener('click', closeModal);
  modalEl.classList.remove('hidden');
  releaseModal = createFocusTrap(modalEl, { onEscape: closeModal });
  return modalEl;
}

function closeModal(): void {
  stopScanner();
  if (!modalEl || modalEl.classList.contains('hidden')) return;
  modalEl.classList.add('hidden');
  releaseModal?.();
  releaseModal = null;
}

function field(id: string, label: string, input: string): string {
  return `<div class="form-group"><label for="${id}">${label}</label>${input}</div>`;
}

/** Every colour name the dashboard knows: built-in plus learned from spools. */
function knownColors(): readonly NamedColor[] {
  return snap.colors?.length ? snap.colors : BUILTIN_COLORS;
}

/**
 * The colour's name for display: the spool's own name when it has one, otherwise the
 * closest known colour to the hex (e.g. what the printer reports for an AMS slot).
 */
export function colorNameFor(hex: string, spool?: Pick<Spool, 'colorName'>): string {
  return spool?.colorName || (hex ? (nameForHex(knownColors(), hex) ?? '') : '');
}

/** The colour picker plus a name field that suggests known names and fills the picker. */
function colorFields(color: string, colorName: string): string {
  const list = knownColors()
    .map((c) => `<option value="${escapeAttr(c.name)}"></option>`)
    .join('');
  return `${field('sp-color-name', 'Colour name', `<input type="text" id="sp-color-name" maxlength="40" list="sp-color-names" autocomplete="off" value="${escapeAttr(colorName)}" placeholder="e.g. Galaxy Black"><datalist id="sp-color-names">${list}</datalist>`)}
      ${field('sp-color', 'Colour', `<input type="color" id="sp-color" value="${escapeAttr(color)}">`)}`;
}

/**
 * Keep the name and the picker in step: a known name sets the picker; picking a colour
 * fills in the name of an exactly matching known colour, unless a name was typed by hand.
 * A name nobody knows yet is saved with the picked colour and offered next time (the
 * service learns it).
 */
function bindColorFields(m: HTMLElement): void {
  const name = m.querySelector('#sp-color-name') as HTMLInputElement | null;
  const picker = m.querySelector('#sp-color') as HTMLInputElement | null;
  if (!name || !picker) return;
  let typed = name.value.trim() !== '' && !findColorByName(knownColors(), name.value);
  name.addEventListener('input', () => {
    const known = findColorByName(knownColors(), name.value);
    typed = !known && name.value.trim() !== '';
    if (known) picker.value = known.hex;
  });
  picker.addEventListener('input', () => {
    if (typed) return;
    const exact = knownColors().find((c) => c.hex === picker.value.toLowerCase());
    name.value = exact?.name ?? '';
  });
}

function openEditor(
  spool?: Spool,
  startWithPhoto = false,
  defaults: Partial<Spool> = {},
  onCreated?: (created: Spool) => void,
): void {
  const s = spool;
  const d = { ...defaults, ...(spool ?? {}) } as Partial<Spool>;
  const names = filamentNames();
  if (d.material && !names.includes(d.material)) names.unshift(d.material);
  const photo = !s && visionAvailable ? photoStrip("Take a picture of the spool's label.") : '';
  const body = `
    ${photo}
    <div class="spool-form">
      ${field('sp-name', 'Name', `<input type="text" id="sp-name" maxlength="80" value="${escapeAttr(s?.name ?? '')}" placeholder="e.g. Elegoo PLA White">`)}
      ${
        s
          ? field(
              'sp-stock',
              'Spare rolls in stock',
              `<input type="number" id="sp-stock" min="0" max="999" step="1" value="${s.stock}">`,
            )
          : field(
              'sp-rolls',
              'Rolls of this filament',
              `<input type="number" id="sp-rolls" min="1" max="999" step="1" value="1">`,
            )
      }
      ${field('sp-brand', 'Brand', `<input type="text" id="sp-brand" maxlength="60" value="${escapeAttr(d.brand ?? '')}" placeholder="Elegoo">`)}
      ${field('sp-material', 'Material', `<select id="sp-material">${names.map((n) => `<option ${n === (d.material ?? 'PLA') ? 'selected' : ''}>${escapeHtml(n)}</option>`).join('')}</select>`)}
      ${colorFields(d.color ?? '#cccccc', d.colorName ?? (d.color ? colorNameFor(d.color) : ''))}
      ${field('sp-net', 'Filament on a full spool (g)', `<input type="number" id="sp-net" min="1" max="10000" step="1" value="${s?.netWeightG ?? 1000}">`)}
      ${field('sp-remaining', 'Remaining now (g)', `<input type="number" id="sp-remaining" min="0" step="1" value="${s ? Math.round(remaining(s)) : 1000}">`)}
      ${field('sp-tare', 'Empty spool weight (g) — for re-weighing', `<input type="number" id="sp-tare" min="0" step="1" value="${s?.tareWeightG ?? ''}" placeholder="e.g. 180">`)}
      ${field('sp-price', 'Price paid (optional)', `<input type="number" id="sp-price" min="0" step="0.01" value="${s?.price ?? ''}">`)}
      ${field('sp-low', 'Warn when below (g, 0 = off)', `<input type="number" id="sp-low" min="0" step="1" value="${s?.lowAlertG ?? 100}">`)}
      ${field('sp-diameter', 'Diameter (mm)', `<select id="sp-diameter"><option ${s?.diameterMm === 2.85 ? '' : 'selected'}>1.75</option><option ${s?.diameterMm === 2.85 ? 'selected' : ''}>2.85</option></select>`)}
      ${field('sp-notes', 'Notes', `<input type="text" id="sp-notes" maxlength="500" value="${escapeAttr(s?.notes ?? '')}">`)}
      <div class="form-group spool-buy">${`<label for="sp-buy">Shop link — where to buy more (optional)</label>
        <input type="url" id="sp-buy" maxlength="500" inputmode="url" placeholder="https://…" value="${escapeAttr(d.buyUrl ?? '')}">`}</div>
      <label class="toggle-inline spool-refillable"><input type="checkbox" id="sp-refillable" ${d.refillable ? 'checked' : ''}>
        Refillable spool — takes refill coils, keeps its QR label</label>
    </div>
    ${s ? fillHistoryHtml(s) : ''}
    ${
      s
        ? `<div class="spool-weigh">
        <label for="sp-gross">Re-weigh: put the spool on a scale</label>
        <div class="share-url-row"><input type="number" id="sp-gross" min="0" step="1" placeholder="Total weight in g"><button class="btn btn-sm btn-ghost" id="sp-weigh">Apply</button></div>
      </div>`
        : ''
    }
    <div class="modal-footer spool-footer">
      ${s ? `<button class="btn btn-ghost btn-danger-ghost" id="sp-delete">Delete</button><button class="btn btn-ghost" id="sp-archive">${s.archived ? 'Restore' : 'Archive'}</button>${s.refillable ? '<button class="btn btn-ghost" id="sp-refill">Refill…</button>' : ''}` : ''}
      <span class="spacer"></span>
      <button class="btn btn-primary" id="sp-save">${s ? 'Save' : 'Add spool'}</button>
    </div>`;
  const m = openModal(s ? 'Edit spool' : 'Add spool', body);
  bindColorFields(m);
  const val = (id: string) => (m.querySelector(`#${id}`) as HTMLInputElement).value;
  const numOrNull = (id: string) => (val(id).trim() === '' ? null : Number(val(id)));

  m.querySelector('#sp-save')?.addEventListener('click', async () => {
    const fields = {
      name: val('sp-name'),
      brand: val('sp-brand'),
      material: val('sp-material'),
      color: val('sp-color'),
      colorName: val('sp-color-name').trim(),
      netWeightG: Number(val('sp-net')),
      tareWeightG: numOrNull('sp-tare'),
      price: numOrNull('sp-price'),
      lowAlertG: Number(val('sp-low') || 0),
      diameterMm: Number(val('sp-diameter')),
      notes: val('sp-notes'),
      refillable: (m.querySelector('#sp-refillable') as HTMLInputElement).checked,
      buyUrl: val('sp-buy').trim(),
    };
    // One entry per filament: the first roll is the one in use, the rest are stock.
    const stock = s
      ? Math.round(Number(val('sp-stock') || 0))
      : Math.round(Number(val('sp-rolls') || 1)) - 1;
    if (!Number.isFinite(stock) || stock < 0 || stock > 999) {
      toast('Rolls: 1–999', 'error');
      return;
    }
    const res = await api(s ? `/api/spools/${s.id}` : '/api/spools', { ...fields, stock });
    if (!res.ok) return;
    const saved = res.data.spool as Spool;
    const all = (res.data.spools as Spool[] | undefined) ?? [saved];
    const rem = Number(val('sp-remaining'));
    for (const one of all) {
      if (Number.isFinite(rem) && Math.round(rem) !== Math.round(remaining(one))) {
        const r2 = await api(`/api/spools/${one.id}/remaining`, {
          remainingG: Math.min(rem, one.netWeightG),
        });
        if (!r2.ok) return;
      }
    }
    toast(s ? 'Spool saved' : stock > 0 ? `Added — ${stock + 1} rolls` : 'Spool added', 'success');
    closeModal();
    if (!s && onCreated) onCreated(saved);
  });

  // Called from the header's "Add from photo" click, so this is still a user gesture.
  bindPhoto(m, startWithPhoto);

  if (!s) return;
  m.querySelector('#sp-refill')?.addEventListener('click', () => openRefill(s));
  m.querySelector('#sp-weigh')?.addEventListener('click', async () => {
    const gross = Number(val('sp-gross'));
    const tare = numOrNull('sp-tare');
    if (!gross) return toast('Enter the total weight', 'info');
    const res = await api(`/api/spools/${s.id}/weigh`, {
      grossWeightG: gross,
      ...(tare != null ? { tareWeightG: tare } : {}),
    });
    if (res.ok) {
      toast(`Remaining set to ${g(remaining(res.data.spool as Spool))}`, 'success');
      closeModal();
    }
  });
  m.querySelector('#sp-archive')?.addEventListener('click', async () => {
    const res = await api(`/api/spools/${s.id}/archive`, { archived: !s.archived });
    if (res.ok) closeModal();
  });
  m.querySelector('#sp-delete')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: `Delete ${s.name}?`,
      message:
        'The spool is removed from the inventory and from any slot. Its past usage stays in the history as "Unassigned". Archive it instead to keep it.',
      confirmLabel: 'Delete spool',
      tone: 'danger',
    });
    if (!ok) return;
    const res = await api(`/api/spools/${s.id}/delete`, {});
    if (res.ok) closeModal();
  });
}

// ── AMS link (spool-manager.ts follows the printer's slots) ──

/** Slots where filament was inserted that no spool could be matched to. */
const pendingPick = new Set<string>();

export function isPendingPick(trayKey: string): boolean {
  return pendingPick.has(trayKey) && !snap.assignments[trayKey];
}

export function onSpoolAms(e: Record<string, unknown>): void {
  const key = String(e.trayKey ?? '');
  const spool = e.spool as Spool | undefined;
  if (e.kind === 'unloaded' && spool) {
    pendingPick.delete(key);
    toast(`${slotLabel(key)} emptied — ${spool.name} unloaded`, 'info');
  } else if (e.kind === 'auto_assigned' && spool) {
    pendingPick.delete(key);
    toast(`${slotLabel(key)}: matched ${spool.name} (${g(remaining(spool))} left)`, 'success');
  } else if (e.kind === 'needs_spool') {
    pendingPick.add(key);
    const n = (e.candidates as string[] | undefined)?.length ?? 0;
    toast(
      `${slotLabel(key)} loaded with ${String(e.printerType || 'filament')} — ${n > 1 ? `${n} spools match, pick one` : 'pick its spool'} (Canvas card or Filament tab)`,
      'warning',
    );
  }
  renderSlots();
}

/** Which spool is in this slot? Opened from the Canvas card and the Filament tab. */
export function openSlotPicker(trayKey: string): void {
  const slot = slots().find((x) => x.key === trayKey);
  if (!slot) return;
  const current = spoolForTray(trayKey);
  const fits = (s: Spool) =>
    !!slot.printerType &&
    s.material.split(' ')[0].toUpperCase() === slot.printerType.split(' ')[0].toUpperCase() &&
    !colorFar(s.color, slot.printerColor);
  const list = snap.spools
    .filter((s) => !s.archived && s.id !== current?.id)
    .sort(
      (a, b) =>
        Number(fits(b)) - Number(fits(a)) ||
        Number(!!slotOfSpool(a.id)) - Number(!!slotOfSpool(b.id)),
    );
  const rows = list
    .map((s) => {
      const where = slotOfSpool(s.id);
      return `<button class="pick-row" data-pick="${escapeAttr(s.id)}">
        ${swatch(s.color)}<span class="pick-name">${escapeHtml(s.name)}</span>
        <span class="muted">${g(remaining(s))}</span>
        ${fits(s) ? '<span class="spool-tag">matches</span>' : ''}
        ${where ? `<span class="spool-tag muted">in ${escapeHtml(slotLabel(where))}</span>` : ''}
      </button>`;
    })
    .join('');
  const m = openModal(
    `Spool in ${slot.label}`,
    `
    ${slot.printerType ? `<p class="settings-hint">The printer reports ${swatch(slot.printerColor)}<strong>${escapeHtml(slot.printerType)}</strong> in this slot.</p>` : ''}
    ${current ? `<div class="scan-spool">${swatch(current.color)}<div><strong>${escapeHtml(current.name)}</strong><div class="muted">${g(remaining(current))} left · loaded here</div></div></div>` : ''}
    <div class="pick-list">${rows || '<div class="settings-hint">No other spools — add one.</div>'}</div>
    <div class="modal-footer spool-footer">
      ${current ? '<button class="btn btn-ghost btn-danger-ghost" id="pick-clear">Unload spool</button>' : ''}
      ${slot.canvasId !== null ? '<button class="btn btn-ghost" id="pick-edit">Edit slot info…</button>' : ''}
      <span class="spacer"></span>
      <button class="btn btn-ghost" id="pick-new">Add new spool…</button>
    </div>`,
  );
  // The printer's own filament settings for this slot (what tapping a slot used to open).
  m.querySelector('#pick-edit')?.addEventListener('click', () => {
    const unit = lastState?.canvas?.canvas_list?.find((u) => u.canvas_id === slot.canvasId);
    const tray = unit?.tray_list.find((t) => t.tray_id === slot.trayId);
    if (!tray || !client || slot.canvasId === null || slot.trayId === null) return;
    closeModal();
    openFilamentEditor(
      slot.canvasId,
      slot.trayId,
      {
        type: tray.filament_type || 'PLA',
        color: tray.filament_color || '#ffffff',
        name: tray.filament_name || '',
        brand: tray.brand || 'ELEGOO',
        minTemp: tray.min_nozzle_temp || 190,
        maxTemp: tray.max_nozzle_temp || 230,
      },
      client,
      isPrinting(),
    );
  });
  m.querySelectorAll<HTMLElement>('[data-pick]').forEach((b) =>
    b.addEventListener('click', async () => {
      if (await assign(trayKey, b.dataset.pick!)) {
        pendingPick.delete(trayKey);
        closeModal();
      }
    }),
  );
  m.querySelector('#pick-clear')?.addEventListener('click', async () => {
    if (await assign(trayKey, null)) closeModal();
  });
  m.querySelector('#pick-new')?.addEventListener('click', () => {
    const defaults: Partial<Spool> = {};
    if (slot.printerType) defaults.material = slot.printerType;
    if (/^#[0-9a-f]{6}$/i.test(slot.printerColor)) defaults.color = slot.printerColor.toLowerCase();
    openEditor(undefined, false, defaults, (created) => {
      void assign(trayKey, created.id).then(() => pendingPick.delete(trayKey));
    });
  });
}

// ── Add from photo (spool-vision.ts) ──

interface Suggestion {
  name: string;
  brand: string;
  material: string;
  colorName: string;
  color: string;
  netWeightG: number | null;
  diameterMm: number | null;
  confidence: number;
  notes: string;
}

let visionAvailable = false;

/** Downscale to ≤ 1600 px JPEG in the browser: faster upload, and HEIC-free for the server. */
async function toJpeg(file: Blob): Promise<Blob> {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d')?.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    if (blob) return blob;
  } catch {
    /* fall through: send as is */
  }
  return file;
}

/** The printer's filament name closest to what the label says. */
function matchMaterial(material: string, names: string[]): string {
  const m = material.trim().toUpperCase();
  return (
    names.find((n) => n.toUpperCase() === m) ??
    names.find((n) => n.toUpperCase() === m.replace(/\s+/g, ' ')) ??
    names.find((n) => m.startsWith(n.toUpperCase()) && n.length > 2) ??
    names.find((n) => n.toUpperCase() === m.split(/[\s+-]/)[0]) ??
    material
  );
}

async function fillFromPhoto(m: HTMLElement, file: Blob): Promise<void> {
  const status = m.querySelector('#sp-photo-status') as HTMLElement;
  const btns = m.querySelectorAll<HTMLElement>('.spool-photo-btn');
  status.textContent = 'Reading the label…';
  btns.forEach((b) => b.classList.add('busy'));
  try {
    const blob = await toJpeg(file);
    const res = await fetchTimeout(
      '/api/spools/recognize',
      { method: 'POST', headers: { 'Content-Type': blob.type || 'image/jpeg' }, body: blob },
      90_000,
    );
    const data = (await res.json().catch(() => ({}))) as {
      suggestion?: Suggestion;
      error?: string;
    };
    if (!res.ok || !data.suggestion) {
      status.textContent = data.error ?? `Could not read the photo (${res.status})`;
      return;
    }
    applySuggestion(m, data.suggestion);
    const pctConf = Math.round(data.suggestion.confidence * 100);
    status.textContent = `Filled in from the photo (${pctConf}% sure) — check the highlighted fields.${data.suggestion.notes ? ` ${data.suggestion.notes}` : ''}`;
  } catch {
    status.textContent = 'Network error — try again';
  } finally {
    btns.forEach((b) => b.classList.remove('busy'));
  }
}

/** "Take photo" + "Choose photo". Fills the sp-* fields of the dialog it is in. */
function photoStrip(hint: string): string {
  return `<div class="spool-photo">
    <button type="button" class="btn btn-primary spool-photo-btn" id="sp-photo-take">📷 Take photo</button>
    <label class="btn btn-ghost spool-photo-btn"><input type="file" id="sp-photo" accept="image/*" hidden>🖼️ Choose photo</label>
    <input type="file" id="sp-photo-camera" accept="image/*" capture="environment" hidden>
    <span id="sp-photo-status" class="settings-hint">${escapeHtml(hint)}</span>
  </div>`;
}

/**
 * Phones: the `capture` input opens the camera app directly (works over plain http, and
 * the camera app focuses on small label text better than a web stream). Desktops: an
 * in-app webcam view, which needs a secure context.
 */
function inAppCamera(): boolean {
  return (
    !window.matchMedia('(pointer: coarse)').matches &&
    window.isSecureContext &&
    !!navigator.mediaDevices?.getUserMedia
  );
}

function bindPhoto(m: HTMLElement, startWithTake: boolean): void {
  const choose = m.querySelector('#sp-photo') as HTMLInputElement | null;
  const camera = m.querySelector('#sp-photo-camera') as HTMLInputElement | null;
  const take = m.querySelector('#sp-photo-take') as HTMLButtonElement | null;
  if (!choose || !camera || !take) return;
  for (const input of [choose, camera]) {
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      input.value = '';
      if (file) void fillFromPhoto(m, file);
    });
  }
  const doTake = () => {
    if (inAppCamera()) {
      void openCameraCapture().then((blob) => {
        if (blob) void fillFromPhoto(m, blob);
      });
    } else {
      camera.click();
    }
  };
  take.addEventListener('click', doTake);
  if (startWithTake) doTake();
}

let cameraEl: HTMLElement | null = null;

/** A webcam view with a shutter button. Resolves the photo, or null when cancelled. */
function openCameraCapture(): Promise<Blob | null> {
  cameraEl ??= (() => {
    const el = document.createElement('div');
    el.id = 'camera-capture';
    el.className = 'modal-overlay hidden';
    el.innerHTML = `<div class="modal-content camera-capture" role="dialog" aria-modal="true" aria-label="Take a photo">
        <div class="scan-video"><video playsinline muted></video></div>
        <div class="modal-footer spool-footer"><span id="cam-msg" class="settings-hint">Fill the frame with the label.</span><span class="spacer"></span>
          <button class="btn btn-ghost" data-cam="cancel">Cancel</button>
          <button class="btn btn-primary" data-cam="shoot">📷 Capture</button></div></div>`;
    document.body.appendChild(el);
    return el;
  })();
  const el = cameraEl;
  const video = el.querySelector('video') as HTMLVideoElement;
  return new Promise((resolve) => {
    let stream: MediaStream | null = null;
    let release: (() => void) | null = null;
    const finish = (blob: Blob | null) => {
      stream?.getTracks().forEach((t) => t.stop());
      video.srcObject = null;
      el.classList.add('hidden');
      el.querySelectorAll('[data-cam]').forEach((b) => b.replaceWith(b.cloneNode(true)));
      release?.();
      resolve(blob);
    };
    el.classList.remove('hidden');
    release = createFocusTrap(el, { onEscape: () => finish(null) });
    el.querySelector('[data-cam="cancel"]')?.addEventListener('click', () => finish(null));
    el.querySelector('[data-cam="shoot"]')?.addEventListener('click', () => {
      if (!video.videoWidth) return;
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d')?.drawImage(video, 0, 0);
      canvas.toBlob((b) => finish(b), 'image/jpeg', 0.9);
    });
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1920 } } })
      .then((st) => {
        stream = st;
        video.srcObject = st;
        return video.play();
      })
      .catch(() => {
        toast('Camera not available — use Choose photo', 'error');
        finish(null);
      });
  });
}

function applySuggestion(m: HTMLElement, sg: Suggestion): void {
  const set = (id: string, value: string) => {
    const el = m.querySelector(`#${id}`) as HTMLInputElement | HTMLSelectElement | null;
    if (!el || !value) return;
    el.value = value;
    el.classList.add('ai-filled');
  };
  set('sp-name', sg.name);
  set('sp-brand', sg.brand);
  const sel = m.querySelector('#sp-material') as HTMLSelectElement;
  const names = Array.from(sel.options).map((o) => o.value);
  const mat = matchMaterial(sg.material, names);
  if (!names.includes(mat)) sel.add(new Option(mat, mat), 0);
  set('sp-material', mat);
  set('sp-color', sg.color);
  if (sg.colorName) set('sp-color-name', sg.colorName);
  if (sg.netWeightG) {
    set('sp-net', String(Math.round(sg.netWeightG)));
    set('sp-remaining', String(Math.round(sg.netWeightG)));
  }
  if (sg.diameterMm) set('sp-diameter', sg.diameterMm > 2.3 ? '2.85' : '1.75');
}

async function checkVision(): Promise<void> {
  try {
    const res = await fetchTimeout('/api/spools/recognize');
    visionAvailable = res.ok && ((await res.json()) as { available?: boolean }).available === true;
  } catch {
    visionAvailable = false;
  }
  $('spool-photo-btn')?.classList.toggle('hidden', !visionAvailable);
}

function spoolUrl(id: string): string {
  return `${location.origin}/spool/${id}`;
}

function labelHtml(s: Spool, svg: string): string {
  return `<div class="qr-label">
    <div class="qr-label-qr">${svg}</div>
    <div class="qr-label-text">
      <div class="qr-label-name">${escapeHtml(s.name)}</div>
      <div>${escapeHtml([s.brand, s.material].filter(Boolean).join(' · '))}</div>
      <div><span class="qr-label-color" style="background:${escapeAttr(s.color)}"></span>${escapeHtml(s.colorName ? `${s.colorName} (${s.color.toUpperCase()})` : s.color.toUpperCase())} · ${s.diameterMm} mm · ${g(s.netWeightG)}</div>
      <div class="qr-label-id">#${escapeHtml(s.id)}</div>
    </div>
  </div>`;
}

async function openQr(s: Spool): Promise<void> {
  const svg = await QRCode.toString(spoolUrl(s.id), {
    type: 'svg',
    margin: 1,
    errorCorrectionLevel: 'M',
  });
  const m = openModal(
    'Spool label',
    `
    <p class="settings-hint">Stick this on the spool. Scanning it with a phone camera opens Load / Unload for this spool. The code points at <code>${escapeHtml(location.origin)}</code> — print labels from the address you will scan from (your domain).</p>
    <div class="qr-label-preview">${labelHtml(s, svg)}</div>
    <div class="modal-footer spool-footer"><span class="spacer"></span>
      <button class="btn btn-ghost" id="qr-download">Download SVG</button>
      <button class="btn btn-primary" id="qr-print">Print label</button></div>`,
  );
  m.querySelector('#qr-download')?.addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    a.download = `spool-${s.id}.svg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  m.querySelector('#qr-print')?.addEventListener('click', () => printLabels([{ s, svg }]));
}

async function qrSvg(s: Spool): Promise<string> {
  return QRCode.toString(spoolUrl(s.id), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
}

/** Print labels (one per page) through a hidden iframe — no popup to block. */
function printLabels(items: { s: Spool; svg: string }[]): void {
  if (!items.length) return;
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0';
  frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(items.length > 1 ? `${items.length} spool labels` : items[0].s.name)}</title><style>
    @page{size:62mm 40mm;margin:2mm}
    body{margin:0;font:9pt/1.25 system-ui,sans-serif;color:#000}
    .qr-label{display:flex;gap:3mm;align-items:center;width:58mm;height:36mm;break-after:page;page-break-after:always}
    .qr-label:last-child{break-after:auto;page-break-after:auto}
    .qr-label-qr svg{width:32mm;height:32mm;display:block}
    .qr-label-name{font-weight:700;font-size:10.5pt;margin-bottom:1mm}
    .qr-label-color{display:inline-block;width:3mm;height:3mm;border:0.2mm solid #000;margin-right:1mm;vertical-align:-0.4mm}
    .qr-label-id{font-family:monospace;font-size:7pt;margin-top:1mm}
  </style></head><body>${items.map((i) => labelHtml(i.s, i.svg)).join('')}</body></html>`;
  frame.onload = () => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    setTimeout(() => frame.remove(), 60_000);
  };
  document.body.appendChild(frame);
}

// ── Refill (same spool, same QR label, new coil) ──

function fillHistoryHtml(s: Spool): string {
  const current = `<div class="fill-row current">${swatch(s.color)}<span class="fill-name">Fill #${s.fillNo} · ${escapeHtml(s.name)}</span>
    <span class="muted">since ${fmtDate(s.fillStartedAt)} · ${g(Math.min(s.usedG, s.netWeightG))} of ${g(s.netWeightG)} used</span></div>`;
  const past = [...s.fills]
    .reverse()
    .map(
      (
        f,
      ) => `<div class="fill-row">${swatch(f.color)}<span class="fill-name">Fill #${f.fillNo} · ${escapeHtml(f.name)}</span>
      <span class="muted">${fmtDate(f.startedAt)} – ${fmtDate(f.endedAt)} · ${g(f.usedG)} of ${g(f.netWeightG)} used${f.price != null ? ` · ${money(f.price)}` : ''}</span></div>`,
    )
    .join('');
  return `<div class="fill-history"><label>Fills on this spool${s.fills.length ? ` (refilled ${s.fills.length}×)` : ''}</label>${current}${past}</div>`;
}

/** Empty spool, rolls in stock: open the next one — same filament, new fill, stock − 1. */
async function nextRoll(s: Spool): Promise<void> {
  const ok = await confirmDialog({
    title: `Open the next roll of ${s.name}?`,
    message: `${s.stock} in stock → ${s.stock - 1}. The empty roll's usage stays in this filament's history. Move the QR label to the new roll.`,
    confirmLabel: 'Next roll',
  });
  if (!ok) return;
  const res = await api(`/api/spools/${s.id}/refill`, { fromStock: true });
  if (res.ok) toast(`${s.name}: new roll opened — ${s.stock - 1} left in stock`, 'success');
}

/** Identical filament (same name, brand, material, colour and size). */
const sameFilament = (a: Spool, b: Spool) =>
  a.name.toLowerCase() === b.name.toLowerCase() &&
  a.brand.toLowerCase() === b.brand.toLowerCase() &&
  a.material === b.material &&
  a.color === b.color &&
  a.netWeightG === b.netWeightG;

/** Untouched = never used, never refilled, not in a slot: safe to fold into stock. */
const untouched = (s: Spool) => s.usedG <= 0 && s.fills.length === 0 && !slotOfSpool(s.id);

/** For a group of identical entries: which one to keep, and which can merge into it. */
function mergePlan(group: Spool[]): { keep: Spool; merge: Spool[] } | null {
  const keep =
    group.find((x) => !untouched(x)) ?? [...group].sort((a, b) => a.createdAt - b.createdAt)[0];
  const merge = group.filter((x) => x !== keep && untouched(x));
  return merge.length ? { keep, merge } : null;
}

async function mergeDuplicates(keepId: string, ids: string[]): Promise<void> {
  const keep = spoolById(keepId);
  if (!keep) return;
  const ok = await confirmDialog({
    title: `Combine ${ids.length + 1} × ${keep.name}?`,
    message: `${ids.length} unused ${ids.length === 1 ? 'entry becomes' : 'entries become'} rolls in stock on one entry. Spools in use or with history stay separate. Their QR labels stop working — the kept entry's label covers the filament.`,
    confirmLabel: 'Combine',
  });
  if (!ok) return;
  const res = await api(`/api/spools/${keepId}/merge`, { ids });
  if (res.ok) toast(`Combined — ${(res.data.spool as Spool).stock} in stock`, 'success');
}

function openRefill(s: Spool): void {
  const names = filamentNames();
  if (!names.includes(s.material)) names.unshift(s.material);
  const m = openModal(
    'Refill spool',
    `
    <div class="scan-spool">${swatch(s.color)}<div><strong>${escapeHtml(s.name)}</strong>
      <div class="muted">Fill #${s.fillNo}: ${g(Math.min(s.usedG, s.netWeightG))} of ${g(s.netWeightG)} used — kept in this spool's history.</div></div></div>
    <p class="settings-hint">The QR label stays the same. Describe the new filament (pre-filled from the last fill)${visionAvailable ? ', or take a photo of its label' : ''}.</p>
    ${visionAvailable ? photoStrip("Photo of the new filament's label.") : ''}
    ${
      s.stock > 0
        ? `<label class="toggle-inline spool-refillable"><input type="checkbox" id="refill-stock" checked>
            Take the coil from stock (${s.stock} left) — same filament</label>`
        : ''
    }
    <div class="spool-form">
      ${field('sp-name', 'Name', `<input type="text" id="sp-name" maxlength="80" value="${escapeAttr(s.name)}">`)}
      ${field('sp-brand', 'Brand', `<input type="text" id="sp-brand" maxlength="60" value="${escapeAttr(s.brand)}">`)}
      ${field('sp-material', 'Material', `<select id="sp-material">${names.map((n) => `<option ${n === s.material ? 'selected' : ''}>${escapeHtml(n)}</option>`).join('')}</select>`)}
      ${colorFields(s.color, s.colorName)}
      ${field('sp-net', 'Filament in the new fill (g)', `<input type="number" id="sp-net" min="1" max="10000" step="1" value="${s.netWeightG}">`)}
      ${field('sp-remaining', 'Remaining now (g)', `<input type="number" id="sp-remaining" min="0" step="1" value="${s.netWeightG}">`)}
      ${field('sp-price', 'Price of the refill (optional)', `<input type="number" id="sp-price" min="0" step="0.01" value="${s.price ?? ''}">`)}
    </div>
    <div class="modal-footer spool-footer"><span class="spacer"></span>
      <button class="btn btn-ghost" data-close4>Cancel</button>
      <button class="btn btn-primary" id="refill-save">Refill</button></div>`,
  );
  m.querySelector('[data-close4]')?.addEventListener('click', closeModal);
  bindPhoto(m, false);
  bindColorFields(m);
  const val = (id: string) => (m.querySelector(`#${id}`) as HTMLInputElement).value;
  // Typing a new full amount moves "remaining" along until it is edited by hand.
  const net = m.querySelector('#sp-net') as HTMLInputElement;
  const rem = m.querySelector('#sp-remaining') as HTMLInputElement;
  let remTouched = false;
  rem.addEventListener('input', () => {
    remTouched = true;
  });
  net.addEventListener('input', () => {
    if (!remTouched) rem.value = net.value;
  });
  m.querySelector('#refill-save')?.addEventListener('click', async () => {
    const price = val('sp-price').trim();
    const res = await api(`/api/spools/${s.id}/refill`, {
      name: val('sp-name'),
      brand: val('sp-brand'),
      material: val('sp-material'),
      color: val('sp-color'),
      colorName: val('sp-color-name').trim(),
      netWeightG: Number(val('sp-net')),
      price: price === '' ? null : Number(price),
      fromStock: (m.querySelector('#refill-stock') as HTMLInputElement | null)?.checked === true,
    });
    if (!res.ok) return;
    const fresh = res.data.spool as Spool;
    const r = Number(val('sp-remaining'));
    if (Number.isFinite(r) && Math.round(r) < Math.round(fresh.netWeightG)) {
      await api(`/api/spools/${fresh.id}/remaining`, { remainingG: Math.max(0, r) });
    }
    toast(`${fresh.name} refilled — fill #${fresh.fillNo}`, 'success');
    closeModal();
    // Still in an AMS slot with a different filament now: tell the printer, like RFID would.
    const where = slotOfSpool(fresh.id);
    if (where && (fresh.material !== s.material || fresh.color !== s.color))
      writeSlot(where, fresh);
  });
}

/** Load / Unload sheet — what a scanned QR code opens. */
function openLoadSheet(s: Spool, scanned = false): void {
  const where = slotOfSpool(s.id);
  const options = slots()
    .map((slot) => {
      const current = spoolById(snap.assignments[slot.key]);
      const occupant =
        current && current.id !== s.id
          ? `replaces ${current.name}`
          : slot.printerType || (slot.canvasId !== null ? 'empty' : '');
      return `<button class="load-slot-btn${slot.key === where ? ' current' : ''}" data-slot="${escapeAttr(slot.key)}" ${slot.key === where ? 'disabled' : ''}>
        <span class="load-slot-name">${escapeHtml(slot.label)}</span>
        <span class="muted">${slot.key === where ? 'loaded here' : escapeHtml(occupant)}</span></button>`;
    })
    .join('');
  const m = openModal(
    scanned ? 'Spool scanned' : 'Load spool',
    `
    <div class="scan-spool">${swatch(s.color)}<div><strong>${escapeHtml(s.name)}</strong>
      <div class="muted">${escapeHtml([s.brand, s.material].filter(Boolean).join(' · '))} · ${g(remaining(s))} left (${pct(s)}%)</div></div></div>
    ${s.archived ? '<p class="slot-warn">This spool is archived — restore it before loading.</p>' : ''}
    <div class="form-group"><label>Load into</label><div class="load-slots">${options}</div></div>
    <p class="settings-hint">Loading records the spool in that slot and, for an AMS slot, sets the slot's material and colour on the printer — like an RFID tag. Nothing moves.</p>
    <div class="modal-footer spool-footer">
      ${where ? `<button class="btn btn-ghost btn-danger-ghost" id="unload-btn">Unload from ${escapeHtml(slotLabel(where))}</button>` : ''}
      ${s.refillable ? `<button class="btn ${remaining(s) <= 0 ? 'btn-primary' : 'btn-ghost'}" id="refill-btn">Refill…</button>` : ''}
      <span class="spacer"></span><button class="btn btn-ghost" data-close2>Close</button></div>`,
  );
  m.querySelector('[data-close2]')?.addEventListener('click', closeModal);
  m.querySelector('#refill-btn')?.addEventListener('click', () => openRefill(s));
  m.querySelectorAll<HTMLButtonElement>('.load-slot-btn').forEach((b) =>
    b.addEventListener('click', async () => {
      if (s.archived) return toast('Restore the spool first', 'info');
      if (await assign(b.dataset.slot!, s.id)) closeModal();
    }),
  );
  m.querySelector('#unload-btn')?.addEventListener('click', async () => {
    if (where && (await assign(where, null))) {
      toast(`${s.name} unloaded`, 'success');
      closeModal();
    }
  });
}

/** Assign (or clear) a slot; for a Canvas slot also write the spool's filament to it. */
async function assign(slotKey: string, spoolId: string | null): Promise<boolean> {
  const res = await api('/api/spools/assign', { trayKey: slotKey, spoolId });
  if (!res.ok) return false;
  const s = spoolById(spoolId);
  if (s) {
    const wrote = writeSlot(slotKey, s);
    toast(
      `${s.name} → ${slotLabel(slotKey)}${wrote ? ' (slot updated on printer)' : ''}`,
      'success',
    );
  }
  return true;
}

function writeSlot(slotKey: string, s: Spool): boolean {
  const m = /^canvas_(\d+)_tray_(\d+)$/.exec(slotKey);
  if (!m || !client) return false;
  if (isPrinting()) {
    toast('Slot info on the printer is not changed while printing', 'info');
    return false;
  }
  if (!writeTrayFilament(client, Number(m[1]), Number(m[2]), s)) {
    toast(`The printer does not know "${s.material}" — slot info not changed`, 'warning');
    return false;
  }
  return true;
}

// ── in-app scanner (BarcodeDetector) ──

interface Detector {
  detect(src: HTMLVideoElement): Promise<{ rawValue: string }[]>;
}
let scanStream: MediaStream | null = null;
let scanTimer: ReturnType<typeof setInterval> | null = null;

function scannerSupported(): boolean {
  return (
    'BarcodeDetector' in window && !!navigator.mediaDevices?.getUserMedia && window.isSecureContext
  );
}

function stopScanner(): void {
  if (scanTimer) clearInterval(scanTimer);
  scanTimer = null;
  scanStream?.getTracks().forEach((t) => t.stop());
  scanStream = null;
}

async function openScanner(): Promise<void> {
  const m = openModal(
    'Scan spool label',
    `
    <div class="scan-video"><video id="scan-video" playsinline muted></video></div>
    <p class="settings-hint">Point the camera at a spool's QR label.</p>`,
  );
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
    });
  } catch {
    toast('Camera not available', 'error');
    closeModal();
    return;
  }
  const video = m.querySelector('#scan-video') as HTMLVideoElement;
  video.srcObject = scanStream;
  await video.play().catch(() => {});
  const Ctor = (window as unknown as { BarcodeDetector: new (o: object) => Detector })
    .BarcodeDetector;
  const detector = new Ctor({ formats: ['qr_code'] });
  scanTimer = setInterval(async () => {
    try {
      for (const code of await detector.detect(video)) {
        const id = /\/spool\/([a-f0-9]{10})\b/.exec(code.rawValue)?.[1];
        const s = spoolById(id);
        if (s) {
          stopScanner();
          openLoadSheet(s, true);
          return;
        }
      }
    } catch {
      /* frame not ready */
    }
  }, 350);
}

// ── deep link: /spool/<id> ──

function maybeOpenDeepLink(): void {
  if (!pendingDeepLink || !snap.spools.length || !lastState) return;
  const s = spoolById(pendingDeepLink);
  pendingDeepLink = null;
  history.replaceState(null, '', '/');
  if (!s) {
    toast('That spool is not in the inventory', 'warning');
    return;
  }
  switchToTab('tools');
  showSpoolsTab();
  openLoadSheet(s, true);
}

// ── print dialog check ──

/**
 * A line for the print dialog: is there enough filament for this file? `trayKeys` are the
 * slots the job will use (multi-colour mapping), or empty for a single-filament job.
 */
export function filamentCheckHtml(
  needG: number | null,
  trayKeys: string[],
  activeKey: string | null,
): string {
  if (!needG || !snap.spools.length) return '';
  let candidates: Spool[];
  if (trayKeys.length) {
    candidates = trayKeys.map((k) => spoolForTray(k)).filter((s): s is Spool => !!s);
    if (!candidates.length) return '';
    const left = candidates.reduce((a, s) => a + remaining(s), 0);
    return left < needG
      ? `<div class="print-dialog-warn">⚠️ This print needs ~${g(needG)} but the mapped spools have ${g(left)} left.</div>`
      : `<div class="print-dialog-ok">Mapped spools have ${g(left)} left for ~${g(needG)}.</div>`;
  }
  const active = activeKey ? spoolForTray(activeKey) : undefined;
  if (active) {
    return remaining(active) < needG
      ? `<div class="print-dialog-warn">⚠️ This print needs ~${g(needG)} but ${escapeHtml(active.name)} has ${g(remaining(active))} left.</div>`
      : `<div class="print-dialog-ok">${escapeHtml(active.name)}: ${g(remaining(active))} left for ~${g(needG)}.</div>`;
  }
  const loaded = Object.values(snap.assignments)
    .map((id) => spoolById(id))
    .filter((s): s is Spool => !!s);
  if (!loaded.length) return '';
  const best = Math.max(...loaded.map(remaining));
  return best < needG
    ? `<div class="print-dialog-warn">⚠️ This print needs ~${g(needG)} — no loaded spool has that much (most: ${g(best)}).</div>`
    : '';
}

// ── Spool calculator → a spool (the box under the calculator's results) ──

let calcResult: SpoolCalcResult | null = null;
let calcSpoolId = '';
let calcAlsoSpoolData = false;

function renderCalcApply(): void {
  const el = $('calc-apply');
  if (!el || !calcResult) return;
  // Same reason as renderSlots: don't replace the spool dropdown while it is open.
  const focused = document.activeElement;
  if (focused?.id === 'calc-spool' && el.contains(focused)) {
    focused.addEventListener('blur', () => renderCalcApply(), { once: true });
    return;
  }
  const active = snap.spools.filter((s) => !s.archived);
  if (!active.length) {
    el.innerHTML =
      '<div class="settings-hint">Add a spool on the Spools tab to apply this result to it.</div>';
    return;
  }
  if (!active.some((s) => s.id === calcSpoolId)) calcSpoolId = '';
  const s = spoolById(calcSpoolId);
  const r = calcResult;
  el.innerHTML = `
    <h4>Apply to a spool</h4>
    <select id="calc-spool" aria-label="Spool">
      <option value="">— Choose a spool —</option>
      ${active.map((x) => `<option value="${escapeAttr(x.id)}" ${x.id === calcSpoolId ? 'selected' : ''}>${escapeHtml(x.name)} · ${g(remaining(x))}</option>`).join('')}
    </select>
    ${
      s
        ? `<div class="calc-apply-diff">${swatch(s.color)}<span>${g(remaining(s))}</span><span class="muted">→</span><strong>${g(r.remainingG)}</strong></div>
      <label class="toggle-inline calc-apply-also"><input type="checkbox" id="calc-also" ${calcAlsoSpoolData ? 'checked' : ''}>
        Also save empty spool ${g(r.emptyWeightG)} and full amount ${g(r.fullFilamentG)}</label>
      <button class="btn btn-primary" id="calc-apply-btn">Apply ${g(r.remainingG)} to ${escapeHtml(s.name)}</button>`
        : '<div class="settings-hint">Choosing a spool loads its empty weight, size and material into the calculator.</div>'
    }`;
  ($('calc-spool') as HTMLSelectElement).addEventListener('change', (e) => {
    calcSpoolId = (e.target as HTMLSelectElement).value;
    const chosen = spoolById(calcSpoolId);
    if (chosen) {
      // The calculator knows base materials (PLA, PLA+, PETG, …): "PLA Silk" → PLA.
      const up = chosen.material.toUpperCase();
      setSpoolCalcParams({
        emptyWeight: chosen.tareWeightG ?? undefined,
        fullWeight: chosen.tareWeightG != null ? chosen.tareWeightG + chosen.netWeightG : undefined,
        material: up === 'PLA+' ? 'PLA+' : up.split(/[\s-]/)[0],
        filamentDiameter: chosen.diameterMm,
      });
    }
    renderCalcApply();
  });
  $('calc-also')?.addEventListener('change', (e) => {
    calcAlsoSpoolData = (e.target as HTMLInputElement).checked;
  });
  $('calc-apply-btn')?.addEventListener('click', () => void applyCalc());
}

async function applyCalc(): Promise<void> {
  const s = spoolById(calcSpoolId);
  const r = calcResult;
  if (!s || !r) return;
  const ok = await confirmDialog({
    title: `Update ${s.name}?`,
    message:
      `Remaining: ${g(remaining(s))} → ${g(r.remainingG)}` +
      (calcAlsoSpoolData
        ? `\nEmpty spool ${g(r.emptyWeightG)}, full amount ${g(r.fullFilamentG)}`
        : ''),
    confirmLabel: 'Apply',
  });
  if (!ok) return;
  // Spool data first: the remaining amount is capped at the spool's full amount.
  if (calcAlsoSpoolData) {
    if (r.fullFilamentG < 1) return toast('The full amount must be more than 0 g', 'error');
    const res = await api(`/api/spools/${s.id}`, {
      tareWeightG: Math.round(r.emptyWeightG),
      netWeightG: Math.round(r.fullFilamentG),
    });
    if (!res.ok) return;
  }
  const net = calcAlsoSpoolData ? Math.round(r.fullFilamentG) : s.netWeightG;
  if (r.remainingG > net) {
    toast(`More than the spool's full amount (${g(net)}) — set to full`, 'warning');
  }
  const res = await api(`/api/spools/${s.id}/remaining`, {
    remainingG: Math.min(Math.round(r.remainingG), net),
  });
  if (res.ok) toast(`${s.name}: ${g(Math.min(r.remainingG, net))} remaining`, 'success');
}

document.addEventListener('spoolcalc:change', (e) => {
  calcResult = (e as CustomEvent<SpoolCalcResult>).detail;
  renderCalcApply();
});

// ── Filament page sub-tabs (Spools | Spool calculator) ──

// ── Statistics tab (spool-stats.ts) ──

let fullHistory: UsageRecord[] | null = null;
let historyTimer: ReturnType<typeof setTimeout> | null = null;

function statsVisible(): boolean {
  return (
    !$('fpanel-stats')?.classList.contains('hidden') &&
    !$('tools-tab-content')?.classList.contains('hidden')
  );
}

async function refreshStats(): Promise<void> {
  if (!statsVisible()) return;
  try {
    const res = await fetchTimeout('/api/spools/history');
    if (res.ok) fullHistory = ((await res.json()) as { history: UsageRecord[] }).history;
  } catch {
    /* keep what we had; fall back to the snapshot's latest 100 */
  }
  renderSpoolStats(snap.spools, fullHistory ?? snap.history);
}

/** Inventory changed: redraw now, refetch the full history a little later (once). */
function statsOnSnapshot(): void {
  if (!statsVisible()) return;
  renderSpoolStats(snap.spools, fullHistory ?? snap.history);
  if (historyTimer) return;
  historyTimer = setTimeout(() => {
    historyTimer = null;
    void refreshStats();
  }, 5000);
}

function showFilamentTab(tab: string): void {
  const which = tab === 'calc' || tab === 'stats' ? tab : 'spools';
  document.querySelectorAll<HTMLElement>('.filament-tab').forEach((b) => {
    const on = b.dataset.ftab === which;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
  });
  $('fpanel-spools')?.classList.toggle('hidden', which !== 'spools');
  $('fpanel-calc')?.classList.toggle('hidden', which !== 'calc');
  $('fpanel-stats')?.classList.toggle('hidden', which !== 'stats');
  if (which === 'stats') void refreshStats();
  // The header's spool actions belong to the Spools tab.
  document.querySelector('.filament-head-actions')?.classList.toggle('hidden', which !== 'spools');
}

function initFilamentTabs(): void {
  const nav = document.querySelector<HTMLElement>('.filament-tabs');
  if (!nav) return;
  showFilamentTab(loadUISettings().filamentTab);
  // The Filament page itself opening (main tab switch) with Statistics selected.
  const page = $('tools-tab-content');
  if (page) {
    new MutationObserver(() => {
      if (statsVisible()) void refreshStats();
    }).observe(page, { attributes: true, attributeFilter: ['class'] });
  }
  nav.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-ftab]');
    if (!b) return;
    showFilamentTab(b.dataset.ftab!);
    saveUISettings({ filamentTab: b.dataset.ftab! });
  });
  // Arrow keys move between tabs (WAI-ARIA tabs pattern).
  nav.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const tabs = Array.from(nav.querySelectorAll<HTMLElement>('[data-ftab]'));
    const i = tabs.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    next.focus();
    next.click();
  });
}

/** Deep links (a scanned spool) always land on the Spools tab. */
function showSpoolsTab(): void {
  showFilamentTab('spools');
}

// ── init ──

export function initSpools(c: CommandSender): void {
  client = c;
  initFilamentTabs();
  const m = /^\/spool\/([a-f0-9]{10})\/?$/.exec(location.pathname);
  if (m) pendingDeepLink = m[1];

  const controls = $('spool-controls');
  if (controls) {
    controls.innerHTML = `
      <input type="search" id="spool-filter" class="log-filter-input" placeholder="Filter spools…" aria-label="Filter spools">
      <label class="spool-sort-label">Sort
        <select id="spool-sort" class="log-select" aria-label="Sort spools">${SORTS.map((o) => `<option value="${o.key}" ${o.key === sortKey ? 'selected' : ''}>${o.label}</option>`).join('')}</select>
      </label>
      <label class="toggle-inline"><input type="checkbox" id="spool-show-archived"> Show archived</label>
      <div id="spool-material" class="type-chips" role="group" aria-label="Filter by type"></div>`;
    $('spool-sort').addEventListener('change', (e) => {
      sortKey = (e.target as HTMLSelectElement).value;
      saveListSelect('spools-sort', sortKey);
      renderList();
    });
    $('spool-material').addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-material]');
      if (!b) return;
      materialFilter = b.dataset.material ?? '';
      saveListSelect('spools-material', materialFilter);
      renderList();
    });
    $('spool-filter').addEventListener('input', (e) => {
      filterText = (e.target as HTMLInputElement).value;
      renderList();
    });
    $('spool-show-archived').addEventListener('change', (e) => {
      showArchived = (e.target as HTMLInputElement).checked;
      renderList();
    });
  }
  $('spool-add-btn')?.addEventListener('click', () => openEditor());
  $('spool-photo-btn')?.addEventListener('click', () => openEditor(undefined, true));
  void checkVision();
  const scanBtn = $('spool-scan-btn');
  if (scanBtn && scannerSupported()) {
    scanBtn.classList.remove('hidden');
    scanBtn.addEventListener('click', () => void openScanner());
  }
  $('spool-list')?.addEventListener('click', (e) => {
    const mb = (e.target as HTMLElement).closest<HTMLElement>('[data-merge]');
    if (mb) {
      void mergeDuplicates(mb.dataset.merge!, (mb.dataset.ids ?? '').split(',').filter(Boolean));
      return;
    }
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    const s = spoolById(btn?.closest<HTMLElement>('[data-id]')?.dataset.id);
    if (!btn || !s) return;
    if (btn.dataset.act === 'edit') openEditor(s);
    else if (btn.dataset.act === 'refill') openRefill(s);
    else if (btn.dataset.act === 'nextroll') void nextRoll(s);
    else if (btn.dataset.act === 'archive') {
      void api(`/api/spools/${s.id}/archive`, { archived: true }).then((res) => {
        if (res.ok) toast(`${s.name} archived — it still counts in the statistics`, 'success');
      });
    } else if (btn.dataset.act === 'qr') void openQr(s);
    else if (btn.dataset.act === 'load') openLoadSheet(s);
  });
  $('spool-slots')?.addEventListener('change', (e) => {
    const sel = (e.target as HTMLElement).closest<HTMLSelectElement>('select[data-slot]');
    if (sel) void assign(sel.dataset.slot!, sel.value || null);
  });
  $('spool-slots')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-write]');
    const key = btn?.dataset.write;
    const s = key ? spoolForTray(key) : undefined;
    if (key && s && writeSlot(key, s)) toast(`${slotLabel(key)} set to ${s.name}`, 'success');
  });
  void loadSpools();
}
