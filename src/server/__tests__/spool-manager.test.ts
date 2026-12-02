import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'events';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { IncomingMessage, ServerResponse } from 'http';
import type { StateStore } from '../state-store.js';
import {
  SpoolManager,
  type SpoolAlert,
  applySpoolFields,
  densityFor,
  mmToGrams,
  reconcileFactor,
} from '../spool-manager.js';

function fakeStore() {
  const e = new EventEmitter() as EventEmitter & Record<string, unknown>;
  e.status = { machine_status: { status: 2 }, print_status: { filename: 'part.gcode' } };
  e.canvas = {
    active_canvas_id: 0,
    active_tray_id: 0,
    canvas_list: [{ canvas_id: 0, tray_list: [] }],
  };
  e.fileFilamentGrams = null;
  e.fileColorCount = 1;
  return e as unknown as StateStore & EventEmitter;
}

/** Drive handleApi with an in-memory request/response. */
function call(
  m: SpoolManager,
  url: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve) => {
    const req = new EventEmitter() as IncomingMessage;
    Object.assign(req, { url, method: body === undefined ? 'GET' : 'POST', headers: {} });
    let status = 0;
    const res = {
      writeHead(s: number) {
        status = s;
        return res;
      },
      end(b: string) {
        resolve({ status, data: JSON.parse(b) });
      },
    } as unknown as ServerResponse;
    m.handleApi(req, res);
    if (body !== undefined) {
      req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    }
  });
}

const tmp = () => join(mkdtempSync(join(tmpdir(), 'spools-')), 'spools.json');
const usage = (trayKey: string, mm: number) => [
  { trayKey, filamentType: 'PLA', color: '#fff', extruded_mm: mm, grams: 0, meters: 0 },
];

describe('pure helpers', () => {
  it('converts length to grams', () => {
    // 1 m of 1.75 mm PLA ≈ 2.98 g
    expect(mmToGrams(1000, 1.75, 1.24)).toBeCloseTo(2.98, 1);
  });
  it('looks up density by first word', () => {
    expect(densityFor('PETG')).toBe(1.27);
    expect(densityFor('PLA Silk')).toBe(1.24);
    expect(densityFor('Mystery')).toBe(1.24);
  });
  it('only reconciles plausible differences', () => {
    expect(reconcileFactor(10, 11)).toBeCloseTo(1.1);
    expect(reconcileFactor(10, 50)).toBe(1);
    expect(reconcileFactor(10, null)).toBe(1);
    expect(reconcileFactor(0, 10)).toBe(1);
  });
  it('validates spool fields', () => {
    const base = applySpoolFields(
      {
        id: 'a',
        name: '',
        brand: '',
        material: 'PLA',
        color: '#ffffff',
        colorName: '',
        diameterMm: 1.75,
        densityGcm3: 1.24,
        netWeightG: 1000,
        usedG: 0,
        tareWeightG: null,
        price: null,
        lowAlertG: 100,
        notes: '',
        createdAt: 0,
        lastUsedAt: null,
        archived: false,
        fillNo: 1,
        fillStartedAt: 0,
        fills: [],
        refillable: false,
        stock: 0,
        buyUrl: '',
      },
      { brand: 'Elegoo', material: 'PETG' },
    );
    expect(typeof base === 'object' && base.name).toBe('Elegoo PETG');
    expect(typeof applySpoolFields(base as never, { color: 'red' })).toBe('string');
    expect(typeof applySpoolFields(base as never, { netWeightG: -5 })).toBe('string');
  });
});

describe('SpoolManager', () => {
  it('charges usage to the assigned spool, survives restart without double counting, and reconciles', async () => {
    const path = tmp();
    const store = fakeStore();
    const m = new SpoolManager(store, path);
    const created = await call(m, '/api/spools', {
      name: 'White',
      material: 'PLA',
      netWeightG: 1000,
    });
    expect(created.status).toBe(201);
    const id = (created.data.spool as { id: string }).id;
    expect(
      (await call(m, '/api/spools/assign', { trayKey: 'canvas_0_tray_0', spoolId: id })).status,
    ).toBe(200);

    store.emit('print_event', { type: 'print_started', filename: 'part.gcode', resumed: false });
    store.emit('filament_usage', usage('canvas_0_tray_0', 1000));
    store.emit('filament_usage', usage('canvas_0_tray_0', 2000));
    m.stop();
    let spool = (await call(m, '/api/spools')).data.spools as { usedG: number }[];
    expect(spool[0].usedG).toBeCloseTo(mmToGrams(2000, 1.75, 1.24), 3);

    // Restart mid-print: the same cumulative figure must not be charged again.
    store.removeAllListeners();
    const store2 = fakeStore();
    const m3 = new SpoolManager(store2, path);
    store2.emit('filament_usage', usage('canvas_0_tray_0', 3000));
    spool = (await call(m3, '/api/spools')).data.spools as { usedG: number }[];
    expect(spool[0].usedG).toBeCloseTo(mmToGrams(3000, 1.75, 1.24), 3);

    // Completion: scaled to the slicer's figure, recorded in history.
    (store2 as unknown as Record<string, unknown>).fileFilamentGrams = 10;
    store2.emit('print_event', { type: 'print_completed', filename: 'part.gcode', duration: 1 });
    const snap = (await call(m3, '/api/spools')).data as {
      spools: { usedG: number }[];
      history: { entries: { grams: number }[] }[];
    };
    expect(snap.spools[0].usedG).toBeCloseTo(10, 3);
    expect(snap.history[0].entries[0].grams).toBeCloseTo(10, 1);
  });

  it('warns when the spool cannot cover the print, and on low/empty', async () => {
    const store = fakeStore();
    const m = new SpoolManager(store, tmp());
    const alerts: SpoolAlert[] = [];
    m.on('alert', (a: SpoolAlert) => alerts.push(a));
    const id = (
      (await call(m, '/api/spools', { material: 'PLA', netWeightG: 20, lowAlertG: 10 })).data
        .spool as { id: string }
    ).id;
    await call(m, '/api/spools/assign', { trayKey: 'canvas_0_tray_0', spoolId: id });
    store.emit('print_event', { type: 'print_started', filename: 'big.gcode', resumed: false });
    (store as unknown as Record<string, unknown>).fileFilamentGrams = 50;
    store.emit('file_detail', {});
    expect(alerts.map((a) => a.kind)).toEqual(['insufficient']);
    store.emit('filament_usage', usage('canvas_0_tray_0', 4000)); // ≈ 11.9 g → below 10 left
    store.emit('filament_usage', usage('canvas_0_tray_0', 8000)); // ≈ 23.8 g → empty
    expect(alerts.map((a) => a.kind)).toEqual(['insufficient', 'low', 'empty']);
  });

  it('weighs, sets remaining, moves a spool between slots, and rejects bad input', async () => {
    const m = new SpoolManager(fakeStore(), tmp());
    const id = (
      (await call(m, '/api/spools', { material: 'PETG', netWeightG: 1000 })).data.spool as {
        id: string;
        densityGcm3: number;
      }
    ).id;
    expect((await call(m, `/api/spools/${id}/weigh`, { grossWeightG: 700 })).status).toBe(400); // no tare yet
    const w = await call(m, `/api/spools/${id}/weigh`, { grossWeightG: 700, tareWeightG: 200 });
    expect((w.data.spool as { usedG: number }).usedG).toBe(500);
    const r = await call(m, `/api/spools/${id}/remaining`, { remainingG: 250 });
    expect((r.data.spool as { usedG: number }).usedG).toBe(750);
    await call(m, '/api/spools/assign', { trayKey: 'canvas_0_tray_0', spoolId: id });
    await call(m, '/api/spools/assign', { trayKey: 'canvas_0_tray_1', spoolId: id });
    const a = (await call(m, '/api/spools')).data.assignments as Record<string, string>;
    expect(a).toEqual({ canvas_0_tray_1: id });
    expect((await call(m, '/api/spools/assign', { trayKey: 'mono', spoolId: id })).status).toBe(
      400,
    );
    expect((await call(m, '/api/spools/assign', { trayKey: '../x', spoolId: id })).status).toBe(
      400,
    );
    expect((await call(m, '/api/spools', { color: 'blue' })).status).toBe(400);
    expect((await call(m, `/api/spools/${id}/delete`, {})).status).toBe(200);
    expect((await call(m, '/api/spools')).data.assignments).toEqual({});
  });
});

describe('AMS link', () => {
  const canvas = (trays: { status: number; type: string; color: string }[]) => ({
    active_canvas_id: 0,
    active_tray_id: -1,
    canvas_list: [
      {
        canvas_id: 0,
        tray_list: trays.map((t, i) => ({
          tray_id: i,
          status: t.status,
          filament_type: t.type,
          filament_color: t.color,
        })),
      },
    ],
  });

  it('unloads on empty, auto-matches a unique spool, asks when ambiguous, and ignores the baseline', async () => {
    const store = fakeStore() as unknown as EventEmitter & Record<string, unknown>;
    const m = new SpoolManager(store as never, tmp());
    const events: { kind: string; trayKey: string }[] = [];
    m.on('ams', (e) => events.push(e));
    const red = (
      (await call(m, '/api/spools', { name: 'Red', material: 'PETG', color: '#d02020' })).data
        .spool as { id: string }
    ).id;
    await call(m, '/api/spools', { name: 'White A', material: 'PLA', color: '#f0f0f0' });
    await call(m, '/api/spools', { name: 'White B', material: 'PLA Silk', color: '#f4f4f4' });

    // Baseline: slot 0 holds red PETG, slot 1 empty. Nothing happens on the first report.
    store.canvas = canvas([
      { status: 1, type: 'PETG', color: '#D02020' },
      { status: 0, type: '', color: '' },
    ]);
    store.emit('canvas');
    expect(events).toEqual([]);
    await call(m, '/api/spools/assign', { trayKey: 'canvas_0_tray_0', spoolId: red });

    // Slot 0 emptied → unloaded.
    store.canvas = canvas([
      { status: 0, type: '', color: '' },
      { status: 0, type: '', color: '' },
    ]);
    store.emit('canvas');
    expect(events.at(-1)).toMatchObject({ kind: 'unloaded', trayKey: 'canvas_0_tray_0' });

    // Red PETG back in slot 0 → the one matching spool is assigned automatically.
    // White PLA in slot 1 → two spools match → the user is asked.
    store.canvas = canvas([
      { status: 1, type: 'PETG', color: '#D22222' },
      { status: 1, type: 'PLA', color: '#FFFFFF' },
    ]);
    store.emit('canvas');
    const kinds = events.slice(-2).map((e) => `${e.kind}:${e.trayKey}`);
    expect(kinds).toEqual(['auto_assigned:canvas_0_tray_0', 'needs_spool:canvas_0_tray_1']);
    const a = (await call(m, '/api/spools')).data.assignments as Record<string, string>;
    expect(a['canvas_0_tray_0']).toBe(red);
    expect(a['canvas_0_tray_1']).toBeUndefined();

    // A colour edit that still fits the assigned spool changes nothing.
    const before = events.length;
    store.canvas = canvas([
      { status: 2, type: 'PETG', color: '#D02020' },
      { status: 1, type: 'PLA', color: '#FFFFFF' },
    ]);
    store.emit('canvas');
    expect(events.length).toBe(before);
  });
});

describe('refills and batches', () => {
  it('adds several identical spools with their own ids', async () => {
    const m = new SpoolManager(fakeStore() as never, tmp());
    const res = await call(m, '/api/spools', {
      name: 'PLA Basic Grey',
      material: 'PLA',
      color: '#888888',
      quantity: 5,
    });
    expect(res.status).toBe(201);
    const list = res.data.spools as { id: string; name: string; fillNo: number }[];
    expect(list).toHaveLength(5);
    expect(new Set(list.map((s) => s.id)).size).toBe(5);
    expect(list.every((s) => s.name === 'PLA Basic Grey' && s.fillNo === 1)).toBe(true);
    expect((await call(m, '/api/spools', { quantity: 0 })).status).toBe(400);
    expect((await call(m, '/api/spools', { quantity: 2.5 })).status).toBe(400);
  });

  it('refills: same id, previous fill kept, usage tagged with the fill', async () => {
    const store = fakeStore();
    const path = tmp();
    const m = new SpoolManager(store as never, path);
    const plain = (
      (await call(m, '/api/spools', { name: 'Single use' })).data.spool as { id: string }
    ).id;
    expect((await call(m, `/api/spools/${plain}/refill`, {})).status).toBe(409);
    const id = (
      (
        await call(m, '/api/spools', {
          name: 'Old red',
          material: 'PETG',
          color: '#d02020',
          netWeightG: 1000,
          price: 20,
          refillable: true,
        })
      ).data.spool as { id: string }
    ).id;
    await call(m, `/api/spools/${id}/remaining`, { remainingG: 0 });
    const r = await call(m, `/api/spools/${id}/refill`, {
      name: 'New blue',
      material: 'PLA',
      color: '#2050d0',
      price: 15,
    });
    expect(r.status).toBe(200);
    const s = r.data.spool as {
      id: string;
      fillNo: number;
      usedG: number;
      name: string;
      densityGcm3: number;
      fills: { fillNo: number; usedG: number; name: string; price: number }[];
    };
    expect(s.id).toBe(id);
    expect(s.fillNo).toBe(2);
    expect(s.usedG).toBe(0);
    expect(s.name).toBe('New blue');
    expect(s.densityGcm3).toBe(1.24); // material changed → density follows
    expect(s.fills).toEqual([
      expect.objectContaining({ fillNo: 1, usedG: 1000, name: 'Old red', price: 20 }),
    ]);

    await call(m, '/api/spools/assign', { trayKey: 'canvas_0_tray_0', spoolId: id });
    store.emit('print_event', { type: 'print_started', filename: 'x.gcode', resumed: false });
    store.emit('filament_usage', usage('canvas_0_tray_0', 1000));
    store.emit('print_event', { type: 'print_failed', filename: 'x.gcode', reason: 'test' });
    const hist = (await call(m, '/api/spools')).data.history as {
      entries: { fillNo?: number }[];
    }[];
    expect(hist[0].entries[0].fillNo).toBe(2);
  });

  it('migrates spools saved before refills existed', async () => {
    const path = tmp();
    const { writeFileSync } = await import('fs');
    writeFileSync(
      path,
      JSON.stringify({
        spools: [
          {
            id: 'abcdef0123',
            name: 'Legacy',
            brand: '',
            material: 'PLA',
            color: '#ffffff',
            diameterMm: 1.75,
            densityGcm3: 1.24,
            netWeightG: 1000,
            usedG: 10,
            tareWeightG: null,
            price: null,
            lowAlertG: 100,
            notes: '',
            createdAt: 5,
            lastUsedAt: null,
            archived: false,
          },
        ],
        assignments: { mono: 'abcdef0123' },
        history: [],
        currentPrint: null,
      }),
    );
    const m = new SpoolManager(fakeStore() as never, path);
    const snap = (await call(m, '/api/spools')).data as {
      spools: { fillNo: number; fillStartedAt: number; fills: unknown[] }[];
      assignments: object;
    };
    expect(snap.spools[0]).toMatchObject({
      fillNo: 1,
      fillStartedAt: 5,
      fills: [],
      refillable: false,
    });
    expect(snap.assignments).toEqual({});
  });
});

describe('rolls in stock', () => {
  it('takes the next roll from stock (any spool), and merges untouched duplicates', async () => {
    const m = new SpoolManager(fakeStore() as never, tmp());
    const mk = async (extra: object = {}) =>
      (
        await call(m, '/api/spools', {
          name: 'PLA Basic Grey',
          material: 'PLA',
          color: '#888888',
          ...extra,
        })
      ).data.spool as { id: string; stock: number };
    const a = await mk({ stock: 1 });
    await call(m, `/api/spools/${a.id}/remaining`, { remainingG: 0 });
    // Not refillable, but a roll from stock is fine.
    const r1 = await call(m, `/api/spools/${a.id}/refill`, { fromStock: true });
    expect(r1.status).toBe(200);
    expect(r1.data.spool).toMatchObject({ stock: 0, fillNo: 2, usedG: 0 });
    expect((await call(m, `/api/spools/${a.id}/refill`, { fromStock: true })).status).toBe(409);

    const b = await mk();
    const c = await mk({ stock: 2 });
    const used = await mk();
    await call(m, `/api/spools/${used.id}/remaining`, { remainingG: 500 });
    const other = (
      (await call(m, '/api/spools', { name: 'PLA Basic Grey', material: 'PLA', color: '#ff0000' }))
        .data.spool as {
        id: string;
      }
    ).id;
    const res = await call(m, `/api/spools/${a.id}/merge`, { ids: [b.id, c.id, used.id, other] });
    expect(res.status).toBe(200);
    expect(res.data.merged).toEqual([b.id, c.id]); // used and differently coloured are kept
    expect((res.data.spool as { stock: number }).stock).toBe(4); // b (1) + c (1 + 2)
    const ids = ((await call(m, '/api/spools')).data.spools as { id: string }[]).map((s) => s.id);
    expect(ids).not.toContain(b.id);
    expect(ids).toContain(used.id);
  });
});

describe('buy link', () => {
  it('accepts http(s) links and refuses anything else', async () => {
    const m = new SpoolManager(fakeStore() as never, tmp());
    const ok = await call(m, '/api/spools', { name: 'x', buyUrl: 'https://shop.example/pla-grey' });
    expect((ok.data.spool as { buyUrl: string }).buyUrl).toBe('https://shop.example/pla-grey');
    expect((await call(m, '/api/spools', { buyUrl: 'javascript:alert(1)' })).status).toBe(400);
    expect((await call(m, '/api/spools', { buyUrl: 'not a url' })).status).toBe(400);
    const id = (ok.data.spool as { id: string }).id;
    const cleared = await call(m, `/api/spools/${id}`, { buyUrl: '' });
    expect((cleared.data.spool as { buyUrl: string }).buyUrl).toBe('');
  });
});

describe('filament colour names', () => {
  it('learns a new colour name once and keeps it across a restart', async () => {
    const path = tmp();
    const m = new SpoolManager(fakeStore(), path);
    const created = await call(m, '/api/spools', {
      material: 'PETG',
      color: '#123456',
      colorName: 'Midnight Teal',
    });
    expect((created.data.spool as { colorName: string }).colorName).toBe('Midnight Teal');
    // A second spool with the same name (different case) does not add a duplicate.
    await call(m, '/api/spools', { material: 'PLA', color: '#654321', colorName: 'midnight teal' });
    // A built-in name is never learned.
    await call(m, '/api/spools', { material: 'PLA', color: '#000001', colorName: 'Black' });
    m.stop();

    const again = new SpoolManager(fakeStore(), path);
    const colors = (await call(again, '/api/spools')).data.colors as {
      name: string;
      hex: string;
    }[];
    const learned = colors.filter((c) => c.name.toLowerCase() === 'midnight teal');
    expect(learned).toEqual([{ name: 'Midnight Teal', hex: '#123456' }]);
    expect(colors.filter((c) => c.name === 'Black')).toHaveLength(1);
    expect(colors.find((c) => c.name === 'Black')?.hex).toBe('#000000');
  });
});
