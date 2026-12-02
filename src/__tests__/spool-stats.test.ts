import { describe, expect, it } from 'vitest';
import {
  bucketUsage,
  onHandByMaterial,
  startOf,
  summarize,
  usageByMaterial,
} from '../ui/spool-stats';

const rec = (at: Date, grams: number) => ({
  at: at.getTime(),
  outcome: 'completed' as const,
  entries: [{ spoolId: 'a', grams }],
});
const NOW = new Date(2026, 10, 19, 15, 0); // Thu 19 Nov 2026, local time

describe('spool stats', () => {
  it('weeks start on Monday, months on the 1st', () => {
    expect(startOf('week', NOW).getDate()).toBe(16);
    expect(startOf('month', NOW).getDate()).toBe(1);
  });
  it('buckets usage by day, week and month', () => {
    const h = [
      rec(new Date(2026, 10, 19, 9), 10),
      rec(new Date(2026, 10, 18, 22), 5),
      rec(new Date(2026, 9, 3), 100),
    ];
    const days = bucketUsage(h, 'day', NOW);
    expect(days).toHaveLength(30);
    expect(days.at(-1)!.grams).toBe(10);
    expect(days.at(-2)!.grams).toBe(5);
    expect(bucketUsage(h, 'week', NOW).at(-1)!.grams).toBe(15);
    const months = bucketUsage(h, 'month', NOW);
    expect(months.at(-1)!.grams).toBe(15);
    expect(months.at(-2)!.grams).toBe(100);
  });
  it('averages over the time since records began when that is shorter', () => {
    const s = summarize(
      [rec(new Date(2026, 10, 17, 12), 30), rec(new Date(2026, 10, 19, 9), 30)],
      NOW,
    );
    expect(s.today).toBe(30);
    expect(s.avgPerDay).toBeCloseTo(20); // 60 g over 3 days, not over 30
    expect(s.avgPerPrint).toBe(30);
  });
  it('groups filament on hand by material, with stable colours and Other', () => {
    const spools = 'ABCDEFGHI'.split('').map((m, i) => ({
      id: m,
      name: m,
      material: m,
      netWeightG: 100 * (i + 1),
      usedG: 0,
      archived: false,
    }));
    const slices = onHandByMaterial(spools);
    expect(slices.find((x) => x.key.startsWith('Other'))?.slot).toBe(7);
    expect(slices.filter((x) => x.slot < 7)).toHaveLength(7);
    expect(onHandByMaterial(spools.slice(0, 3)).find((x) => x.key === 'A')?.slot).toBe(0);
  });
  it('sums usage by material', () => {
    const spools = [
      { id: 'a', name: 'a', material: 'PLA', netWeightG: 1000, usedG: 0, archived: false },
    ];
    expect(usageByMaterial([rec(new Date(2026, 10, 18), 12)], spools, 30, NOW)).toEqual([
      { key: 'PLA', grams: 12 },
    ]);
  });
});
