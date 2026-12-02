import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'events';
import { LightKeeper, isLightOff, lightLocked } from '../light-keeper.js';

function sim(status: number, sub: number, led: number | undefined) {
  const sent: { method: number; params: Record<string, unknown> }[] = [];
  const store = Object.assign(new EventEmitter(), {
    status: { machine_status: { status, sub_status: sub }, led: { status: led } },
  });
  const bridge = {
    isConnected: true,
    sendCommand(method: number, params: Record<string, unknown>) {
      sent.push({ method, params });
    },
  };
  return { sent, store, bridge };
}

describe('light keeper', () => {
  it('locks the light only while actively printing', () => {
    expect(lightLocked({ machine_status: { status: 2, sub_status: 2075 } } as never)).toBe(true);
    expect(lightLocked({ machine_status: { status: 2, sub_status: 2501 } } as never)).toBe(false);
    expect(lightLocked({ machine_status: { status: 1, sub_status: 0 } } as never)).toBe(false);
    expect(lightLocked(null)).toBe(false);
  });

  it('recognises a light-off command', () => {
    expect(isLightOff(1029, { power: 0 })).toBe(true);
    expect(isLightOff(1029, { power: 1 })).toBe(false);
    expect(isLightOff(1030, { power: 0 })).toBe(false);
  });

  it('switches the light back on during a print, throttled', () => {
    const now = { t: 1_000_000 };
    const s = sim(2, 2075, 0);
    const k = new LightKeeper(s.store as never, s.bridge as never, () => now.t);
    k.stop();
    s.store.emit('status');
    s.store.emit('status');
    expect(s.sent).toEqual([{ method: 1029, params: { power: 1 } }]);
    now.t += 31_000;
    k.tick();
    expect(s.sent).toHaveLength(2);
  });

  it('leaves the light alone when paused, idle, or already on', () => {
    for (const [st, sub, led] of [
      [2, 2501, 0],
      [1, 0, 0],
      [2, 2075, 1],
    ] as const) {
      const s = sim(st, sub, led);
      const k = new LightKeeper(s.store as never, s.bridge as never, () => 0);
      k.stop();
      k.tick();
      expect(s.sent).toEqual([]);
    }
  });
});
