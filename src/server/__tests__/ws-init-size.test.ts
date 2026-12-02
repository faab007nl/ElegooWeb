/**
 * The `init` message must stay small however long the service has been sampling.
 * On 2026-12-02 a day of 1 Hz chart history made it 55 MB, past the slow-client limit,
 * and every dashboard connection was dropped and retried forever.
 */

import { describe, expect, it } from 'vitest';
import { INIT_CHART_WINDOW_MS, recentChartPoints } from '../ws-transport.js';

const day = (now: number) =>
  Array.from({ length: 86_400 }, (_, i) => ({
    t: now - (86_400 - i) * 1000,
    values: { nozzle: 210, bed: 60, chamber: 35 },
  }));

describe('recentChartPoints', () => {
  it('keeps only the last hour of a day of 1 Hz samples, in order', () => {
    const now = 1_800_000_000_000;
    const pts = recentChartPoints(day(now), now);
    expect(pts.length).toBe(3600);
    expect(pts[0].t).toBeGreaterThanOrEqual(now - INIT_CHART_WINDOW_MS);
    expect(pts.at(-1)?.t).toBe(now - 1000);
    // A few MB at most, not tens.
    expect(JSON.stringify(pts).length).toBeLessThan(5 * 1024 * 1024);
  });

  it('handles empty and all-recent histories', () => {
    expect(recentChartPoints([], 1000)).toEqual([]);
    const recent = [{ t: 990 }, { t: 995 }];
    expect(recentChartPoints(recent, 1000)).toEqual(recent);
  });
});
