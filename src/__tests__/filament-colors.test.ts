import { describe, expect, it } from 'vitest';
import { BUILTIN_COLORS, findColorByName, mergeColors, nameForHex } from '../filament-colors';

describe('filament colour names', () => {
  it('names an exact hex and a near one, and nothing for a far one', () => {
    expect(nameForHex(BUILTIN_COLORS, '#ffffff')).toBe('White');
    expect(nameForHex(BUILTIN_COLORS, 'fefefe')).toBe('White');
    expect(nameForHex(BUILTIN_COLORS, '#ffd201')).toBe('Yellow');
    expect(nameForHex([{ name: 'White', hex: '#ffffff' }], '#000000')).toBeUndefined();
    expect(nameForHex(BUILTIN_COLORS, 'not a colour')).toBeUndefined();
  });

  it('finds names case-insensitively', () => {
    expect(findColorByName(BUILTIN_COLORS, '  sky blue ')?.hex).toBe('#6ec6f0');
    expect(findColorByName(BUILTIN_COLORS, '')).toBeUndefined();
  });

  it('adds learned names after the built-ins, skipping duplicates by name', () => {
    const all = mergeColors([
      { name: 'Midnight Teal', hex: '#123456' },
      { name: 'white', hex: '#fafafa' },
    ]);
    expect(all).toHaveLength(BUILTIN_COLORS.length + 1);
    expect(all.at(-1)).toEqual({ name: 'Midnight Teal', hex: '#123456' });
  });

  it('keeps every built-in hex a valid lower-case #rrggbb', () => {
    for (const c of BUILTIN_COLORS) expect(c.hex).toMatch(/^#[0-9a-f]{6}$/);
  });
});
