/**
 * Pause schedule — pause a running print during set hours (e.g. quiet nights) and resume
 * it afterwards. One window per day of the week, each with its own on/off and times; a
 * window that ends earlier than it starts runs past midnight (Mon 23:00 → Tue 07:00 is
 * Monday's window).
 *
 *   GET  /api/schedule          — { config, status }
 *   POST /api/schedule          — save config (partial)
 *   POST /api/schedule/skip     — skip the current or next window once
 *   POST /api/schedule/unskip   — undo a skip
 *
 * THIS MODULE COMMANDS THE PRINTER: pause (1021) at the start of a window and — because
 * the user chose auto-resume — resume (1023) at its end. That is the whole feature, and it
 * is opt-in (off until enabled in Settings). The guard rails:
 * - it only resumes a print IT paused, and only if that print is still paused;
 * - a print you resume by hand during a window is left alone for the rest of that window;
 * - a print that will finish within `finishGraceMin` minutes is not paused at all;
 * - never during a printer exception, never when the print is not running;
 * - each command is sent at most twice per window (one retry), then it gives up and says so.
 *
 * Times are wall-clock in `timeZone` (the browser's, saved with the schedule), not the
 * server's — this host runs on UTC.
 */

import { EventEmitter } from 'events';
import type { IncomingMessage, ServerResponse } from 'http';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import type { StateStore } from './state-store.js';
import type { MqttBridge } from './mqtt-bridge.js';
import { getLogger } from './logger.js';

const log = getLogger('Schedule');

export const DAY_NAMES = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];

export interface DayWindow {
  enabled: boolean;
  /** "HH:MM", 24 h */
  start: string;
  end: string;
}

export interface ScheduleConfig {
  enabled: boolean;
  /** Index 0 = Monday … 6 = Sunday. */
  days: DayWindow[];
  /** Don't pause a print that will finish within this many minutes. 0 = always pause. */
  finishGraceMin: number;
  /** IANA zone the times are in, e.g. "Europe/Amsterdam". */
  timeZone: string;
  /** Switch the printer light off during a window (and back on after, if it was on). */
  lightOff: boolean;
  /** A print left running because it finishes within the grace time → Silent speed mode. */
  silentWhenFinishing: boolean;
}

interface ScheduleState {
  /** Occurrence ("<day>@YYYY-MM-DD") the user chose to skip. */
  skip: string | null;
  /** The occurrence we paused the print for, and which file. */
  pausedFor: { occ: string; filename: string; at: number; resumeSent?: boolean } | null;
  /** Occurrences already acted on (paused, overridden, or left to finish). */
  handled: string[];
  /** Commands sent per occurrence, for the retry limit. */
  attempts: Record<string, number>;
  /** The window we switched the light off for, and whether to switch it back on. */
  lightFor?: { occ: string; restore: boolean } | null;
  /** We switched this print to Silent for this window; the mode to put back afterwards. */
  silentFor?: { occ: string; filename: string; restoreMode: number } | null;
}

export interface Occurrence {
  key: string;
  day: number;
  /** Epoch ms of the window's start and end. */
  start: number;
  end: number;
}

// ── time-zone maths (exported for tests) ──

function parts(
  t: number,
  tz: string,
): { y: number; mo: number; d: number; wd: number; h: number; mi: number } {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const wd = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday);
  return { y: +p.year, mo: +p.month, d: +p.day, wd, h: +p.hour, mi: +p.minute };
}

/** Epoch ms for a wall-clock time in `tz` (DST-correct to the minute). */
export function zonedTime(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  tz: string,
): number {
  let t = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 2; i++) {
    const p = parts(t, tz);
    const shown = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
    t += Date.UTC(y, mo - 1, d, h, mi) - shown;
  }
  return t;
}

const toMin = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/** The occurrence (if any) whose window contains `t`, plus the next one to start after `t`. */
export function occurrencesAround(
  cfg: ScheduleConfig,
  t: number,
): { current: Occurrence | null; next: Occurrence | null } {
  const list: Occurrence[] = [];
  // Yesterday (an overnight window still running) through a week ahead.
  for (let off = -1; off <= 7; off++) {
    const p = parts(t + off * 86_400_000, cfg.timeZone);
    const day = p.wd;
    const w = cfg.days[day];
    if (!w?.enabled || w.start === w.end) continue;
    const s = toMin(w.start);
    const e = toMin(w.end);
    const start = zonedTime(p.y, p.mo, p.d, Math.floor(s / 60), s % 60, cfg.timeZone);
    const endDay = e > s ? p : parts(start + 86_400_000, cfg.timeZone);
    const end = zonedTime(endDay.y, endDay.mo, endDay.d, Math.floor(e / 60), e % 60, cfg.timeZone);
    const key = `${day}@${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
    list.push({ key, day, start, end });
  }
  list.sort((a, b) => a.start - b.start);
  const current = list.find((o) => o.start <= t && t < o.end) ?? null;
  const next = list.find((o) => o.start > t) ?? null;
  return { current, next };
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function defaultSchedule(): ScheduleConfig {
  return {
    enabled: false,
    days: DAY_NAMES.map(() => ({ enabled: false, start: '23:00', end: '07:00' })),
    finishGraceMin: 30,
    timeZone: 'Europe/Amsterdam',
    lightOff: false,
    silentWhenFinishing: true,
  };
}

/** Merge an untrusted body onto `base`. Returns an error message on bad input. */
export function applyScheduleConfig(base: ScheduleConfig, body: unknown): ScheduleConfig | string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'Invalid body';
  const b = body as Record<string, unknown>;
  const next: ScheduleConfig = { ...base, days: base.days.map((d) => ({ ...d })) };
  if ('enabled' in b) {
    if (typeof b.enabled !== 'boolean') return 'enabled must be true or false';
    next.enabled = b.enabled;
  }
  if ('days' in b) {
    if (!Array.isArray(b.days) || b.days.length !== 7)
      return 'days must list 7 days (Monday first)';
    for (let i = 0; i < 7; i++) {
      const d = b.days[i] as Record<string, unknown>;
      if (typeof d !== 'object' || d === null) return `day ${i} is invalid`;
      if (typeof d.enabled !== 'boolean') return `${DAY_NAMES[i]}: enabled must be true or false`;
      if (typeof d.start !== 'string' || !HHMM.test(d.start))
        return `${DAY_NAMES[i]}: start must be HH:MM`;
      if (typeof d.end !== 'string' || !HHMM.test(d.end))
        return `${DAY_NAMES[i]}: end must be HH:MM`;
      if (d.enabled && d.start === d.end) return `${DAY_NAMES[i]}: start and end are the same`;
      next.days[i] = { enabled: d.enabled, start: d.start, end: d.end };
    }
  }
  if ('finishGraceMin' in b) {
    const g = b.finishGraceMin;
    if (typeof g !== 'number' || !Number.isInteger(g) || g < 0 || g > 600) {
      return 'finishGraceMin must be 0–600 minutes';
    }
    next.finishGraceMin = g;
  }
  if ('silentWhenFinishing' in b) {
    if (typeof b.silentWhenFinishing !== 'boolean')
      return 'silentWhenFinishing must be true or false';
    next.silentWhenFinishing = b.silentWhenFinishing;
  }
  if ('lightOff' in b) {
    if (typeof b.lightOff !== 'boolean') return 'lightOff must be true or false';
    next.lightOff = b.lightOff;
  }
  if ('timeZone' in b) {
    if (typeof b.timeZone !== 'string') return 'timeZone must be a string';
    try {
      new Intl.DateTimeFormat('en', { timeZone: b.timeZone });
    } catch {
      return 'Unknown time zone';
    }
    next.timeZone = b.timeZone;
  }
  return next;
}

// ── the scheduler ──

/** What the service should do this tick. Pure, so the rules can be tested. */
export type Decision =
  | { act: 'none' }
  | { act: 'pause'; occ: Occurrence }
  | { act: 'resume'; occ: string; reason: 'window-ended' | 'skipped' }
  | { act: 'leave'; occ: Occurrence; reason: 'finishing' | 'manual-resume' };

export interface PrinterView {
  printing: boolean;
  paused: boolean;
  exception: boolean;
  filename: string;
  remainingSec: number | null;
  /** gcode_move.speed_mode: 0 Silent, 1 Balanced, 2 Sport, 3 Ludicrous. */
  speedMode?: number | null;
}

export function decide(
  cfg: ScheduleConfig,
  st: ScheduleState,
  p: PrinterView,
  now: number,
): Decision {
  const { current } = occurrencesAround(cfg, now);

  // Our pause is over: window ended, the schedule was turned off, or it was skipped.
  if (st.pausedFor) {
    const ours = st.pausedFor;
    const stillInWindow = cfg.enabled && current?.key === ours.occ && st.skip !== ours.occ;
    if (!stillInWindow && p.paused && !p.exception && p.filename === ours.filename) {
      return {
        act: 'resume',
        occ: ours.occ,
        reason: st.skip === ours.occ ? 'skipped' : 'window-ended',
      };
    }
    return { act: 'none' };
  }

  if (!cfg.enabled || !current) return { act: 'none' };
  if (st.skip === current.key || st.handled.includes(current.key)) return { act: 'none' };
  if (!p.printing || p.exception) return { act: 'none' };
  if (p.paused) return { act: 'none' }; // paused by someone/something else — not ours to manage
  if (
    cfg.finishGraceMin > 0 &&
    p.remainingSec !== null &&
    p.remainingSec <= cfg.finishGraceMin * 60
  ) {
    return { act: 'leave', occ: current, reason: 'finishing' };
  }
  return { act: 'pause', occ: current };
}

const MAX_ATTEMPTS = 2;
/** CC2 method 1031, set speed mode: { mode: 0 Silent | 1 Balanced | 2 Sport | 3 Ludicrous }. */
const SET_SPEED_MODE = 1031;

export interface ScheduleEvent {
  kind: 'paused' | 'resumed' | 'left-running' | 'failed' | 'skipped';
  message: string;
}

export class PrintSchedule extends EventEmitter {
  private cfg: ScheduleConfig;
  private st: ScheduleState = { skip: null, pausedFor: null, handled: [], attempts: {} };
  private timer: ReturnType<typeof setInterval>;
  /** Sent, waiting to see the printer change state before judging again. */
  private pendingUntil = 0;

  constructor(
    private store: StateStore,
    private bridge: MqttBridge,
    private path: string,
    private now: () => number = Date.now,
  ) {
    super();
    this.cfg = defaultSchedule();
    try {
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as {
        config?: unknown;
        state?: Partial<ScheduleState>;
      };
      const c = applyScheduleConfig(defaultSchedule(), raw.config ?? {});
      if (typeof c !== 'string') this.cfg = c;
      if (raw.state) this.st = { ...this.st, ...raw.state };
    } catch {
      /* first run */
    }
    this.timer = setInterval(() => this.tick(), 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ config: this.cfg, state: this.st }, null, 2));
      renameSync(tmp, this.path);
    } catch (err) {
      log.warn(`Could not save schedule: ${(err as Error).message}`);
    }
  }

  private printer(): PrinterView {
    const ms = this.store.status?.machine_status;
    const sub = ms?.sub_status ?? 0;
    return {
      printing: ms?.status === 2,
      paused: sub === 2501 || sub === 2502,
      exception: (ms?.exception_status?.length ?? 0) > 0 || sub === 2505,
      filename: this.store.status?.print_status?.filename ?? '',
      remainingSec: this.store.status?.print_status?.remaining_time_sec ?? null,
      speedMode:
        (this.store.status?.gcode_move as { speed_mode?: number } | undefined)?.speed_mode ?? null,
    };
  }

  private fmt(t: number): string {
    return new Date(t).toLocaleTimeString('en-GB', {
      timeZone: this.cfg.timeZone,
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  private event(kind: ScheduleEvent['kind'], message: string): void {
    log.info(message);
    this.emit('event', { kind, message } satisfies ScheduleEvent);
  }

  /** Forget occurrences that are over, so the state stays small. */
  private prune(): void {
    const today = new Date(this.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    const keep = (k: string) => (k.split('@')[1] ?? '') >= today;
    this.st.handled = this.st.handled.filter(keep);
    this.st.attempts = Object.fromEntries(
      Object.entries(this.st.attempts).filter(([k]) => keep(k)),
    );
    if (this.st.skip && !keep(this.st.skip)) this.st.skip = null;
  }

  tick(): void {
    if (!this.bridge.isConnected || !this.store.status) return;
    const now = this.now();
    if (now < this.pendingUntil) return;
    const p = this.printer();
    this.lightTick(now, p);
    this.silentTick(now, p);

    // Our paused print is running again (our resume, or by hand) or has ended: done with it.
    const ours = this.st.pausedFor;
    if (ours && (!p.printing || !p.paused || p.filename !== ours.filename)) {
      if (!ours.resumeSent && p.printing && !p.paused && p.filename === ours.filename) {
        this.event('resumed', 'Print resumed by hand — the schedule leaves it running');
      }
      this.st.pausedFor = null;
      this.save();
      this.emit('change');
      return;
    }

    const d = decide(this.cfg, this.st, p, now);
    switch (d.act) {
      case 'none':
        return;
      case 'leave': {
        this.st.handled.push(d.occ.key);
        // Quiet it down instead: Silent mode for the rest of this print in the window.
        let silent = '';
        if (this.cfg.silentWhenFinishing && d.reason === 'finishing' && p.speedMode !== 0) {
          this.st.silentFor = {
            occ: d.occ.key,
            filename: p.filename,
            restoreMode: p.speedMode ?? 1,
          };
          this.bridge.sendCommand(SET_SPEED_MODE, { mode: 0 });
          silent = ' in Silent mode';
        }
        this.event(
          'left-running',
          `Pause window started, but the print finishes within ${this.cfg.finishGraceMin} min — left running${silent}`,
        );
        break;
      }
      case 'pause': {
        const n = (this.st.attempts[d.occ.key] ?? 0) + 1;
        this.st.attempts[d.occ.key] = n;
        if (n > MAX_ATTEMPTS) {
          this.st.handled.push(d.occ.key);
          this.event('failed', 'Scheduled pause did not take effect — giving up for this window');
          break;
        }
        this.bridge.sendCommand(1021, {});
        this.st.pausedFor = { occ: d.occ.key, filename: p.filename, at: now };
        this.st.handled.push(d.occ.key);
        this.pendingUntil = now + 60_000;
        this.event('paused', `Print paused by schedule until ${this.fmt(d.occ.end)}`);
        break;
      }
      case 'resume': {
        const n = (this.st.attempts[`resume:${d.occ}`] ?? 0) + 1;
        this.st.attempts[`resume:${d.occ}`] = n;
        if (n > MAX_ATTEMPTS) {
          this.st.pausedFor = null;
          this.event('failed', 'Scheduled resume did not take effect — resume the print by hand');
          break;
        }
        this.bridge.sendCommand(1023, {});
        if (this.st.pausedFor) this.st.pausedFor.resumeSent = true;
        this.pendingUntil = now + 60_000;
        this.event(
          'resumed',
          d.reason === 'skipped'
            ? 'Pause skipped — print resumed'
            : 'Pause window over — print resumed',
        );
        break;
      }
    }
    this.prune();
    this.save();
    this.emit('change');
  }

  /**
   * Light: off when a window starts (once nothing is actively printing), back on when it
   * ends — only if it was on before, so a light you keep off stays off. A skipped window
   * leaves the light alone too.
   */
  private lightTick(now: number, p: PrinterView): void {
    const { current } = occurrencesAround(this.cfg, now);
    const active =
      this.cfg.enabled && this.cfg.lightOff && current && this.st.skip !== current.key
        ? current
        : null;
    const ledOn = (this.store.status as { led?: { status?: number } } | null)?.led?.status === 1;
    const lf = this.st.lightFor ?? null;
    if (active && lf?.occ !== active.key) {
      // A print still running (left running near its end) keeps the light: the AI monitor
      // needs it (light-keeper.ts). Switch off once it is paused or over.
      if (p.printing && !p.paused) return;
      this.st.lightFor = { occ: active.key, restore: ledOn };
      if (ledOn) {
        this.bridge.sendCommand(1029, { power: 0 });
        log.info('Light switched off for the pause window');
      }
      this.save();
    } else if (!active && lf) {
      this.st.lightFor = null;
      if (lf.restore && !ledOn) {
        this.bridge.sendCommand(1029, { power: 1 });
        log.info('Light switched back on after the pause window');
      }
      this.save();
    }
  }

  /**
   * Put the speed mode back once the window ends or the print is over — but only if the
   * printer is still in Silent, so a mode someone chose meanwhile is left alone.
   */
  private silentTick(now: number, p: PrinterView): void {
    const sf = this.st.silentFor;
    if (!sf) return;
    const { current } = occurrencesAround(this.cfg, now);
    const windowOver = current?.key !== sf.occ;
    const printOver = !p.printing || p.filename !== sf.filename;
    if (!windowOver && !printOver) return;
    this.st.silentFor = null;
    if (p.speedMode === 0 && sf.restoreMode !== 0) {
      this.bridge.sendCommand(SET_SPEED_MODE, { mode: sf.restoreMode });
      log.info(
        `Speed mode restored after the pause window (${printOver ? 'print ended' : 'window over'})`,
      );
    }
    this.save();
  }

  /** The window containing `t` and the next one, when the schedule is on (power-manager.ts). */
  windowsAround(t: number): { current: Occurrence | null; next: Occurrence | null } {
    return this.cfg.enabled ? occurrencesAround(this.cfg, t) : { current: null, next: null };
  }

  /** Is `t` inside an enabled pause window? (scheduled-start.ts refuses those times) */
  isPauseAt(t: number): boolean {
    return this.cfg.enabled && occurrencesAround(this.cfg, t).current !== null;
  }

  /** "Thu 19 Nov 23:00" in the schedule's time zone — the user's, not the host's UTC. */
  formatWhen(t: number): string {
    return new Date(t).toLocaleString('en-GB', {
      timeZone: this.cfg.timeZone,
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  /** Re-check soon after a print event rather than waiting up to 30 s. */
  nudge(): void {
    setTimeout(() => this.tick(), 2000).unref?.();
  }

  status() {
    const now = this.now();
    const { current, next } = occurrencesAround(this.cfg, now);
    const upcoming = current && !this.st.handled.includes(current.key) ? current : next;
    return {
      enabled: this.cfg.enabled,
      /** The banner uses it to hide a pause the print will finish before (or within). */
      finishGraceMin: this.cfg.finishGraceMin,
      inWindow: !!current,
      current: current ? { ...current, skipped: this.st.skip === current.key } : null,
      next: next ? { ...next, skipped: this.st.skip === next.key } : null,
      /** The occurrence Skip would apply to. */
      skipTarget: this.st.pausedFor ? this.st.pausedFor.occ : (upcoming?.key ?? null),
      skipped: this.st.skip,
      pausedBySchedule: this.st.pausedFor
        ? { ...this.st.pausedFor, until: current?.end ?? null }
        : null,
    };
  }

  handleApi(req: IncomingMessage, res: ServerResponse): boolean {
    const path = (req.url || '').split('?')[0];
    // Exact prefix: a bare startsWith('/api/schedule') also swallowed /api/scheduled-start
    // (scheduled-start.ts, routed after this) and answered it "Not found".
    if (path !== '/api/schedule' && !path.startsWith('/api/schedule/')) return false;
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (path === '/api/schedule' && req.method === 'GET') {
      send(200, { config: this.cfg, status: this.status(), dayNames: DAY_NAMES });
      return true;
    }
    if (req.method !== 'POST') {
      send(405, { error: 'Method not allowed' });
      return true;
    }
    let raw = '';
    req.on('data', (c: Buffer) => {
      raw += c.toString('utf-8');
    });
    req.on('end', () => {
      if (raw.length > 8192) return send(413, { error: 'Body too large' });
      let body: unknown = {};
      try {
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        return send(400, { error: 'Invalid JSON' });
      }
      if (path === '/api/schedule') {
        const next = applyScheduleConfig(this.cfg, body);
        if (typeof next === 'string') return send(400, { error: next });
        this.cfg = next;
        this.save();
        this.emit('change');
        log.info(
          `Schedule ${next.enabled ? 'enabled' : 'disabled'} (${next.days.filter((d) => d.enabled).length} days)`,
        );
        this.nudge();
        return send(200, { config: this.cfg, status: this.status() });
      }
      if (path === '/api/schedule/skip') {
        const target = this.status().skipTarget;
        if (!target) return send(409, { error: 'No pause scheduled to skip' });
        this.st.skip = target;
        this.save();
        this.emit('change');
        this.event(
          'skipped',
          this.st.pausedFor
            ? 'Pause skipped — resuming the print'
            : 'Next scheduled pause will be skipped',
        );
        this.pendingUntil = 0;
        this.tick();
        return send(200, { status: this.status() });
      }
      if (path === '/api/schedule/unskip') {
        this.st.skip = null;
        this.save();
        this.emit('change');
        return send(200, { status: this.status() });
      }
      send(404, { error: 'Not found' });
    });
    return true;
  }
}
