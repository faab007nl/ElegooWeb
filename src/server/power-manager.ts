/**
 * Printer power through a TP-Link Tapo smart plug (tapo.ts).
 *
 *   GET  /api/power             — { configured, plug, settings, pending, last }
 *   POST /api/power             — { on: boolean, force?: boolean }   (the header button)
 *   POST /api/power/settings    — partial settings
 *
 * THIS MODULE CUTS POWER TO A PHYSICAL MACHINE. Switching ON is the safe direction and is
 * never refused. Switching OFF is refused while the printer is printing, paused, busy or
 * flashing firmware, whatever asked for it. On top of that, automation (never a human)
 * also waits for:
 * - a known printer state — a printer we cannot see (MQTT down) is not switched off;
 * - the nozzle below `maxNozzleC`, so the hotend fan has cooled it (no heat creep);
 * - no scheduled start before the printer would be switched back on.
 * A human can override the "unknown state" and "nozzle still hot" checks with `force`
 * (the button asks first); never the printing / paused / firmware ones.
 *
 * Automation, both opt-in in Settings:
 * - Auto-off after a completed print, `delayMin` (5) minutes later.
 * - Pause schedule: off `marginMin` (5) after a pause window starts (only an idle printer —
 *   a print the schedule paused keeps its power), and back on `marginMin` before the window
 *   ends, only if this module switched it off.
 * - A scheduled start always gets the printer switched on `marginMin` before its time.
 *
 * Energy: the plug's live power (P110/P115; a P100 has no meter) is sampled every 30 s and
 * integrated, so a print report can say how much energy that print took (`energyBetween`).
 */

import { EventEmitter } from 'events';
import type { IncomingMessage, ServerResponse } from 'http';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import type { StateStore, PrintEvent } from './state-store.js';
import type { MqttBridge } from './mqtt-bridge.js';
import type { Occurrence } from './print-schedule.js';
import { type PlugInfo, TapoPlug } from './tapo.js';
import { getLogger } from './logger.js';
import { printerActivity, type PrinterActivity } from '../print-queue-shared.js';
import { isOtaSubStatus } from '../types.js';

const log = getLogger('Power');

export interface PowerSettings {
  /** Switch off after a completed print. */
  autoOffAfterPrint: boolean;
  /** Minutes after the print completes. */
  delayMin: number;
  /** Switch off / on around the pause-schedule windows. */
  followSchedule: boolean;
  /** Minutes after a window starts (off) and before it ends or a scheduled start (on). */
  marginMin: number;
  /** Automation waits until the nozzle is below this (°C). */
  maxNozzleC: number;
  /** Electricity price per kWh, for the cost in print reports. Null = not shown. */
  pricePerKwh: number | null;
}

export function defaultPowerSettings(): PowerSettings {
  return {
    autoOffAfterPrint: false,
    delayMin: 5,
    followSchedule: false,
    marginMin: 5,
    maxNozzleC: 50,
    pricePerKwh: null,
  };
}

/** Merge an untrusted object onto `base`. Returns the error message on bad input. */
export function applyPowerSettings(base: PowerSettings, body: unknown): PowerSettings | string {
  if (!body || typeof body !== 'object') return 'settings must be an object';
  const b = body as Record<string, unknown>;
  const next = { ...base };
  for (const k of ['autoOffAfterPrint', 'followSchedule'] as const) {
    if (k in b) {
      if (typeof b[k] !== 'boolean') return `${k} must be true or false`;
      next[k] = b[k];
    }
  }
  for (const [k, min, max] of [
    ['delayMin', 1, 120],
    ['marginMin', 1, 60],
    ['maxNozzleC', 35, 120],
  ] as const) {
    if (k in b) {
      const v = b[k];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
        return `${k} must be a whole number ${min}–${max}`;
      next[k] = v;
    }
  }
  if ('pricePerKwh' in b) {
    const v = b.pricePerKwh;
    if (v === null || v === '') next.pricePerKwh = null;
    else if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100)
      return 'pricePerKwh must be a number 0–100, or empty';
    else next.pricePerKwh = v;
  }
  return next;
}

export interface PrinterView {
  /** MQTT connected and a status received — the state below is current. */
  known: boolean;
  activity: PrinterActivity;
  ota: boolean;
  nozzleC: number | null;
}

/**
 * May the printer be switched off now? Null = yes, otherwise why not. `hard` reasons can
 * never be overridden; the others can by a human (`force`). Exported for tests.
 */
export function offBlocker(
  p: PrinterView,
  maxNozzleC: number,
): { reason: string; hard: boolean } | null {
  if (p.known) {
    if (p.ota) return { reason: 'the printer is updating its firmware', hard: true };
    if (p.activity === 'printing') return { reason: 'a print is running', hard: true };
    if (p.activity === 'paused') return { reason: 'a print is paused', hard: true };
    if (p.activity === 'busy') return { reason: 'the printer is busy', hard: true };
    if (p.nozzleC !== null && p.nozzleC >= maxNozzleC)
      return { reason: `the nozzle is still ${Math.round(p.nozzleC)} °C`, hard: false };
    return null;
  }
  return { reason: 'the printer’s state is unknown (not connected)', hard: false };
}

export interface PowerSample {
  t: number;
  w: number;
}

export interface EnergyUse {
  wh: number;
  avgW: number;
  peakW: number;
  /** Share of the window the samples cover, 0..1. */
  coverage: number;
}

/** Trapezoid integration of samples over [from, to]. Gaps over 3 min are not bridged. */
export function integrate(samples: PowerSample[], from: number, to: number): EnergyUse | null {
  const s = samples.filter((x) => x.t >= from && x.t <= to);
  if (s.length < 2 || to <= from) return null;
  let wh = 0;
  let covered = 0;
  for (let i = 1; i < s.length; i++) {
    const dt = s[i].t - s[i - 1].t;
    if (dt <= 0 || dt > 180_000) continue;
    wh += ((s[i].w + s[i - 1].w) / 2) * (dt / 3_600_000);
    covered += dt;
  }
  if (!covered) return null;
  return {
    wh: Math.round(wh * 10) / 10,
    avgW: Math.round(wh / (covered / 3_600_000)),
    peakW: Math.max(...s.map((x) => x.w)),
    coverage: Math.min(1, covered / (to - from)),
  };
}

export interface PowerEvent {
  kind: 'off' | 'on' | 'skipped' | 'failed';
  message: string;
}

interface PlugState {
  reachable: boolean;
  on: boolean | null;
  watts: number | null;
  model: string;
  nickname: string;
  error: string;
  at: number;
}

interface Pending {
  why: 'print' | 'schedule';
  at: number;
  /** Pause-window key, for `why: 'schedule'`. */
  occ?: string;
  /** Give up after this. */
  until: number;
  /** "waiting" reason already reported. */
  reported?: string;
}

const KEEP_SAMPLES_MS = 4 * 86_400_000;

export class PowerManager extends EventEmitter {
  private settings = defaultPowerSettings();
  private plugState: PlugState = {
    reachable: false,
    on: null,
    watts: null,
    model: '',
    nickname: '',
    error: '',
    at: 0,
  };
  private samples: PowerSample[] = [];
  private pending: Pending | null = null;
  /** Pause windows we switched off for (key), to switch back on at their end. */
  private offFor: string | null = null;
  /** Windows already dealt with, so a manual "on" inside one is respected. */
  private handled: string[] = [];
  /** Scheduled starts we already switched on for (their time). */
  private wokeFor = 0;
  private last: { at: number; kind: PowerEvent['kind']; message: string } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;

  constructor(
    private plug: TapoPlug | null,
    private store: StateStore,
    private bridge: MqttBridge,
    private path: string,
    private windows: (t: number) => { current: Occurrence | null; next: Occurrence | null },
    private scheduledStartAt: () => number | null,
    private now: () => number = Date.now,
  ) {
    super();
    try {
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as {
        settings?: unknown;
        offFor?: string | null;
        handled?: string[];
      };
      const s = applyPowerSettings(defaultPowerSettings(), raw.settings ?? {});
      if (typeof s !== 'string') this.settings = s;
      if (typeof raw.offFor === 'string') this.offFor = raw.offFor;
      if (Array.isArray(raw.handled)) this.handled = raw.handled.slice(-20);
    } catch {
      /* first run */
    }
    store.on('print_event', (e: PrintEvent) => this.onPrintEvent(e));
  }

  get configured(): boolean {
    return this.plug !== null;
  }

  /** For the header's service status: disabled | connecting | on | off | unreachable. */
  get serviceState(): string {
    if (!this.plug) return 'disabled';
    const p = this.plugState;
    if (!p.at) return 'connecting';
    if (!p.reachable) return 'unreachable';
    return p.on ? 'on' : 'off';
  }

  start(): void {
    if (!this.plug || this.timer) return;
    this.timer = setInterval(() => void this.tick(), 30_000);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.save();
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify(
          { settings: this.settings, offFor: this.offFor, handled: this.handled },
          null,
          2,
        ),
      );
      renameSync(tmp, this.path);
    } catch (err) {
      log.warn(`Could not save power settings: ${(err as Error).message}`);
    }
  }

  private report(kind: PowerEvent['kind'], message: string): void {
    this.last = { at: this.now(), kind, message };
    log.info(message);
    this.emit('event', { kind, message } satisfies PowerEvent);
    this.emit('change');
  }

  private printer(): PrinterView {
    const st = this.store.status;
    const ms = st?.machine_status;
    const known = this.bridge.isConnected && !!st;
    const t = st?.extruder?.temperature;
    return {
      known,
      activity: known ? printerActivity(ms?.status, ms?.sub_status) : 'unknown',
      ota: typeof ms?.sub_status === 'number' && isOtaSubStatus(ms.sub_status),
      nozzleC: typeof t === 'number' && Number.isFinite(t) ? t : null,
    };
  }

  private onPrintEvent(e: PrintEvent): void {
    if (e.type === 'print_started') {
      if (this.pending?.why === 'print') {
        this.pending = null;
        this.emit('change');
      }
      return;
    }
    if (e.type === 'print_completed' && this.plug && this.settings.autoOffAfterPrint) {
      const at = this.now() + this.settings.delayMin * 60_000;
      this.pending = { why: 'print', at, until: at + 45 * 60_000 };
      log.info(`Print complete — switching the printer off in ${this.settings.delayMin} min`);
      this.emit('change');
    }
  }

  // ── plug I/O ──

  private async refresh(): Promise<PlugInfo | null> {
    if (!this.plug) return null;
    try {
      const info = await this.plug.info();
      let watts: number | null = null;
      try {
        watts = info.on ? await this.plug.power() : 0;
      } catch {
        watts = null;
      }
      const now = this.now();
      if (watts !== null) {
        this.samples.push({ t: now, w: watts });
        const cut = now - KEEP_SAMPLES_MS;
        if ((this.samples[0]?.t ?? cut) < cut)
          this.samples = this.samples.filter((s) => s.t >= cut);
      }
      const changed = this.plugState.on !== info.on || !this.plugState.reachable;
      this.plugState = {
        reachable: true,
        on: info.on,
        watts,
        model: info.model,
        nickname: info.nickname,
        error: '',
        at: now,
      };
      this.emit(changed ? 'change' : 'power');
      return info;
    } catch (err) {
      const msg = (err as Error).message;
      if (this.plugState.reachable || this.plugState.error !== msg) {
        log.warn(`Smart plug unreachable: ${msg}`);
        this.plugState = { ...this.plugState, reachable: false, error: msg, at: this.now() };
        this.emit('change');
      }
      return null;
    }
  }

  private async switchTo(on: boolean): Promise<void> {
    if (!this.plug) throw new Error('No smart plug configured');
    await this.plug.setOn(on);
    this.plugState = { ...this.plugState, on, reachable: true, error: '' };
    if (!on) {
      // The meter reads 0 from here on; record the drop now so the integral ends cleanly.
      this.samples.push({ t: this.now(), w: 0 });
    }
    this.emit('change');
    setTimeout(() => void this.refresh(), 3000).unref?.();
  }

  // ── automation ──

  async tick(): Promise<void> {
    if (!this.plug || this.busy) return;
    this.busy = true;
    try {
      const info = await this.refresh();
      if (!info) return;
      const now = this.now();
      await this.wakeForScheduledStart(info, now);
      await this.scheduleTick(info, now);
      await this.pendingTick(info, now);
    } finally {
      this.busy = false;
    }
  }

  private async wakeForScheduledStart(info: PlugInfo, now: number): Promise<void> {
    const at = this.scheduledStartAt();
    if (!at || at === this.wokeFor || info.on) return;
    if (now < at - this.settings.marginMin * 60_000 || now > at) return;
    this.wokeFor = at;
    try {
      await this.switchTo(true);
      this.report('on', 'Printer switched on for the scheduled start');
    } catch (err) {
      this.report(
        'failed',
        `Could not switch the printer on for the scheduled start: ${(err as Error).message}`,
      );
    }
  }

  private async scheduleTick(info: PlugInfo, now: number): Promise<void> {
    const margin = this.settings.marginMin * 60_000;
    const { current } = this.windows(now);
    // Back on before the end of the window we switched off for.
    if (this.offFor && (!current || current.key !== this.offFor || now >= current.end - margin)) {
      const key = this.offFor;
      this.offFor = null;
      this.save();
      if (!info.on) {
        try {
          await this.switchTo(true);
          this.report('on', 'Pause window ending — printer switched back on');
        } catch (err) {
          this.offFor = key; // try again next tick
          this.report('failed', `Could not switch the printer back on: ${(err as Error).message}`);
        }
      }
      return;
    }
    if (!this.settings.followSchedule || !current || this.handled.includes(current.key)) return;
    if (now < current.start + margin || now >= current.end - margin) return;
    if (this.pending?.occ === current.key) return;
    this.pending = {
      why: 'schedule',
      occ: current.key,
      at: now,
      until: current.end - margin,
    };
    this.emit('change');
  }

  private async pendingTick(info: PlugInfo, now: number): Promise<void> {
    const p = this.pending;
    if (!p || now < p.at) return;
    const done = () => {
      if (p.occ) {
        this.handled = [...this.handled, p.occ].slice(-20);
        this.save();
      }
      this.pending = null;
      this.emit('change');
    };
    const label = p.why === 'print' ? 'after the print' : 'for the pause window';
    if (!info.on) return done(); // already off — nothing to do
    if (now > p.until) {
      this.report('skipped', `Left the printer on ${label}: ${p.reported ?? 'timed out'}`);
      return done();
    }
    // A print the schedule paused (or anything running) keeps its power for this window.
    const view = this.printer();
    const blocker = offBlocker(view, this.settings.maxNozzleC);
    if (p.why === 'schedule' && blocker?.hard) {
      this.report('skipped', `Left the printer on ${label}: ${blocker.reason}`);
      return done();
    }
    if (p.why === 'print' && blocker?.hard && view.activity !== 'busy') {
      this.report('skipped', `Left the printer on ${label}: ${blocker.reason}`);
      return done();
    }
    const startAt = this.scheduledStartAt();
    const backOnAt = p.why === 'schedule' ? p.until : Number.POSITIVE_INFINITY;
    const startBlock =
      startAt && startAt > now && startAt < backOnAt ? 'a print is scheduled to start' : null;
    const why = blocker?.reason ?? startBlock;
    if (why) {
      if (startBlock) {
        this.report('skipped', `Left the printer on ${label}: ${startBlock}`);
        return done();
      }
      if (p.reported !== why) {
        p.reported = why;
        log.info(`Waiting to switch off ${label}: ${why}`);
        this.emit('change');
      }
      return; // wait — nozzle cooling, printer reconnecting, …
    }
    try {
      await this.switchTo(false);
      if (p.why === 'schedule' && p.occ) this.offFor = p.occ;
      this.report(
        'off',
        p.why === 'print'
          ? `Printer switched off ${this.settings.delayMin} min after the print completed`
          : 'Pause window — printer switched off',
      );
      done();
    } catch (err) {
      this.report('failed', `Could not switch the printer off: ${(err as Error).message}`);
      done();
    }
  }

  // ── reporting ──

  energyBetween(from: number, to: number): (EnergyUse & { cost: number | null }) | null {
    const e = integrate(this.samples, from, to);
    if (!e) return null;
    const price = this.settings.pricePerKwh;
    return { ...e, cost: price === null ? null : Math.round((e.wh / 1000) * price * 100) / 100 };
  }

  status() {
    return {
      configured: this.configured,
      plug: this.plugState,
      settings: this.settings,
      pending: this.pending
        ? { why: this.pending.why, at: this.pending.at, waiting: this.pending.reported ?? null }
        : null,
      offForSchedule: this.offFor !== null,
      last: this.last,
    };
  }

  // ── HTTP ──

  handleApi(req: IncomingMessage, res: ServerResponse): boolean {
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/api/power' && path !== '/api/power/settings') return false;
    if (req.method === 'GET') {
      if (path !== '/api/power') return json(res, 405, { error: 'Method not allowed' });
      return json(res, 200, this.status());
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
    let raw = '';
    req.on('data', (c: Buffer) => {
      raw += c.toString();
      if (raw.length > 4096) req.destroy();
    });
    req.on('end', () => {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw || '{}') as Record<string, unknown>;
      } catch {
        json(res, 400, { error: 'Invalid JSON' });
        return;
      }
      if (path === '/api/power/settings') {
        const next = applyPowerSettings(this.settings, body);
        if (typeof next === 'string') {
          json(res, 400, { error: next });
          return;
        }
        this.settings = next;
        if (!next.autoOffAfterPrint && this.pending?.why === 'print') this.pending = null;
        if (!next.followSchedule && this.pending?.why === 'schedule') this.pending = null;
        this.save();
        this.emit('change');
        json(res, 200, this.status());
        return;
      }
      void this.manual(body, res);
    });
    return true;
  }

  private async manual(body: Record<string, unknown>, res: ServerResponse): Promise<void> {
    if (!this.plug) {
      json(res, 409, {
        error: 'No smart plug configured (set TAPO_IP, TAPO_EMAIL, TAPO_PASSWORD)',
      });
      return;
    }
    if (typeof body.on !== 'boolean') {
      json(res, 400, { error: 'on must be true or false' });
      return;
    }
    if (!body.on) {
      const b = offBlocker(this.printer(), this.settings.maxNozzleC);
      if (b && (b.hard || body.force !== true)) {
        log.info(`Manual switch-off refused: ${b.reason}`);
        json(res, 409, { error: `Not switching off: ${b.reason}`, canForce: !b.hard });
        return;
      }
    }
    try {
      await this.switchTo(body.on);
      // A human decided — automation stands down for now.
      this.pending = null;
      if (body.on) this.offFor = null;
      const now = this.now();
      const cur = this.windows(now).current;
      if (cur && !this.handled.includes(cur.key))
        this.handled = [...this.handled, cur.key].slice(-20);
      this.save();
      this.report(
        body.on ? 'on' : 'off',
        `Printer switched ${body.on ? 'on' : 'off'} from the dashboard`,
      );
      json(res, 200, this.status());
    } catch (err) {
      log.warn(`Manual switch ${body.on ? 'on' : 'off'} failed: ${(err as Error).message}`);
      json(res, 502, { error: `The plug did not switch: ${(err as Error).message}` });
    }
  }
}

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
  return true;
}
