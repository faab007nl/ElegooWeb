import { describe, expect, it } from 'vitest';
import { parseSuggestion } from '../spool-vision.js';

describe('parseSuggestion', () => {
  it('reads a fenced JSON reply and normalises it', () => {
    const r = parseSuggestion(
      '```json\n{"is_filament":true,"brand":"ELEGOO","material":"PETG","product_name":"","color_name":"Red","color_hex":"#D22222","net_weight_g":1,"diameter_mm":1.75,"nozzle_temp_min":230,"nozzle_temp_max":260,"confidence":0.9,"notes":""}\n```',
    );
    expect(r).toMatchObject({
      name: 'ELEGOO PETG Red',
      brand: 'ELEGOO',
      material: 'PETG',
      color: '#d22222',
      netWeightG: 1000, // "1" = 1 kg
      diameterMm: 1.75,
      confidence: 0.9,
    });
  });
  it('drops implausible values instead of trusting them', () => {
    const r = parseSuggestion(
      '{"brand":"X","material":"PLA","color_hex":"red","net_weight_g":99999,"diameter_mm":9,"confidence":7}',
    );
    expect(r).toMatchObject({ color: '', netWeightG: null, diameterMm: null, confidence: 0.5 });
  });
  it('reports a non-filament photo or a non-JSON reply', () => {
    expect(parseSuggestion('{"is_filament":false}')).toMatch(/No filament/);
    expect(parseSuggestion('I cannot see a label')).toMatch(/did not return/);
  });
});
