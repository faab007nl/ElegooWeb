/**
 * Filament colour names — the names people actually buy filament by ("Galaxy Black",
 * "Sky Blue"), each with the hex the dashboard draws it in.
 *
 * Two lists: the built-in one below, and the names learned from the user's own spools
 * (stored by the service in the spool file, see `SpoolManager`). A name typed on a spool
 * that is in neither list is learned with that spool's hex, so it is offered next time.
 *
 * Imported by both halves, so no DOM, no Node API and no relative import: the service
 * resolves it as `../filament-colors.js`, vite as `../filament-colors`.
 */

export interface NamedColor {
  name: string;
  /** #rrggbb, lower case */
  hex: string;
}

/** A learned list longer than this is a script, not a person naming spools. */
export const MAX_LEARNED_COLORS = 300;

export const BUILTIN_COLORS: readonly NamedColor[] = [
  { name: 'White', hex: '#ffffff' },
  { name: 'Ivory White', hex: '#f4efe1' },
  { name: 'Beige', hex: '#e8d8b8' },
  { name: 'Bone White', hex: '#e6dccb' },
  { name: 'Black', hex: '#000000' },
  { name: 'Galaxy Black', hex: '#1c1c22' },
  { name: 'Grey', hex: '#8c8c8c' },
  { name: 'Light Grey', hex: '#c8c8c8' },
  { name: 'Dark Grey', hex: '#4a4a4a' },
  { name: 'Silver', hex: '#b8bcc2' },
  { name: 'Red', hex: '#d42a2a' },
  { name: 'Dark Red', hex: '#8b1a1a' },
  { name: 'Orange', hex: '#f47b20' },
  { name: 'Yellow', hex: '#ffd200' },
  { name: 'Lemon Yellow', hex: '#f5e94a' },
  { name: 'Gold', hex: '#d4a72c' },
  { name: 'Bronze', hex: '#a0703c' },
  { name: 'Copper', hex: '#b5642f' },
  { name: 'Brown', hex: '#6b4226' },
  { name: 'Wood', hex: '#a07850' },
  { name: 'Green', hex: '#1f9d47' },
  { name: 'Grass Green', hex: '#5cb531' },
  { name: 'Dark Green', hex: '#1b5e20' },
  { name: 'Olive Green', hex: '#6b7c32' },
  { name: 'Mint Green', hex: '#98e0c0' },
  { name: 'Lime Green', hex: '#a6e22e' },
  { name: 'Teal', hex: '#00897b' },
  { name: 'Cyan', hex: '#00b7d6' },
  { name: 'Sky Blue', hex: '#6ec6f0' },
  { name: 'Blue', hex: '#1e5bc6' },
  { name: 'Navy Blue', hex: '#1a2a5e' },
  { name: 'Purple', hex: '#6a2c91' },
  { name: 'Lavender', hex: '#b9a3e3' },
  { name: 'Magenta', hex: '#d0217b' },
  { name: 'Pink', hex: '#f39ac2' },
  { name: 'Transparent', hex: '#eef2f3' },
];

const key = (name: string) => name.trim().toLowerCase();

/** Built-ins first, then learned names that are not already built in (by name). */
export function mergeColors(learned: readonly NamedColor[]): NamedColor[] {
  const seen = new Set(BUILTIN_COLORS.map((c) => key(c.name)));
  const out = [...BUILTIN_COLORS];
  for (const c of learned) {
    if (seen.has(key(c.name))) continue;
    seen.add(key(c.name));
    out.push(c);
  }
  return out;
}

export function findColorByName(list: readonly NamedColor[], name: string): NamedColor | undefined {
  const k = key(name);
  return k ? list.find((c) => key(c.name) === k) : undefined;
}

function rgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Perceptually weighted RGB distance ("redmean"), 0 … ~765. */
function distance(a: [number, number, number], b: [number, number, number]): number {
  const r = (a[0] + b[0]) / 2;
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.sqrt((2 + r / 256) * dr * dr + 4 * dg * dg + (2 + (255 - r) / 256) * db * db);
}

/**
 * The name for a hex the printer (or a picker) reports: an exact match first, otherwise
 * the closest named colour within `maxDistance`. Undefined when nothing is close.
 */
export function nameForHex(
  list: readonly NamedColor[],
  hex: string,
  maxDistance = 60,
): string | undefined {
  const target = rgb(hex);
  if (!target) return undefined;
  let best: NamedColor | undefined;
  let bestD = Number.POSITIVE_INFINITY;
  for (const c of list) {
    const v = rgb(c.hex);
    if (!v) continue;
    const d = distance(target, v);
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best && bestD <= maxDistance ? best.name : undefined;
}
