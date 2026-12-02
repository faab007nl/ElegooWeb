import { describe, expect, it } from 'vitest';
import { type AIAnalysis, scoreRound } from '../ai-monitor.js';

const a = (
  source: AIAnalysis['source'],
  status: AIAnalysis['status'],
  failed = false,
): AIAnalysis => ({
  timestamp: 0,
  source,
  status,
  confidence: 0.5,
  issues: status === 'ok' ? [] : [{ type: 'blob', description: 'x', confidence: 0.5 } as never],
  description: `${source} ${status}`,
  durationMs: 0,
  ...(failed ? { failed: true } : {}),
});
const on = { requireConfirm: true, vlmEnabled: true };

describe('scoreRound', () => {
  it('ignores a local detection the VLM calls ok (the false alarms seen on the CC2)', () => {
    const r = scoreRound([a('local', 'critical'), a('vlm', 'ok')], on);
    expect(r.status).toBe('ok');
    expect(r.vetoed.map((x) => x.source)).toEqual(['local']);
  });
  it('counts both when the VLM agrees', () => {
    const r = scoreRound([a('local', 'critical'), a('vlm', 'warning')], on);
    expect(r.status).toBe('critical');
    expect(r.counted.map((x) => x.source)).toEqual(['local', 'vlm']);
  });
  it('caps a local detection at warning when the VLM failed this round', () => {
    expect(scoreRound([a('local', 'critical'), a('vlm', 'ok', true)], on).status).toBe('warning');
    expect(scoreRound([a('local', 'critical')], on).status).toBe('warning');
  });
  it('lets the VLM alert on its own, and never vetoes motion', () => {
    expect(scoreRound([a('local', 'ok'), a('vlm', 'critical')], on).status).toBe('critical');
    expect(scoreRound([a('motion', 'warning'), a('vlm', 'ok')], on).status).toBe('warning');
  });
  it('keeps the old behaviour without a VLM or with the setting off', () => {
    expect(
      scoreRound([a('local', 'critical')], { requireConfirm: true, vlmEnabled: false }).status,
    ).toBe('critical');
    expect(
      scoreRound([a('local', 'critical'), a('vlm', 'ok')], {
        requireConfirm: false,
        vlmEnabled: true,
      }).status,
    ).toBe('critical');
  });
});

describe('scoreRound with a paced VLM', () => {
  it('does not count a local detection in a round the VLM was skipped', async () => {
    const { scoreRound } = await import('../ai-monitor.js');
    const local = {
      timestamp: 0,
      source: 'local' as const,
      status: 'critical' as const,
      confidence: 0.7,
      issues: [],
      description: 'stringing',
      durationMs: 1,
    };
    const r = scoreRound([local], { requireConfirm: true, vlmEnabled: true, vlmSkipped: true });
    expect(r.status).toBe('ok');
    expect(r.vetoed).toHaveLength(1);
  });
});
