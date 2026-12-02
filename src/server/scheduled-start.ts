/**
 * Scheduled start — start a print at a set time (e.g. so it finishes when you get home).
 *
 *   GET  /api/scheduled-start          — { pending, last }
 *   POST /api/scheduled-start          — { filename, source, config, at, bedCleared: true }
 *   POST /api/scheduled-start/cancel
 *
 * THIS MODULE STARTS PRINTS (method 1020) with possibly nobody at the printer, which is the
 * dangerous direction, so it follows the print queue's rules (ELEG-35) and adds its own:
 *
 * - A human confirms the bed is clear when scheduling (`bedCleared: true`), as for a queued
 *   start. The payload is the print dialog's own, cleaned by `sanitiseStartConfig`.
 * - It can only be scheduled while the printer is idle — a print that finishes later would
 *   leave its part on the bed.
 * - It is CANCELLED, never started blind, when: any print starts or ends in the meantime
 *   (the bed may no longer be clear); the printer is not idle at the set time; the service
 *   was down and the time is more than LATE_MS past; the printer is switched.
 * - Not inside a pause-schedule window (it would be paused at once).
 * - Just before starting, the vision model is asked whether the plate is clear (bed-check.ts);
 *   anything but a confident "clear" cancels it. Skipped only when no camera/model exists.
 * - One at a time, at most 2 days ahead. Every outcome is reported (toast + Discord).
 */

import { EventEmitter } from 'events';
import type { IncomingMessage, ServerResponse } from 'http';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import type { StateStore, PrintEvent } from './state-store.js';
import type { MqttBridge } from './mqtt-bridge.js';
import { START_PRINT_METHOD, sanitiseStartConfig } from './print-queue.js';
import { QUEUE_SOURCES, canStartWith, printerActivity } from '../print-queue-shared.js';
import { getLogger } from './logger.js';
import type { BedCheck } from './bed-check.js';

const log = getLogger('StartAt');

export const LATE_MS = 15 * 60_000;
const MAX_AHEAD_MS = 2 * 86_400_000;

export interface PendingStart {
  filename: string;
  source: string;
  config: Record<string, unknown> | undefined;
  /** Epoch ms to start at. */
  at: number;
  createdAt: number;
}

export interface StartEvent {
  kind: 'start-scheduled' | 'start-sent' | 'start-cancelled' | 'start-failed';
  message: string;
}

const base = (p: string) => p.split('/').pop() || p;

/** Validate a schedule request. Returns the error, or the pending start. Exported for tests. */
export function parseStartRequest(
  body: unknown,
  now: number,
  ctx: { printerIdle: boolean; inPauseWindow: (t: number) => boolean },
): PendingStart | string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'Invalid body';
  const b = body as Record<string, unknown>;
  if (b.bedCleared !== true) return 'Confirm the bed is clear';
  if (typeof b.filename !== 'string' || !b.filename || b.filename.length > 1024)
    return 'filename required';
  const source = typeof b.source === 'string' ? b.source : 'local';
  if (!(QUEUE_SOURCES as readonly string[]).includes(source)) return 'Invalid source';
  if (typeof b.at !== 'number' || !Number.isFinite(b.at)) return 'at (a time) required';
  if (b.at < now + 60_000) return 'Pick a time at least a minute from now';
  if (b.at > now + MAX_AHEAD_MS) return 'Pick a time within the next 2 days';
  if (!ctx.printerIdle)
    return 'The printer is busy — schedule once it is idle and the bed is clear';
  if (ctx.inPauseWindow(b.at)) {
    return 'That time is inside a pause-schedule window — the print would be paused straight away';
  }
  return {
    filename: b.filename,
    source,
    config: sanitiseStartConfig(b.config),
    at: b.at,
    createdAt: now,
  };
}

export class ScheduledStart extends EventEmitter {
  private pending: PendingStart | null = null;
  private last: { at: number; kind: StartEvent['kind']; message: string } | null = null;
  private timer: ReturnType<typeof setInterval>;
  /** Waiting for the printer's answer to our 1020. */
  private dispatched: { filename: string; until: number } | null = null;

  constructor(
    private store: StateStore,
    private bridge: MqttBridge,
    private path: string,
    private inPauseWindow: (t: number) => boolean,
    private formatWhen: (t: number) => string = (t) => new Date(t).toISOString(),
    /** The bed check before starting (bed-check.ts); injected so tests need no camera. */
    private checkBed: () => Promise<BedCheck> = async () => ({
      clear: null,
      reason: '',
      skipped: true,
    }),
    private now: () => number = Date.now,
  ) {
    super();
    try {
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as { pending?: PendingStart | null };
      if (
        raw.pending &&
        typeof raw.pending.at === 'number' &&
        typeof raw.pending.filename === 'string'
      ) {
        this.pending = raw.pending;
      }
    } catch {
      /* first run */
    }
    store.on('print_event', (e: PrintEvent) => this.onPrintEvent(e));
    store.on('printer_switched', () => this.cancel('the printer was switched'));
    store.on('response', (method: number, data: Record<string, unknown>) => {
      if (method !== START_PRINT_METHOD || !this.dispatched || this.now() > this.dispatched.until)
        return;
      const result = data.result as Record<string, unknown> | undefined;
      const code = (result?.error_code ?? data.error_code) as unknown;
      if (typeof code === 'number' && code !== 0) {
        this.report(
          'start-failed',
          `The printer refused to start ${base(this.dispatched.filename)} (error ${code})`,
        );
      }
      this.dispatched = null;
    });
    this.timer = setInterval(() => this.tick(), 15_000);
    this.timer.unref?.();
    // A start that came due while the service was down is judged now (and cancelled if late).
    setTimeout(() => this.tick(), 5_000).unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ pending: this.pending }, null, 2));
      renameSync(tmp, this.path);
    } catch (err) {
      log.warn(`Could not save: ${(err as Error).message}`);
    }
  }

  private report(kind: StartEvent['kind'], message: string): void {
    this.last = { at: this.now(), kind, message };
    log.info(message);
    this.emit('event', { kind, message } satisfies StartEvent);
    this.emit('change');
  }

  private cancel(reason: string): void {
    if (!this.pending) return;
    const f = base(this.pending.filename);
    this.pending = null;
    this.save();
    this.report('start-cancelled', `Scheduled start of ${f} cancelled — ${reason}`);
  }

  private onPrintEvent(e: PrintEvent): void {
    if (!this.pending) return;
    if (e.type === 'print_started' && !e.resumed)
      this.cancel('another print was started, so the bed is not clear');
    else if (e.type === 'print_completed' || e.type === 'print_failed') {
      this.cancel('a print ended after it was scheduled, so the bed may not be clear');
    }
  }

  private activity() {
    const ms = this.store.status?.machine_status;
    return printerActivity(ms?.status, ms?.sub_status);
  }

  /** A bed check is in flight — don't start a second one. */
  private checking = false;

  tick(): void {
    void this.tickAsync();
  }

  async tickAsync(): Promise<void> {
    const p = this.pending;
    if (!p || this.checking) return;
    const now = this.now();
    if (now < p.at) return;
    if (now - p.at > LATE_MS) {
      this.cancel(
        `the set time passed ${Math.round((now - p.at) / 60_000)} min ago (service or printer was unavailable)`,
      );
      return;
    }
    if (!this.bridge.isConnected || !this.store.status) return; // retry until late
    const activity = this.activity();
    if (!canStartWith(activity)) {
      this.cancel(`the printer was ${activity} at the set time`);
      return;
    }
    // Extra check: does the camera agree the plate is clear?
    this.checking = true;
    let check: BedCheck;
    try {
      check = await this.checkBed();
    } finally {
      this.checking = false;
    }
    // Things may have changed while the model was thinking.
    if (this.pending !== p) return;
    if (!check.skipped && check.clear !== true) {
      this.cancel(
        check.clear === false
          ? `the camera check says the plate is not clear (${check.reason})`
          : `the plate could not be checked (${check.reason})`,
      );
      return;
    }
    if (!canStartWith(this.activity())) {
      this.cancel('the printer became busy during the bed check');
      return;
    }
    const params: Record<string, unknown> = { storage_media: p.source, filename: p.filename };
    if (p.config) params.config = p.config;
    this.pending = null;
    this.save();
    this.dispatched = { filename: p.filename, until: now + 60_000 };
    this.bridge.sendCommand(START_PRINT_METHOD, params);
    this.report(
      'start-sent',
      `Scheduled start: ${base(p.filename)} is starting${check.skipped ? '' : ` — camera check: plate clear${check.reason ? ` (${check.reason})` : ''}`}`,
    );
  }

  status() {
    return { pending: this.pending, last: this.last };
  }

  handleApi(req: IncomingMessage, res: ServerResponse): boolean {
    const path = (req.url || '').split('?')[0];
    if (!path.startsWith('/api/scheduled-start')) return false;
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (path === '/api/scheduled-start' && req.method === 'GET') {
      send(200, this.status());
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
      if (raw.length > 16_384) return send(413, { error: 'Body too large' });
      if (path === '/api/scheduled-start/cancel') {
        if (!this.pending) return send(409, { error: 'Nothing scheduled' });
        this.cancel('cancelled by you');
        return send(200, this.status());
      }
      if (path !== '/api/scheduled-start') return send(404, { error: 'Not found' });
      let body: unknown;
      try {
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        return send(400, { error: 'Invalid JSON' });
      }
      const parsed = parseStartRequest(body, this.now(), {
        printerIdle: this.bridge.isConnected && canStartWith(this.activity()),
        inPauseWindow: this.inPauseWindow,
      });
      if (typeof parsed === 'string') return send(400, { error: parsed });
      const replaced = this.pending;
      this.pending = parsed;
      this.save();
      const when = this.formatWhen(parsed.at);
      this.report(
        'start-scheduled',
        `${base(parsed.filename)} will start at ${when}${replaced ? ` (replaces ${base(replaced.filename)})` : ''}`,
      );
      send(200, this.status());
    });
    return true;
  }
}
