/**
 * Discord notification preferences — which events are posted, how often progress is
 * posted, whether snapshots are attached and whether urgent ones @mention.
 *
 * The webhook URL and the mention target stay in the environment (`DISCORD_WEBHOOK_URL`,
 * `DISCORD_MENTION`): they are secrets / identities and never travel over this API. Only
 * these preferences are editable at runtime, from the Settings tab, and they persist in
 * `<DATA_DIR>/discord-settings.json` so they survive a restart.
 *
 *   GET  /api/config/discord        — { enabled, settings, notifications, status }
 *   POST /api/config/discord        — partial settings; returns the saved settings
 *   POST /api/config/discord/test   — send a test message
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { dirname } from 'path';

/** The notification kinds a user can switch on or off, in the order the UI lists them. */
export const DISCORD_NOTIFICATIONS = [
  { key: 'print_started', label: 'Print started' },
  { key: 'first_layer_complete', label: 'First layer complete' },
  { key: 'print_progress', label: 'Progress updates' },
  { key: 'print_completed', label: 'Print completed' },
  { key: 'print_failed', label: 'Print failed or stopped' },
  { key: 'filament_runout', label: 'Filament runout' },
  { key: 'error', label: 'Printer errors and warnings' },
  { key: 'ai_alert', label: 'AI monitor alerts' },
  { key: 'spool', label: 'Spool low / empty / not enough for a print' },
  { key: 'schedule', label: 'Schedules (pauses, resumes, scheduled starts)' },
  { key: 'firmware', label: 'Firmware updates' },
  { key: 'power', label: 'Printer power (smart plug on / off)' },
  { key: 'connection', label: 'Printer connected / disconnected' },
] as const;

export type DiscordNotificationKey = (typeof DISCORD_NOTIFICATIONS)[number]['key'];

export interface DiscordSettings {
  events: Record<DiscordNotificationKey, boolean>;
  /** Post progress every N percent. The store emits at PROGRESS_INTERVAL, so N below that has no effect. */
  progressStep: number;
  /** Attach a camera snapshot where the event supports it. */
  snapshots: boolean;
  /** @mention DISCORD_MENTION on urgent events (only if DISCORD_MENTION is set). */
  mentionUrgent: boolean;
}

export const PROGRESS_STEPS = [5, 10, 20, 25, 50] as const;

export function defaultDiscordSettings(progressInterval: number): DiscordSettings {
  const events = {} as Record<DiscordNotificationKey, boolean>;
  for (const n of DISCORD_NOTIFICATIONS) events[n.key] = true;
  const step = PROGRESS_STEPS.find((s) => s >= progressInterval) ?? 50;
  return { events, progressStep: step, snapshots: true, mentionUrgent: true };
}

/**
 * Merge an untrusted object onto `base`: unknown keys dropped, wrong types ignored.
 * Used for both the file on disk and a POST body, so a partial update is just a smaller
 * object.
 */
export function normaliseDiscordSettings(raw: unknown, base: DiscordSettings): DiscordSettings {
  const out: DiscordSettings = { ...base, events: { ...base.events } };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;

  if (typeof r.events === 'object' && r.events !== null && !Array.isArray(r.events)) {
    const ev = r.events as Record<string, unknown>;
    for (const n of DISCORD_NOTIFICATIONS) {
      if (typeof ev[n.key] === 'boolean') out.events[n.key] = ev[n.key] as boolean;
    }
  }
  if (
    typeof r.progressStep === 'number' &&
    (PROGRESS_STEPS as readonly number[]).includes(r.progressStep)
  ) {
    out.progressStep = r.progressStep;
  }
  if (typeof r.snapshots === 'boolean') out.snapshots = r.snapshots;
  if (typeof r.mentionUrgent === 'boolean') out.mentionUrgent = r.mentionUrgent;
  return out;
}

/** Load from disk; a missing or unreadable file yields the defaults. */
export function loadDiscordSettings(path: string, progressInterval: number): DiscordSettings {
  const defaults = defaultDiscordSettings(progressInterval);
  try {
    return normaliseDiscordSettings(JSON.parse(readFileSync(path, 'utf-8')), defaults);
  } catch {
    return defaults;
  }
}

/** Atomic write (temp file + rename), so a crash mid-write never leaves half a file. */
export function saveDiscordSettings(path: string, settings: DiscordSettings): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2));
  renameSync(tmp, path);
}

/** What the routes need from the integration — an interface, so tests need no webhook. */
export interface DiscordSettingsTarget {
  readonly settings: DiscordSettings;
  readonly status: string;
  updateSettings(partial: unknown): DiscordSettings;
  sendTest(): Promise<void>;
}

const MAX_BODY_BYTES = 16 * 1024;

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readJson(
  req: IncomingMessage,
  res: ServerResponse,
  handle: (body: unknown) => void,
): void {
  let raw = '';
  let aborted = false;
  req.on('data', (chunk: Buffer) => {
    if (aborted) return;
    raw += chunk.toString('utf-8');
    if (raw.length > MAX_BODY_BYTES) {
      aborted = true;
      json(res, 413, { error: 'Request body too large' });
    }
  });
  req.on('end', () => {
    if (aborted) return;
    try {
      handle(raw.trim() ? JSON.parse(raw) : {});
    } catch {
      json(res, 400, { error: 'Invalid JSON' });
    }
  });
}

/** Handles `/api/config/discord*`. Returns false when the path is not ours. */
export function handleDiscordSettingsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  target: DiscordSettingsTarget | null,
): boolean {
  const path = (req.url || '').split('?')[0];
  if (path !== '/api/config/discord' && path !== '/api/config/discord/test') return false;

  if (path === '/api/config/discord' && req.method === 'GET') {
    json(res, 200, {
      enabled: !!target,
      settings: target?.settings ?? null,
      notifications: DISCORD_NOTIFICATIONS,
      progressSteps: PROGRESS_STEPS,
      status: target?.status ?? 'disabled',
    });
    return true;
  }
  if (req.method !== 'POST') {
    json(res, 405, { error: 'Method not allowed' });
    return true;
  }
  if (!target) {
    json(res, 409, { error: 'Discord is not configured (set DISCORD_WEBHOOK_URL)' });
    return true;
  }
  if (path === '/api/config/discord/test') {
    target
      .sendTest()
      .then(() => json(res, 200, { ok: true }))
      .catch((err: Error) => json(res, 502, { error: err.message }));
    return true;
  }
  readJson(req, res, (body) => {
    try {
      json(res, 200, { ok: true, settings: target.updateSettings(body) });
    } catch (err) {
      json(res, 500, { error: `Could not save: ${(err as Error).message}` });
    }
  });
  return true;
}
