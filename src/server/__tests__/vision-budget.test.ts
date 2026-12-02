import { describe, expect, it } from 'vitest';
import { msUntilReset, printCoverage, quotaDay, vlmDecision } from '../vision-budget.js';

const H = 3600;
const base = {
  now: 1_000_000_000,
  lastCallAt: 0,
  baseIntervalSec: 120,
  used: 0,
  limit: 500,
  reserve: 20,
  exhausted: false,
  printRemainingSec: null as number | null,
  msUntilReset: 24 * H * 1000,
};

describe('vision budget', () => {
  it('resets at midnight Pacific', () => {
    // 2026-11-20 07:59 UTC = 23:59 PST (UTC-8); 08:01 UTC is the next Pacific day.
    expect(quotaDay(Date.UTC(2026, 10, 20, 7, 59))).toBe('2026-11-19');
    expect(quotaDay(Date.UTC(2026, 10, 20, 8, 1))).toBe('2026-11-20');
    const ms = msUntilReset(Date.UTC(2026, 10, 20, 7, 0));
    expect(Math.abs(ms - 3_600_000)).toBeLessThan(2000);
  });

  it('a short print keeps the normal interval', () => {
    const d = vlmDecision({ ...base, printRemainingSec: 8 * H });
    expect(d.gapSec).toBe(120);
    expect(d.call).toBe(true);
  });

  it('a long print is spread over the budget left', () => {
    // 30 h left but the quota resets in 20 h: 480 calls over 20 h = one per 150 s.
    const d = vlmDecision({ ...base, printRemainingSec: 30 * H, msUntilReset: 20 * H * 1000 });
    expect(d.gapSec).toBe(150);
    // Late in the day with 400 used: 80 left over 10 h = one per 450 s.
    const late = vlmDecision({
      ...base,
      used: 400,
      printRemainingSec: 12 * H,
      msUntilReset: 10 * H * 1000,
      lastCallAt: base.now - 300_000,
    });
    expect(late.gapSec).toBe(450);
    expect(late.call).toBe(false);
    expect(vlmDecision({ ...base, ...late, lastCallAt: base.now - 450_000 } as never).call).toBe(
      true,
    );
  });

  it('keeps the reserve, stops on a 429, and does nothing with no limit', () => {
    expect(vlmDecision({ ...base, used: 480 }).call).toBe(false);
    expect(vlmDecision({ ...base, exhausted: true }).call).toBe(false);
    expect(vlmDecision({ ...base, limit: 0, used: 9999 }).call).toBe(true);
  });
});

describe('print coverage warning', () => {
  const cov = { ...base } as Record<string, unknown>;
  delete cov.now;
  delete cov.lastCallAt;
  const c = cov as Parameters<typeof printCoverage>[0];

  it('is ok for a print the budget covers', () => {
    expect(printCoverage({ ...c, printRemainingSec: 10 * H }).level).toBe('ok');
  });
  it('is reduced when checks would be more than 10 min apart', () => {
    // 30 left, 10 h to the reset: one per 20 min.
    const r = printCoverage({
      ...c,
      used: 450,
      printRemainingSec: 12 * H,
      msUntilReset: 10 * H * 1000,
    });
    expect(r.level).toBe('reduced');
    expect(r.gapSec).toBe(1200);
  });
  it('is unavailable when the budget is gone or Google refused', () => {
    expect(printCoverage({ ...c, used: 480 }).level).toBe('unavailable');
    expect(printCoverage({ ...c, exhausted: true }).level).toBe('unavailable');
  });
});
