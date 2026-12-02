/**
 * "Is the build plate clear?" — asked of the vision model just before a scheduled start
 * (scheduled-start.ts), as an extra check on top of the human's confirmation.
 *
 * Results: `clear: true` (start), `clear: false` (something on the plate — do not start),
 * `clear: null` (could not check: dark, blocked, camera or model error — do not start
 * either: "to be sure"), or `skipped` (no camera / no vision model configured at all — the
 * human's confirmation is all there is, as before this check existed).
 *
 * The light is switched on first if it is off (a pause-schedule window may have turned it
 * off), and the service waits for a fresh camera frame before asking.
 */

import type { ServiceConfig } from './config.js';
import type { StateStore } from './state-store.js';
import type { MqttBridge } from './mqtt-bridge.js';
import { getSnapshot } from './rest-api.js';
import { askVisionModel, visionConfigured } from './vision.js';

export interface BedCheck {
  clear: boolean | null;
  reason: string;
  /** No camera or vision model configured — nothing was checked. */
  skipped?: boolean;
}

const SYSTEM_PROMPT = `You check whether a 3D printer's build plate is clear before a new print starts.
Reply with ONE JSON object and nothing else:
{"plate_visible": boolean, "clear": boolean, "confidence": number, "reason": string}
Rules:
- clear = true only if the build plate surface is completely empty: no printed parts, no
  leftover plastic, no tools, no loose objects of any size.
- Ignore the printer's own fixed parts: toolhead, frame, rails, wipe/purge hardware at the edges.
- plate_visible = false if you cannot see the plate well enough to judge (too dark, blurred,
  blocked by the toolhead); then clear = false.
- confidence: 0..1 how sure you are. reason: one short sentence.`;

const USER_PROMPT = 'Is the build plate in this camera frame completely clear?';

/** Parse the model's reply. Exported for tests. */
export function parseBedReply(content: string): BedCheck {
  const m = content.match(/\{[\s\S]*\}/);
  if (!m) return { clear: null, reason: 'the vision model gave no answer' };
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(m[0]) as Record<string, unknown>;
  } catch {
    return { clear: null, reason: 'the vision model gave an unreadable answer' };
  }
  const reason = typeof r.reason === 'string' ? r.reason.slice(0, 200) : '';
  if (r.plate_visible === false)
    return { clear: null, reason: reason || 'the plate is not visible' };
  const conf = typeof r.confidence === 'number' ? r.confidence : 0;
  if (r.clear === true && conf >= 0.6) return { clear: true, reason };
  if (r.clear === true)
    return { clear: null, reason: `not sure the plate is clear (${Math.round(conf * 100)}%)` };
  return { clear: false, reason: reason || 'something is on the plate' };
}

export async function checkBedClear(
  config: ServiceConfig,
  store: StateStore,
  bridge: MqttBridge,
): Promise<BedCheck> {
  if (!config.cameraEnabled || !visionConfigured(config)) {
    return { clear: null, reason: 'no camera or vision model configured', skipped: true };
  }
  try {
    const led = (store.status as { led?: { status?: number } } | null)?.led?.status;
    // Light on so the camera sees the plate; then wait past the snapshot cache (5 s).
    if (led !== 1) bridge.sendCommand(1029, { power: 1 });
    await new Promise((r) => setTimeout(r, led !== 1 ? 7000 : 6000));
    const jpeg = await getSnapshot(config);
    if (!jpeg) return { clear: null, reason: 'no camera image' };
    return parseBedReply(await askVisionModel(jpeg, SYSTEM_PROMPT, USER_PROMPT, config));
  } catch (err) {
    return { clear: null, reason: `bed check failed: ${(err as Error).message.slice(0, 120)}` };
  }
}
