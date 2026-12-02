/**
 * Keep the printer light ON while a print is actively running.
 *
 * The AI print monitor (ai-monitor.ts) and the vision model see the print through the
 * camera, and in a dark enclosure they see nothing. So while the printer is *printing*
 * (machine_status 2 and not paused / ended):
 *
 * - the light is switched back on whenever it reports off (at most once per RETRY_MS);
 * - a "light off" command (1029 power 0) from the browser or `/mcp` is refused —
 *   `lightLocked()` is the shared test, and the dashboard greys out its switch with it.
 *
 * A *paused* print is not locked, so a pause-schedule window can still turn the light off
 * for the night (print-schedule.ts waits until the print is paused before doing so).
 */

import type { StateStore } from './state-store.js';
import type { MqttBridge } from './mqtt-bridge.js';
import { printerActivity } from '../print-queue-shared.js';
import { getLogger } from './logger.js';

const log = getLogger('Light');

export const LIGHT_METHOD = 1029;
const RETRY_MS = 30_000;

/** Is the printer actively printing, so the light must stay on? */
export function lightLocked(status: StateStore['status'] | null | undefined): boolean {
  const ms = status?.machine_status;
  return printerActivity(ms?.status, ms?.sub_status) === 'printing';
}

/** Would this command switch the light off? */
export function isLightOff(method: number, params: Record<string, unknown> | undefined): boolean {
  return method === LIGHT_METHOD && Number(params?.power) === 0;
}

export class LightKeeper {
  private lastSent = 0;
  private timer: ReturnType<typeof setInterval>;

  constructor(
    private store: StateStore,
    private bridge: MqttBridge,
    private now: () => number = Date.now,
  ) {
    store.on('status', () => this.tick());
    this.timer = setInterval(() => this.tick(), 10_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  tick(): void {
    const s = this.store.status;
    if (!this.bridge.isConnected || !s || !lightLocked(s)) return;
    const led = (s as { led?: { status?: number } }).led?.status;
    if (led !== 0) return; // on, or not reported
    const now = this.now();
    if (now - this.lastSent < RETRY_MS) return;
    this.lastSent = now;
    this.bridge.sendCommand(LIGHT_METHOD, { power: 1 });
    log.info('Light was off during a print — switched it back on (the AI monitor needs it)');
  }
}
