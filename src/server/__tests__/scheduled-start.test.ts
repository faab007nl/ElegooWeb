import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'events';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { LATE_MS, ScheduledStart, parseStartRequest } from '../scheduled-start.js';
import { type BedCheck, parseBedReply } from '../bed-check.js';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'startat-')), 'scheduled-start.json');
const T0 = Date.UTC(2026, 10, 19, 12, 0);
const HOUR = 3_600_000;

function sim(status = 1) {
  const sent: { method: number; params: Record<string, unknown> }[] = [];
  const store = Object.assign(new EventEmitter(), {
    status: { machine_status: { status, sub_status: 0 } },
  });
  const bridge = {
    isConnected: true,
    sendCommand(method: number, params: Record<string, unknown>) {
      sent.push({ method, params });
    },
  };
  return { sent, store, bridge };
}

function make(
  now: { t: number },
  status = 1,
  inPause = (_t: number) => false,
  bed: () => Promise<BedCheck> = async () => ({ clear: null, reason: '', skipped: true }),
) {
  const s = sim(status);
  const ss = new ScheduledStart(
    s.store as never,
    s.bridge as never,
    tmp(),
    inPause,
    undefined,
    bed,
    () => now.t,
  );
  ss.stop();
  const schedule = (body: object) =>
    new Promise<{ code: number; data: Record<string, unknown> }>((resolve) => {
      const req = new EventEmitter();
      Object.assign(req, { url: '/api/scheduled-start', method: 'POST', headers: {} });
      let code = 0;
      ss.handleApi(
        req as never,
        {
          writeHead: (c: number) => {
            code = c;
          },
          end: (b: string) => resolve({ code, data: JSON.parse(b) }),
        } as never,
      );
      req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  return { ...s, ss, schedule };
}

const good = (at: number) => ({
  filename: '/local/part.gcode',
  source: 'local',
  at,
  bedCleared: true,
  config: {
    delay_video: true,
    print_layout: 'A',
    slot_map: [{ t: 0, canvas_id: 0, tray_id: 1 }],
    evil: 'x',
  },
});

describe('parseStartRequest', () => {
  const ctx = { printerIdle: true, inPauseWindow: () => false };
  it('requires the bed-clear confirmation, a sane time and an idle printer', async () => {
    expect(parseStartRequest({ ...good(T0 + HOUR), bedCleared: false }, T0, ctx)).toMatch(
      /bed is clear/,
    );
    expect(parseStartRequest(good(T0 + 10_000), T0, ctx)).toMatch(/minute/);
    expect(parseStartRequest(good(T0 + 3 * 24 * HOUR), T0, ctx)).toMatch(/2 days/);
    expect(parseStartRequest(good(T0 + HOUR), T0, { ...ctx, printerIdle: false })).toMatch(/busy/);
    expect(parseStartRequest(good(T0 + HOUR), T0, { ...ctx, inPauseWindow: () => true })).toMatch(
      /pause/,
    );
    expect(parseStartRequest({ ...good(T0 + HOUR), source: 'nfs' }, T0, ctx)).toMatch(/source/);
  });
  it('keeps only the known config keys', async () => {
    const p = parseStartRequest(good(T0 + HOUR), T0, ctx);
    if (typeof p === 'string') throw new Error(p);
    expect(p.config).toEqual({
      delay_video: true,
      print_layout: 'A',
      slot_map: [{ t: 0, canvas_id: 0, tray_id: 1 }],
    });
  });
});

describe('ScheduledStart (simulated printer)', () => {
  it('starts at the set time with the dialog payload, once', async () => {
    const now = { t: T0 };
    const { ss, sent, schedule } = make(now);
    expect((await schedule(good(T0 + HOUR))).code).toBe(200);
    now.t = T0 + HOUR - 1000;
    await ss.tickAsync();
    expect(sent).toEqual([]);
    now.t = T0 + HOUR + 5000;
    await ss.tickAsync();
    await ss.tickAsync();
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe(1020);
    expect(sent[0].params).toMatchObject({ storage_media: 'local', filename: '/local/part.gcode' });
    expect(ss.status().pending).toBeNull();
  });

  it('cancels instead of starting when a print ran in between (bed not clear)', async () => {
    const now = { t: T0 };
    const { ss, sent, store, schedule } = make(now);
    await schedule(good(T0 + HOUR));
    store.emit('print_event', { type: 'print_completed', filename: 'other.gcode', duration: 60 });
    now.t = T0 + HOUR + 1000;
    await ss.tickAsync();
    expect(sent).toEqual([]);
    expect(ss.status().last?.kind).toBe('start-cancelled');
  });

  it('cancels when the printer is busy at the set time, or the time passed long ago', async () => {
    const now = { t: T0 };
    const a = make(now);
    await a.schedule(good(T0 + HOUR));
    a.store.status.machine_status.status = 2; // printing
    now.t = T0 + HOUR + 1000;
    await a.ss.tickAsync();
    expect(a.sent).toEqual([]);

    const now2 = { t: T0 };
    const b = make(now2);
    await b.schedule(good(T0 + HOUR));
    now2.t = T0 + HOUR + LATE_MS + 60_000; // service was down
    await b.ss.tickAsync();
    expect(b.sent).toEqual([]);
    expect(b.ss.status().last?.message).toMatch(/passed/);
  });

  it('waits (not cancels) while the printer is briefly disconnected, within the late limit', async () => {
    const now = { t: T0 };
    const { ss, sent, bridge, schedule } = make(now);
    await schedule(good(T0 + HOUR));
    bridge.isConnected = false;
    now.t = T0 + HOUR + 60_000;
    await ss.tickAsync();
    expect(sent).toEqual([]);
    bridge.isConnected = true;
    now.t = T0 + HOUR + 120_000;
    await ss.tickAsync();
    expect(sent.map((s) => s.method)).toEqual([1020]);
  });

  it('refuses to schedule while printing, and can be cancelled', async () => {
    const now = { t: T0 };
    const busy = make(now, 2);
    expect((await busy.schedule(good(T0 + HOUR))).code).toBe(400);
    const ok = make(now);
    await ok.schedule(good(T0 + HOUR));
    const req = new EventEmitter();
    Object.assign(req, { url: '/api/scheduled-start/cancel', method: 'POST', headers: {} });
    await new Promise<void>((resolve) => {
      ok.ss.handleApi(req as never, { writeHead: () => {}, end: () => resolve() } as never);
      req.emit('end');
    });
    now.t = T0 + HOUR + 1000;
    await ok.ss.tickAsync();
    expect(ok.sent).toEqual([]);
  });
});

describe('bed check before a scheduled start', () => {
  it('starts only on a confident "clear"; cancels on "not clear" or "could not check"', async () => {
    for (const [check, starts] of [
      [{ clear: true, reason: 'empty plate' }, true],
      [{ clear: false, reason: 'a printed part is on the plate' }, false],
      [{ clear: null, reason: 'too dark' }, false],
      [{ clear: null, reason: '', skipped: true }, true],
    ] as [BedCheck, boolean][]) {
      const now = { t: T0 };
      const { ss, sent, schedule } = make(
        now,
        1,
        () => false,
        async () => check,
      );
      await schedule(good(T0 + HOUR));
      now.t = T0 + HOUR + 1000;
      await ss.tickAsync();
      expect(sent.length > 0).toBe(starts);
      if (!starts)
        expect(ss.status().last?.message).toMatch(
          check.clear === false ? /not clear/ : /could not be checked/,
        );
    }
  });

  it('reads the model reply strictly', () => {
    expect(
      parseBedReply('{"plate_visible":true,"clear":true,"confidence":0.9,"reason":"empty"}').clear,
    ).toBe(true);
    expect(parseBedReply('{"plate_visible":true,"clear":true,"confidence":0.4}').clear).toBeNull();
    expect(parseBedReply('{"plate_visible":false,"clear":true,"confidence":0.9}').clear).toBeNull();
    expect(
      parseBedReply('{"plate_visible":true,"clear":false,"confidence":0.8,"reason":"part left"}'),
    ).toEqual({
      clear: false,
      reason: 'part left',
    });
    expect(parseBedReply('no idea').clear).toBeNull();
  });
});
