/**
 * Printer power via a Tapo plug — the guard rails and the automation, against a fake plug.
 * No network, no printer: the plug is an object that records what it was told to do.
 */

import { EventEmitter } from 'events';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createCipheriv, createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import type { MqttBridge } from '../mqtt-bridge.js';
import type { StateStore } from '../state-store.js';
import type { Occurrence } from '../print-schedule.js';
import {
  PowerManager,
  applyPowerSettings,
  defaultPowerSettings,
  integrate,
  offBlocker,
} from '../power-manager.js';
import type { TapoPlug } from '../tapo.js';
import { authHash, decryptResponse, deriveSession, encryptRequest } from '../tapo.js';

describe('Tapo KLAP cipher', () => {
  const local = Buffer.alloc(16, 1);
  const remote = Buffer.alloc(16, 2);
  const auth = authHash('someone@example.invalid', 'not-a-real-password');

  it('hashes SHA256(SHA1(user) ‖ SHA1(password))', () => {
    const sha1 = (s: string) => createHash('sha1').update(s).digest();
    const want = createHash('sha256')
      .update(Buffer.concat([sha1('someone@example.invalid'), sha1('not-a-real-password')]))
      .digest();
    expect(auth.equals(want)).toBe(true);
  });

  it('signs and encrypts with the next sequence number, and the plug side can decrypt', () => {
    const s = deriveSession(local, remote, auth);
    const start = s.seq;
    const { seq, body } = encryptRequest(s, '{"method":"get_device_info","params":null}');
    expect(seq).toBe(start + 1);
    // Signature = SHA256(sig ‖ seq ‖ cipher)
    const seqBytes = Buffer.alloc(4);
    seqBytes.writeInt32BE(seq);
    const cipher = body.subarray(32);
    const sig = createHash('sha256')
      .update(Buffer.concat([s.sig, seqBytes, cipher]))
      .digest();
    expect(body.subarray(0, 32).equals(sig)).toBe(true);
    // The response uses the same key and IV, behind a 32-byte signature we skip.
    const c = createCipheriv('aes-128-cbc', s.key, Buffer.concat([s.iv, seqBytes]));
    const reply = Buffer.concat([
      Buffer.alloc(32),
      c.update('{"error_code":0,"result":{"device_on":true}}'),
      c.final(),
    ]);
    expect(JSON.parse(decryptResponse(s, seq, reply))).toEqual({
      error_code: 0,
      result: { device_on: true },
    });
  });
});

describe('offBlocker', () => {
  const view = (over: Partial<Parameters<typeof offBlocker>[0]> = {}) => ({
    known: true,
    activity: 'idle' as const,
    ota: false,
    nozzleC: 30,
    ...over,
  });
  it('never allows printing, paused, busy or a firmware update', () => {
    for (const activity of ['printing', 'paused', 'busy'] as const) {
      expect(offBlocker(view({ activity }), 50)?.hard).toBe(true);
    }
    expect(offBlocker(view({ ota: true }), 50)?.hard).toBe(true);
  });
  it('a hot nozzle or an unknown state can be overridden by a human', () => {
    expect(offBlocker(view({ nozzleC: 120 }), 50)).toEqual({
      reason: 'the nozzle is still 120 °C',
      hard: false,
    });
    expect(offBlocker(view({ known: false }), 50)?.hard).toBe(false);
  });
  it('allows an idle or finished, cool printer', () => {
    expect(offBlocker(view(), 50)).toBeNull();
    expect(offBlocker(view({ activity: 'ended' }), 50)).toBeNull();
  });
});

describe('integrate', () => {
  it('integrates watts into Wh and reports coverage', () => {
    const t0 = 1_000_000;
    const samples = Array.from({ length: 121 }, (_, i) => ({ t: t0 + i * 30_000, w: 120 }));
    const e = integrate(samples, t0, t0 + 3_600_000);
    expect(e?.wh).toBeCloseTo(120, 1);
    expect(e?.avgW).toBe(120);
    expect(e?.coverage).toBeCloseTo(1, 2);
  });
  it('does not bridge a long gap', () => {
    const e = integrate(
      [
        { t: 0, w: 100 },
        { t: 30_000, w: 100 },
        { t: 3_600_000, w: 100 },
      ],
      0,
      3_600_000,
    );
    expect(e?.coverage).toBeLessThan(0.05);
  });
});

describe('applyPowerSettings', () => {
  it('validates', () => {
    const d = defaultPowerSettings();
    expect(d.delayMin).toBe(5);
    expect(d.marginMin).toBe(5);
    expect(typeof applyPowerSettings(d, { delayMin: 0 })).toBe('string');
    expect(typeof applyPowerSettings(d, { autoOffAfterPrint: 'yes' })).toBe('string');
    const ok = applyPowerSettings(d, { autoOffAfterPrint: true, pricePerKwh: 0.3 });
    expect(ok).toMatchObject({ autoOffAfterPrint: true, pricePerKwh: 0.3 });
  });
});

// ── the manager, with a fake plug ──

function fakePlug(initialOn = true) {
  const calls: boolean[] = [];
  let on = initialOn;
  const plug = {
    info: async () => ({ on, model: 'P110', nickname: 'Printer' }),
    power: async () => (on ? 100 : 0),
    setOn: async (v: boolean) => {
      calls.push(v);
      on = v;
    },
  };
  return { plug: plug as unknown as TapoPlug, calls };
}

function setup(
  opts: {
    status?: number;
    sub?: number;
    nozzle?: number;
    connected?: boolean;
    window?: Occurrence | null;
    startAt?: number | null;
    plugOn?: boolean;
  } = {},
) {
  let now = 10_000_000;
  const store = new EventEmitter() as EventEmitter & { status: unknown };
  store.status = {
    machine_status: { status: opts.status ?? 1, sub_status: opts.sub ?? 0 },
    extruder: { temperature: opts.nozzle ?? 30 },
  };
  const bridge = { isConnected: opts.connected ?? true } as unknown as MqttBridge;
  const { plug, calls } = fakePlug(opts.plugOn ?? true);
  const path = join(mkdtempSync(join(tmpdir(), 'power-')), 'power.json');
  const m = new PowerManager(
    plug,
    store as unknown as StateStore,
    bridge,
    path,
    () => ({ current: opts.window ?? null, next: null }),
    () => opts.startAt ?? null,
    () => now,
  );
  return {
    m,
    store,
    calls,
    advance: (ms: number) => {
      now += ms;
    },
    get now() {
      return now;
    },
  };
}

const enable = (m: PowerManager, body: unknown) =>
  new Promise<void>((resolve) => {
    // Drive the settings route in memory.
    const req = new EventEmitter() as never as import('http').IncomingMessage;
    Object.assign(req, { url: '/api/power/settings', method: 'POST' });
    const res = {
      writeHead: () => res,
      end: () => resolve(),
    } as unknown as import('http').ServerResponse;
    m.handleApi(req, res);
    (req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body)));
    (req as unknown as EventEmitter).emit('end');
  });

describe('PowerManager — auto-off after a print', () => {
  it('switches off after the delay, not before', async () => {
    const t = setup();
    await enable(t.m, { autoOffAfterPrint: true });
    t.store.emit('print_event', { type: 'print_completed', filename: 'a.gcode', duration: 1 });
    await t.m.tick();
    expect(t.calls).toEqual([]);
    t.advance(5 * 60_000);
    await t.m.tick();
    expect(t.calls).toEqual([false]);
  });

  it('waits for the nozzle to cool', async () => {
    const t = setup({ nozzle: 90 });
    await enable(t.m, { autoOffAfterPrint: true });
    t.store.emit('print_event', { type: 'print_completed', filename: 'a.gcode', duration: 1 });
    t.advance(6 * 60_000);
    await t.m.tick();
    expect(t.calls).toEqual([]);
    (t.store.status as { extruder: { temperature: number } }).extruder.temperature = 40;
    await t.m.tick();
    expect(t.calls).toEqual([false]);
  });

  it('is cancelled by a new print, and never switches a running printer off', async () => {
    const t = setup();
    await enable(t.m, { autoOffAfterPrint: true });
    t.store.emit('print_event', { type: 'print_completed', filename: 'a.gcode', duration: 1 });
    t.store.emit('print_event', { type: 'print_started', filename: 'b.gcode' });
    (t.store.status as { machine_status: { status: number } }).machine_status.status = 2;
    t.advance(10 * 60_000);
    await t.m.tick();
    expect(t.calls).toEqual([]);
  });

  it('does not switch off a printer it cannot see', async () => {
    const t = setup({ connected: false });
    await enable(t.m, { autoOffAfterPrint: true });
    t.store.emit('print_event', { type: 'print_completed', filename: 'a.gcode', duration: 1 });
    t.advance(10 * 60_000);
    await t.m.tick();
    expect(t.calls).toEqual([]);
  });

  it('stays on when a scheduled start is pending', async () => {
    const t = setup({ startAt: 10_000_000 + 3 * 3_600_000 });
    await enable(t.m, { autoOffAfterPrint: true });
    t.store.emit('print_event', { type: 'print_completed', filename: 'a.gcode', duration: 1 });
    t.advance(6 * 60_000);
    await t.m.tick();
    expect(t.calls).toEqual([]);
  });
});

describe('PowerManager — pause schedule and scheduled start', () => {
  const window = (now: number): Occurrence => ({
    key: '0@2026-11-23',
    day: 0,
    start: now,
    end: now + 8 * 3_600_000,
  });

  it('off 5 min into the window, on 5 min before it ends', async () => {
    const t0 = 10_000_000;
    const w = window(t0);
    const t = setup({ window: w });
    await enable(t.m, { followSchedule: true });
    await t.m.tick();
    expect(t.calls).toEqual([]);
    t.advance(5 * 60_000);
    await t.m.tick();
    expect(t.calls).toEqual([false]);
    t.advance(8 * 3_600_000 - 10 * 60_000); // 5 min before the end
    await t.m.tick();
    expect(t.calls).toEqual([false, true]);
  });

  it('leaves a paused print powered', async () => {
    const t = setup({ window: window(10_000_000), status: 2, sub: 2502 });
    await enable(t.m, { followSchedule: true });
    t.advance(6 * 60_000);
    await t.m.tick();
    t.advance(60_000);
    await t.m.tick();
    expect(t.calls).toEqual([]);
  });

  it('switches on 5 min before a scheduled start', async () => {
    const t = setup({ plugOn: false, startAt: 10_000_000 + 20 * 60_000 });
    await t.m.tick();
    expect(t.calls).toEqual([]);
    t.advance(15 * 60_000);
    await t.m.tick();
    expect(t.calls).toEqual([true]);
  });
});
