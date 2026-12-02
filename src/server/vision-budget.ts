/**
 * A daily budget for the vision model (Gemini's free tier: about 500 requests a day per
 * project, reset at midnight Pacific time — Google no longer publishes the number, so it
 * is `AI_VLM_DAILY_LIMIT`).
 *
 * The print monitor used to ask every `AI_INTERVAL` (30 calls an hour at 120 s), which
 * runs out on a print day longer than ~16 h — and once it is out the alerts fall back to
 * nothing and a scheduled start's bed check cannot run. So:
 *
 * - every vision request (monitor, bed check, spool photo) is counted here, persisted, per
 *   Pacific-time day; a 429 marks the day as exhausted;
 * - the monitor *paces* itself (`vlmDecision`): the calls left after a reserve are spread
 *   over whichever ends first, the print or the quota day. A short print still gets a
 *   check every `AI_INTERVAL`; a 30 h print gets one every few minutes instead of none
 *   for its last half;
 * - the reserve (`AI_VLM_RESERVE`) is left for the bed check and spool photos, which only
 *   stop at the hard limit.
 *
 * Ollama (local) has no quota: none of this applies to it. `AI_VLM_DAILY_LIMIT=0` turns
 * the budget off.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import type { ServiceConfig } from './config.js';
import { visionUsagePath } from './data-paths.js';
import { getLogger } from './logger.js';

const log = getLogger('VisionBudget');

const QUOTA_TZ = 'America/Los_Angeles';

/** The quota day `t` falls in (YYYY-MM-DD, Pacific). Exported for tests. */
export function quotaDay(t: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: QUOTA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(t);
}

/** Milliseconds from `t` until the next quota reset (midnight Pacific). Exported for tests. */
export function msUntilReset(t: number): number {
  const day = quotaDay(t);
  // Step forward in 15-minute increments to the first instant of the next day, then
  // back to the exact minute — DST-proof without a timezone library.
  let hi = t + 15 * 60_000;
  while (quotaDay(hi) === day) hi += 15 * 60_000;
  let lo = hi - 15 * 60_000;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (quotaDay(mid) === day) lo = mid;
    else hi = mid;
  }
  return hi - t;
}

interface Usage {
  day: string;
  used: number;
  exhausted: boolean;
}

let usage: Usage | null = null;

function load(now: number): Usage {
  if (!usage) {
    try {
      usage = JSON.parse(readFileSync(visionUsagePath(), 'utf-8')) as Usage;
    } catch {
      usage = { day: quotaDay(now), used: 0, exhausted: false };
    }
  }
  const day = quotaDay(now);
  if (usage.day !== day) usage = { day, used: 0, exhausted: false };
  return usage;
}

function save(): void {
  if (!usage) return;
  try {
    const path = visionUsagePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, JSON.stringify(usage));
    renameSync(`${path}.tmp`, path);
  } catch (err) {
    log.warn(`Could not save: ${(err as Error).message}`);
  }
}

/** Does this config spend a metered quota? (Ollama does not; limit 0 = no budget.) */
export function budgeted(config: ServiceConfig): boolean {
  return config.aiVlmProvider !== 'ollama' && config.aiVlmDailyLimit > 0;
}

/** Count one request about to be sent. */
export function noteVisionRequest(config: ServiceConfig, now = Date.now()): void {
  if (!budgeted(config)) return;
  load(now).used++;
  save();
}

/** Note a response status: a 429 means the quota is gone until the reset. */
export function noteVisionStatus(config: ServiceConfig, status: number, now = Date.now()): void {
  if (!budgeted(config) || status !== 429) return;
  const u = load(now);
  if (!u.exhausted) log.warn('Vision model quota exhausted (429) — no more calls until the reset');
  u.exhausted = true;
  save();
}

/** For the bed check and spool photos: may a request be sent at all (hard limit)? */
export function visionAllowed(config: ServiceConfig, now = Date.now()): boolean {
  if (!budgeted(config)) return true;
  const u = load(now);
  return !u.exhausted && u.used < config.aiVlmDailyLimit;
}

export interface VlmDecisionInput {
  now: number;
  /** Epoch ms of the monitor's last vision call (0 = none yet). */
  lastCallAt: number;
  baseIntervalSec: number;
  used: number;
  limit: number;
  reserve: number;
  exhausted: boolean;
  /** Seconds the print has left, if known. */
  printRemainingSec: number | null;
  msUntilReset: number;
}

/** Should the monitor ask the vision model this round? Pure — exported for tests. */
export function vlmDecision(i: VlmDecisionInput): {
  call: boolean;
  gapSec: number;
  reason?: string;
} {
  if (i.limit <= 0) return { call: true, gapSec: i.baseIntervalSec };
  if (i.exhausted) return { call: false, gapSec: Infinity, reason: 'quota exhausted (429)' };
  const left = i.limit - i.reserve - i.used;
  if (left <= 0) return { call: false, gapSec: Infinity, reason: 'daily budget used up' };
  const untilReset = i.msUntilReset / 1000;
  const horizon =
    i.printRemainingSec != null && i.printRemainingSec > 0
      ? Math.min(i.printRemainingSec, untilReset)
      : untilReset;
  const gapSec = Math.max(i.baseIntervalSec, Math.ceil(horizon / left));
  // Rounds come every baseInterval, so allow a little slack to land on the right round.
  const due = i.lastCallAt === 0 || i.now - i.lastCallAt >= gapSec * 1000 - 5000;
  return { call: due, gapSec };
}

/** Today's usage for the UI and the monitor. */
export function visionUsage(config: ServiceConfig, now = Date.now()) {
  const u = load(now);
  return {
    budgeted: budgeted(config),
    used: u.used,
    exhausted: u.exhausted,
    limit: config.aiVlmDailyLimit,
    reserve: config.aiVlmReserve,
    resetsInMs: msUntilReset(now),
  };
}

/** For tests only. */
export function resetVisionBudgetForTest(): void {
  usage = null;
}

export type CoverageLevel = 'ok' | 'reduced' | 'unavailable';

/** A check sparser than this is "AI detection might not be available". */
export const REDUCED_GAP_SEC = 600;

/**
 * Will the monitor be able to watch this print? `unavailable`: no calls left (or a 429)
 * until the reset; `reduced`: the pacing would space checks more than REDUCED_GAP_SEC
 * apart. Pure — exported for tests.
 */
export function printCoverage(i: Omit<VlmDecisionInput, 'now' | 'lastCallAt'>): {
  level: CoverageLevel;
  gapSec: number;
} {
  if (i.limit <= 0) return { level: 'ok', gapSec: i.baseIntervalSec };
  const d = vlmDecision({ ...i, now: 0, lastCallAt: 0 });
  if (!Number.isFinite(d.gapSec)) return { level: 'unavailable', gapSec: Infinity };
  return { level: d.gapSec > REDUCED_GAP_SEC ? 'reduced' : 'ok', gapSec: d.gapSec };
}

/** "5 h 20 min" */
export function formatDuration(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(min / 60);
  return h ? `${h} h ${min % 60} min` : `${min} min`;
}
