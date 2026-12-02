import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'events';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  PrintSchedule,
  applyScheduleConfig,
  defaultSchedule,
  occurrencesAround,
  zonedTime,
} from '../print-schedule.js';

const TZ = 'Europe/Amsterdam';
const tmp = () => join(mkdtempSync(join(tmpdir(), 'sched-')), 'print-schedule.json');
/** Wall-clock time in Amsterdam → epoch ms. 2026-11-16 is a Monday. */
const at = (d: number, h: number, m = 0) => zonedTime(2026, 11, d, h, m, TZ);

function nightly(): ReturnType<typeof defaultSchedule> {
  const c = applyScheduleConfig(defaultSchedule(), {
    enabled: true,
    timeZone: TZ,
    finishGraceMin: 30,
    days: Array.from({ length: 7 }, (_, i) => ({ enabled: i < 5, start: '23:00', end: '07:00' })), // Mon–Fri nights
  });
  if (typeof c === 'string') throw new Error(c);
  return c;
}

/** A printer that obeys pause/resume, and records every command. */
function sim() {
  const sent: number[] = [];
  const store = Object.assign(new EventEmitter(), {
    status: {
      led: { status: 1 },
      gcode_move: { speed_mode: 1 },
      machine_status: { status: 2, sub_status: 2075, exception_status: [] as number[] },
      print_status: { filename: 'part.gcode', remaining_time_sec: 5 * 3600 },
    },
  });
  const bridge = {
    isConnected: true,
    sendCommand(method: number, params?: { power?: number; mode?: number }) {
      sent.push(method);
      if (method === 1029) store.status.led.status = params?.power ?? 0;
      if (method === 1031)
        store.status.gcode_move.speed_mode = (params as { mode?: number })?.mode ?? 1;
      if (method === 1021) store.status.machine_status.sub_status = 2502;
      if (method === 1023) store.status.machine_status.sub_status = 2075;
    },
  };
  return { sent, store, bridge };
}

describe('schedule windows', () => {
  it('finds an overnight window that started the evening before, DST-correct', () => {
    const cfg = nightly();
    const r = occurrencesAround(cfg, at(17, 3)); // Tue 03:00 → Monday's window
    expect(r.current?.key).toBe('0@2026-11-16');
    expect(r.current?.end).toBe(at(17, 7));
    expect(occurrencesAround(cfg, at(17, 12)).current).toBeNull();
    // Saturday night is off; Friday's window runs into Saturday morning.
    expect(occurrencesAround(cfg, at(21, 6)).current?.key).toBe('4@2026-11-20');
    expect(occurrencesAround(cfg, at(21, 23, 30)).current).toBeNull();
  });
  it('validates the weekly config', () => {
    expect(applyScheduleConfig(defaultSchedule(), { days: [] })).toMatch(/7 days/);
    const bad = defaultSchedule().days.map((d) => ({ ...d }));
    bad[2] = { enabled: true, start: '25:00', end: '07:00' };
    expect(applyScheduleConfig(defaultSchedule(), { days: bad })).toMatch(/Wednesday/);
    expect(applyScheduleConfig(defaultSchedule(), { timeZone: 'Mars/Base' })).toMatch(/time zone/);
  });
});

describe('PrintSchedule (simulated printer)', () => {
  function setup(now: { t: number }) {
    const s = sim();
    const ps = new PrintSchedule(s.store as never, s.bridge as never, tmp(), () => now.t);
    const r = applyScheduleConfig(defaultSchedule(), nightly());
    if (typeof r === 'string') throw new Error(r);
    // Save the config through the API path's validator, then directly.
    (ps as unknown as { cfg: typeof r }).cfg = r;
    ps.stop();
    return { ...s, ps };
  }

  it('pauses at the start of the window and auto-resumes at the end', () => {
    const now = { t: at(16, 22, 59) };
    const { ps, sent } = setup(now);
    ps.tick();
    expect(sent).toEqual([]); // not yet
    now.t = at(16, 23, 1);
    ps.tick();
    expect(sent).toEqual([1021]);
    now.t = at(17, 3);
    ps.tick();
    expect(sent).toEqual([1021]); // stays paused, no repeats
    now.t = at(17, 7, 1);
    ps.tick();
    expect(sent).toEqual([1021, 1023]);
    now.t = at(17, 7, 3);
    ps.tick();
    expect(sent).toEqual([1021, 1023]);
  });

  it('leaves a print that is about to finish', () => {
    const now = { t: at(16, 23, 1) };
    const { ps, sent, store } = setup(now);
    store.status.print_status.remaining_time_sec = 20 * 60;
    ps.tick();
    expect(sent).not.toContain(1021); // not paused (it is switched to Silent instead)
  });

  it('does not re-pause a print resumed by hand during the window', () => {
    const now = { t: at(16, 23, 1) };
    const { ps, sent, store } = setup(now);
    ps.tick();
    store.status.machine_status.sub_status = 2075; // someone pressed Resume
    now.t = at(17, 1);
    ps.tick();
    now.t = at(17, 2);
    ps.tick();
    expect(sent).toEqual([1021]);
  });

  it('skip before the window: no pause that night; skip while paused: resumes now', () => {
    const now = { t: at(16, 20) };
    const a = setup(now);
    a.ps.handleApi(
      {
        url: '/api/schedule/skip',
        method: 'POST',
        on: (ev: string, cb: (b?: Buffer) => void) => ev === 'end' && cb(),
      } as never,
      { writeHead: () => {}, end: () => {} } as never,
    );
    now.t = at(16, 23, 30);
    a.ps.tick();
    expect(a.sent).toEqual([]);

    const now2 = { t: at(17, 23, 5) };
    const b = setup(now2);
    b.ps.tick();
    expect(b.sent).toEqual([1021]);
    now2.t = at(17, 23, 10);
    b.ps.handleApi(
      {
        url: '/api/schedule/skip',
        method: 'POST',
        on: (ev: string, cb: (b?: Buffer) => void) => ev === 'end' && cb(),
      } as never,
      { writeHead: () => {}, end: () => {} } as never,
    );
    expect(b.sent).toEqual([1021, 1023]);
  });

  it('leaves /api/scheduled-start to scheduled-start.ts', () => {
    const { ps } = setup({ t: at(16, 20) });
    const req = (url: string, method = 'POST') => ({ url, method, on: () => {} }) as never;
    const res = { writeHead: () => {}, end: () => {} } as never;
    expect(ps.handleApi(req('/api/scheduled-start'), res)).toBe(false);
    expect(ps.handleApi(req('/api/scheduled-start/cancel'), res)).toBe(false);
    expect(ps.handleApi(req('/api/schedule', 'GET'), res)).toBe(true);
    expect(ps.handleApi(req('/api/schedule/skip'), res)).toBe(true);
  });

  it("never acts on an idle printer, an exception, or something else's pause", () => {
    const now = { t: at(16, 23, 30) };
    const idle = setup(now);
    idle.store.status.machine_status.status = 1;
    idle.ps.tick();
    const err = setup(now);
    err.store.status.machine_status.exception_status = [101];
    err.ps.tick();
    const other = setup(now);
    other.store.status.machine_status.sub_status = 2502; // already paused by a human
    other.ps.tick();
    now.t = at(17, 7, 5);
    other.ps.tick(); // and not "resumed" by us either
    expect([...idle.sent, ...err.sent, ...other.sent]).toEqual([]);
  });

  it('switches the light off for the window and back on after — only if it was on', () => {
    const now = { t: at(16, 23, 1) };
    const { ps, sent, store } = setup(now);
    (ps as unknown as { cfg: { lightOff: boolean } }).cfg.lightOff = true;
    store.status.machine_status.status = 1; // idle: the light still follows the schedule
    ps.tick();
    expect(sent).toEqual([1029]);
    expect(store.status.led.status).toBe(0);
    now.t = at(17, 7, 1);
    ps.tick();
    expect(sent).toEqual([1029, 1029]);
    expect(store.status.led.status).toBe(1);

    const now2 = { t: at(17, 23, 1) };
    const b = setup(now2);
    (b.ps as unknown as { cfg: { lightOff: boolean } }).cfg.lightOff = true;
    b.store.status.machine_status.status = 1;
    b.store.status.led.status = 0; // already off: leave it off afterwards too
    b.ps.tick();
    now2.t = at(18, 7, 1);
    b.ps.tick();
    expect(b.sent).toEqual([]);
  });

  it('keeps the light on while a print is still running, and switches it off once paused', () => {
    const now = { t: at(16, 23, 1) };
    const { ps, sent, store } = setup(now);
    (ps as unknown as { cfg: { lightOff: boolean } }).cfg.lightOff = true;
    store.status.print_status.remaining_time_sec = 20 * 60; // left running in the grace time
    ps.tick();
    expect(sent).not.toContain(1029);
    store.status.machine_status.status = 1; // the print finished
    ps.tick();
    expect(sent).toContain(1029);
    expect(store.status.led.status).toBe(0);
  });

  it('puts a finishing print in Silent mode, and back to its mode afterwards', () => {
    const now = { t: at(16, 23, 1) };
    const { ps, sent, store } = setup(now);
    store.status.print_status.remaining_time_sec = 20 * 60; // finishes within the 30 min grace
    store.status.gcode_move.speed_mode = 2; // Sport
    ps.tick();
    expect(sent).toEqual([1031]); // no pause — silent instead
    expect(store.status.gcode_move.speed_mode).toBe(0);
    now.t = at(16, 23, 2);
    ps.tick();
    expect(sent).toEqual([1031]); // once
    store.status.machine_status.status = 1; // print finished
    now.t = at(16, 23, 25);
    ps.tick();
    expect(sent).toEqual([1031, 1031]);
    expect(store.status.gcode_move.speed_mode).toBe(2);
  });

  it('leaves the speed alone when someone changed it, or when the option is off', () => {
    const now = { t: at(16, 23, 1) };
    const a = setup(now);
    a.store.status.print_status.remaining_time_sec = 20 * 60;
    a.ps.tick();
    a.store.status.gcode_move.speed_mode = 1; // a human chose Balanced again
    a.store.status.machine_status.status = 1;
    now.t = at(16, 23, 30);
    a.ps.tick();
    expect(a.sent).toEqual([1031]); // no restore over the human's choice

    const now2 = { t: at(16, 23, 1) };
    const b = setup(now2);
    (b.ps as unknown as { cfg: { silentWhenFinishing: boolean } }).cfg.silentWhenFinishing = false;
    b.store.status.print_status.remaining_time_sec = 20 * 60;
    b.ps.tick();
    expect(b.sent).toEqual([]);
  });
});
