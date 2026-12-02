/**
 * Printer power — the header button and Settings → Printer power, for the Tapo smart plug
 * the service drives (src/server/power-manager.ts).
 *
 * Switching on is never asked about. Switching off always asks, and the service refuses it
 * while a print runs, is paused or the firmware is updating; when it only objects because
 * the printer's state is unknown or the nozzle is still hot, the button offers to do it
 * anyway after a second, explicit confirmation.
 */

import { confirmDialog } from './confirm-dialog';
import { escapeHtml, fetchTimeout } from './helpers';
import { toast } from './toast';

interface PowerSettings {
  autoOffAfterPrint: boolean;
  delayMin: number;
  followSchedule: boolean;
  marginMin: number;
  maxNozzleC: number;
  pricePerKwh: number | null;
}

interface PowerStatus {
  configured: boolean;
  plug: {
    reachable: boolean;
    on: boolean | null;
    watts: number | null;
    model: string;
    nickname: string;
    error: string;
    at: number;
  };
  settings: PowerSettings;
  pending: { why: 'print' | 'schedule'; at: number; waiting: string | null } | null;
  offForSchedule: boolean;
  last: { at: number; kind: string; message: string } | null;
}

let status: PowerStatus | null = null;
let busy = false;

async function post(
  path: string,
  body: unknown,
): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  try {
    const res = await fetchTimeout(
      path,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      15_000,
    );
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, data };
  } catch {
    return { ok: false, data: { error: 'Network error' } };
  }
}

function renderButton(): void {
  const btn = document.getElementById('power-btn') as HTMLButtonElement | null;
  if (!btn) return;
  if (!status?.configured) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  const p = status.plug;
  const state = !p.reachable ? 'unknown' : p.on ? 'on' : 'off';
  btn.dataset.state = state;
  const label = btn.querySelector('.power-label') as HTMLElement | null;
  const text =
    state === 'unknown'
      ? 'Plug ?'
      : state === 'on'
        ? p.watts != null
          ? `${Math.round(p.watts)} W`
          : 'On'
        : 'Off';
  if (label) label.textContent = text;
  const pending = status.pending
    ? ` — switching off ${status.pending.why === 'print' ? 'after the print' : 'for the pause window'}${status.pending.waiting ? ` (waiting: ${status.pending.waiting})` : ` at ${new Date(status.pending.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}`
    : '';
  btn.title =
    state === 'unknown'
      ? `Smart plug unreachable: ${p.error || 'no answer'}`
      : `Printer power is ${state}${pending}. Click to switch ${state === 'on' ? 'off' : 'on'}.`;
  btn.setAttribute(
    'aria-label',
    state === 'unknown'
      ? 'Printer power: plug unreachable'
      : `Printer power ${state}. Switch ${state === 'on' ? 'off' : 'on'}`,
  );
  btn.disabled = busy;
}

async function switchPower(on: boolean, force = false): Promise<void> {
  busy = true;
  renderButton();
  try {
    const { ok, data } = await post('/api/power', { on, force });
    if (ok) {
      onPowerStatus(data);
      toast(`Printer switched ${on ? 'on' : 'off'}`, 'success');
      return;
    }
    const error = String(data.error ?? 'The plug did not switch');
    if (!on && data.canForce === true && !force) {
      const again = await confirmDialog({
        title: 'Switch off anyway?',
        message: `${error}.\nCutting power with a hot nozzle stops the hotend fan, which can clog the nozzle.`,
        confirmLabel: 'Switch off anyway',
        tone: 'danger',
      });
      if (again) {
        busy = false;
        await switchPower(false, true);
      }
      return;
    }
    toast(error, 'error');
  } finally {
    busy = false;
    renderButton();
  }
}

async function onButton(): Promise<void> {
  const p = status?.plug;
  if (!status?.configured || !p) return;
  if (!p.reachable) {
    toast(`Smart plug unreachable: ${p.error || 'no answer'}`, 'error');
    return;
  }
  if (!p.on) {
    await switchPower(true);
    return;
  }
  const ok = await confirmDialog({
    title: 'Switch the printer off?',
    message:
      'This cuts the power at the smart plug. It is refused while a print is running or paused, or the firmware is updating.',
    confirmLabel: 'Switch off',
    tone: 'warning',
  });
  if (ok) await switchPower(false);
}

export function onPowerStatus(s: unknown): void {
  if (!s || typeof s !== 'object' || !('configured' in s)) return;
  status = s as PowerStatus;
  renderButton();
  renderStatusLine();
}

export function onPowerEvent(e: Record<string, unknown>): void {
  const kind = String(e.kind);
  toast(String(e.message ?? ''), kind === 'failed' ? 'warning' : 'info');
}

export async function initPower(): Promise<void> {
  document.getElementById('power-btn')?.addEventListener('click', () => void onButton());
  try {
    const res = await fetchTimeout('/api/power');
    if (res.ok) onPowerStatus(await res.json());
  } catch {
    /* the WebSocket brings it later */
  }
}

// ── Settings → Printer power ──

function renderStatusLine(): void {
  const el = document.getElementById('power-settings-status');
  if (!el || !status) return;
  const p = status.plug;
  const parts: string[] = [];
  if (!p.reachable)
    parts.push(`<span class="ai-config-off">Unreachable</span> ${escapeHtml(p.error)}`);
  else {
    parts.push(
      `<span class="ai-config-on">${p.on ? 'On' : 'Off'}</span> ${escapeHtml([p.nickname, p.model].filter(Boolean).join(' · '))}`,
    );
    parts.push(
      p.watts != null
        ? `${Math.round(p.watts)} W now`
        : 'no energy meter on this plug (power use in reports needs a P110/P115)',
    );
  }
  if (status.last)
    parts.push(
      `Last: ${escapeHtml(status.last.message)} (${new Date(status.last.at).toLocaleString()})`,
    );
  el.innerHTML = parts.map((x) => `<div>${x}</div>`).join('');
}

export async function renderPowerSettings(container: HTMLElement): Promise<void> {
  try {
    const res = await fetchTimeout('/api/power');
    if (!res.ok) throw new Error(String(res.status));
    onPowerStatus(await res.json());
  } catch {
    container.innerHTML = '<div class="settings-hint">Could not load the power settings.</div>';
    return;
  }
  if (!status?.configured) {
    container.innerHTML = `<div class="settings-telegram-row"><span class="ai-config-off">Not set up</span>
      <span class="settings-hint">Set <code>TAPO_IP</code>, <code>TAPO_EMAIL</code> and <code>TAPO_PASSWORD</code> (your TP-Link account) in <code>.env</code> and restart the service.</span></div>`;
    return;
  }
  const s = status.settings;
  container.innerHTML = `
    <div id="power-settings-status" class="settings-hint power-status"></div>
    <label class="toggle-inline"><input type="checkbox" id="pw-auto" ${s.autoOffAfterPrint ? 'checked' : ''}>
      <span>Switch the printer off after a print completes, <input type="number" id="pw-delay" class="settings-input power-num" min="1" max="120" value="${s.delayMin}"> min later</span></label>
    <label class="toggle-inline"><input type="checkbox" id="pw-sched" ${s.followSchedule ? 'checked' : ''}>
      <span>Follow the pause schedule: off <input type="number" id="pw-margin" class="settings-input power-num" min="1" max="60" value="${s.marginMin}"> min after a window starts, back on that long before it ends</span></label>
    <p class="settings-hint">A print the schedule paused keeps its power. A scheduled start always switches the printer on ${s.marginMin} min early. Automation never switches off while printing, paused or updating firmware, waits until the printer is connected, and waits for the nozzle to cool below
      <input type="number" id="pw-nozzle" class="settings-input power-num" min="35" max="120" value="${s.maxNozzleC}"> °C.</p>
    <label class="discord-option">Electricity price per kWh (for print reports)
      <input type="number" id="pw-price" class="settings-input power-num" min="0" max="100" step="0.01" value="${s.pricePerKwh ?? ''}" placeholder="e.g. 0.30"></label>`;
  renderStatusLine();

  const save = async (partial: Partial<PowerSettings>, revert?: () => void) => {
    const { ok, data } = await post('/api/power/settings', partial);
    if (ok) {
      onPowerStatus(data);
      toast('Power settings saved', 'success');
    } else {
      toast(String(data.error ?? 'Could not save'), 'error');
      revert?.();
    }
  };
  const check = (id: string, key: 'autoOffAfterPrint' | 'followSchedule') => {
    const cb = container.querySelector(`#${id}`) as HTMLInputElement;
    cb.addEventListener('change', () => {
      void save({ [key]: cb.checked }, () => {
        cb.checked = !cb.checked;
      });
    });
  };
  check('pw-auto', 'autoOffAfterPrint');
  check('pw-sched', 'followSchedule');
  const num = (id: string, key: 'delayMin' | 'marginMin' | 'maxNozzleC') => {
    const input = container.querySelector(`#${id}`) as HTMLInputElement;
    input.addEventListener('change', () => void save({ [key]: Number(input.value) }));
  };
  num('pw-delay', 'delayMin');
  num('pw-margin', 'marginMin');
  num('pw-nozzle', 'maxNozzleC');
  const price = container.querySelector('#pw-price') as HTMLInputElement;
  price.addEventListener(
    'change',
    () => void save({ pricePerKwh: price.value.trim() === '' ? null : Number(price.value) }),
  );
}
