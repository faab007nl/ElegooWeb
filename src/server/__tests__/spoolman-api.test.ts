/**
 * The read-only Spoolman API Spooler (OrcaSlicer plugin) reads. Spools are generated here;
 * the shapes asserted are the fields Spooler's source reads (spoolman-api.ts header).
 */

import { EventEmitter } from 'events';
import type { IncomingMessage, ServerResponse } from 'http';
import { describe, expect, it } from 'vitest';
import type { Spool } from '../spool-manager.js';
import { SPOOLMAN_VERSION, handleSpoolmanApi, numericId } from '../spoolman-api.js';

function spool(over: Partial<Spool> = {}): Spool {
  return {
    id: 'a1b2c3d4e5',
    name: 'Rapid PETG',
    brand: 'Elegoo',
    material: 'PETG',
    color: '#FFD200',
    colorName: 'Yellow',
    diameterMm: 1.75,
    densityGcm3: 1.27,
    netWeightG: 1000,
    usedG: 250,
    tareWeightG: 180,
    price: 20,
    lowAlertG: 100,
    notes: '',
    createdAt: Date.UTC(2026, 10, 1),
    lastUsedAt: null,
    archived: false,
    fillNo: 1,
    fillStartedAt: Date.UTC(2026, 10, 1),
    fills: [],
    refillable: false,
    stock: 2,
    buyUrl: '',
    ...over,
  };
}

const source = () => ({
  spools: [spool(), spool({ id: '0000000001', name: 'Old PLA', archived: true })],
  assignments: { canvas_0_tray_1: 'a1b2c3d4e5' },
});

function call(url: string, method = 'GET'): { status: number; body: unknown; handled: boolean } {
  let status = 0;
  let body: unknown;
  const req = Object.assign(new EventEmitter(), { url, method, headers: {}, resume() {} });
  const res = {
    setHeader() {},
    writeHead(s: number) {
      status = s;
      return res;
    },
    end(b: string) {
      body = JSON.parse(b);
    },
  } as unknown as ServerResponse;
  const handled = handleSpoolmanApi(req as unknown as IncomingMessage, res, source);
  return { status, body, handled };
}

describe('Spoolman-compatible API', () => {
  it('ignores other paths', () => {
    expect(call('/api/spools').handled).toBe(false);
    expect(call('/spoolmanx/api/v1/info').handled).toBe(false);
  });

  it('answers /info with a version Spooler cannot parse (so it never sends writes)', () => {
    const r = call('/spoolman/api/v1/info');
    expect(r.status).toBe(200);
    expect((r.body as { version: string }).version).toBe(SPOOLMAN_VERSION);
    expect(SPOOLMAN_VERSION).not.toMatch(/^v?\d+\.\d+\.\d+/);
  });

  it('lists active spools with the fields Spooler reads', () => {
    const r = call('/spoolman/api/v1/spool');
    const list = r.body as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    const s = list[0] as {
      id: number;
      remaining_weight: number;
      used_weight: number;
      initial_weight: number;
      location: string;
      archived: boolean;
      filament: { id: number; color_hex: string; vendor: { name: string }; name: string };
    };
    expect(s.id).toBe(numericId('a1b2c3d4e5'));
    expect(Number.isSafeInteger(s.id)).toBe(true);
    expect(s.remaining_weight).toBe(750);
    expect(s.used_weight).toBe(250);
    expect(s.initial_weight).toBe(1000);
    expect(s.location).toBe('Slot 2');
    expect(s.archived).toBe(false);
    expect(s.filament.id).toBe(s.id);
    expect(s.filament.color_hex).toBe('ffd200');
    expect(s.filament.vendor.name).toBe('Elegoo');
    expect(s.filament.name).toBe('Rapid PETG Yellow');
  });

  it('includes archived spools only when asked', () => {
    expect((call('/spoolman/api/v1/spool?allow_archived=true').body as unknown[]).length).toBe(2);
  });

  it('serves a filament by its integer id, and 404s unknown ones', () => {
    const id = numericId('a1b2c3d4e5');
    expect(call(`/spoolman/api/v1/filament/${id}`).status).toBe(200);
    expect(call('/spoolman/api/v1/filament/42').status).toBe(404);
  });

  it('has no extra fields and refuses writes', () => {
    expect(call('/spoolman/api/v1/field/spool').body).toEqual([]);
    expect(call('/spoolman/api/v1/filament/1', 'PATCH').status).toBe(403);
    expect(call('/spoolman/api/v1/field/spool/dried', 'POST').status).toBe(403);
  });
});
