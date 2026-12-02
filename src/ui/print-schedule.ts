/**
 * Pause schedule UI — the banner on the print card (with Skip) and the weekly editor in
 * Settings. The logic and the printer commands live in src/server/print-schedule.ts.
 */

import { escapeHtml, fetchTimeout } from './helpers';
import { toast } from './toast';

interface DayWindow {
  enabled: boolean;
  start: string;
  end: string;
}

interface ScheduleConfig {
  enabled: boolean;
  lightOff: boolean;
  silentWhenFinishing: boolean;
  days: DayWindow[];
  finishGraceMin: number;
  timeZone: string;
}

interface Occ {
  key: string;
  start: number;
  end: number;
  skipped: boolean;
}

interface ScheduleStatus {
  enabled: boolean;
  finishGraceMin?: number;
  inWindow: boolean;
  current: Occ | null;
  next: Occ | null;
  skipTarget: string | null;
  skipped: string | null;
  pausedBySchedule: { occ: string; until: number | null } | null;
}

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

let status: ScheduleStatus | null = null;
let printing = false;
/** Expected finish of the running print (epoch ms), from its remaining time. */
let finishAt: number | null = null;

/**
 * Will the print be done before this pause can affect it? The server leaves a print that
 * finishes within `finishGraceMin` of the window start running, so the banner must not
 * announce a pause that will not happen.
 */
function finishesFirst(occ: Occ): boolean {
  if (finishAt === null) return false;
  const grace = (status?.finishGraceMin ?? 0) * 60_000;
  return finishAt <= occ.start + grace;
}

const time = (t: number) =>
  new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function until(t: number): string {
  const min = Math.round((t - Date.now()) / 60_000);
  if (min < 60) return `in ${Math.max(1, min)} min`;
  const h = Math.floor(min / 60);
  return h < 24
    ? `in ${h} h ${min % 60} min`
    : new Date(t).toLocaleDateString([], { weekday: 'long' });
}

async function post(path: string, body: unknown = {}): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchTimeout(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      toast(String(data.error ?? `Request failed (${res.status})`), 'error');
      return null;
    }
    return data;
  } catch {
    toast('Network error', 'error');
    return null;
  }
}

// ── banner on the print card ──

function renderBanner(): void {
  const el = document.getElementById('schedule-banner');
  if (!el) return;
  const s = status;
  let html = '';
  if (s?.pausedBySchedule) {
    const u = s.pausedBySchedule.until;
    html = `<span>🌙 Paused by schedule${u ? ` until <strong>${time(u)}</strong>` : ''}</span>
      <button class="btn btn-sm btn-primary" data-sched="skip">Resume now</button>`;
  } else if (s?.enabled && printing) {
    const occ = s.current && !s.current.skipped ? s.current : s.next;
    if (s.current?.skipped || (s.next?.skipped && !s.current)) {
      const o = s.current?.skipped ? s.current : s.next!;
      html = `<span>⏭️ Pause ${time(o.start)}–${time(o.end)} skipped</span>
        <button class="btn btn-sm btn-ghost" data-sched="unskip">Undo</button>`;
    } else if (
      occ &&
      occ.start > Date.now() &&
      occ.start - Date.now() < 24 * 3_600_000 &&
      !finishesFirst(occ)
    ) {
      html = `<span>🌙 Pauses at <strong>${time(occ.start)}</strong> (${until(occ.start)}) until ${time(occ.end)}</span>
        <button class="btn btn-sm btn-ghost" data-sched="skip">Skip once</button>`;
    } else if (s.inWindow && s.current && !s.current.skipped) {
      html = `<span>🌙 In the pause window until ${time(s.current.end)} — print left running</span>`;
    }
  }
  el.innerHTML = html;
  el.classList.toggle('hidden', !html);
}

export function setSchedulePrinting(isPrinting: boolean, remainingSec?: number | null): void {
  // Rounded to the minute so a ticking countdown doesn't redraw the banner every update.
  const at =
    isPrinting && remainingSec != null && remainingSec > 0
      ? Math.round((Date.now() + remainingSec * 1000) / 60_000) * 60_000
      : null;
  if (isPrinting === printing && at === finishAt) return;
  printing = isPrinting;
  finishAt = at;
  renderBanner();
}

export function onScheduleStatus(data: unknown): void {
  status = data as ScheduleStatus;
  renderBanner();
}

export function onScheduleEvent(e: Record<string, unknown>): void {
  const kind = String(e.kind);
  toast(String(e.message ?? ''), kind === 'failed' ? 'warning' : 'info');
}

export async function initSchedule(): Promise<void> {
  const banner = document.getElementById('schedule-banner');
  banner?.addEventListener('click', async (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-sched]');
    if (!b) return;
    const data = await post(`/api/schedule/${b.dataset.sched}`);
    if (data?.status) onScheduleStatus(data.status);
  });
  try {
    const res = await fetchTimeout('/api/schedule');
    if (res.ok) onScheduleStatus(((await res.json()) as { status: ScheduleStatus }).status);
  } catch {
    /* offline — the WS update will fill it in */
  }
  // Keep the "in 2 h 5 min" text fresh.
  setInterval(renderBanner, 60_000);
}

// ── Settings: the weekly editor ──

export async function renderScheduleSettings(container: HTMLElement): Promise<void> {
  let cfg: ScheduleConfig;
  try {
    const res = await fetchTimeout('/api/schedule');
    if (!res.ok) throw new Error(String(res.status));
    const data = (await res.json()) as { config: ScheduleConfig; status: ScheduleStatus };
    cfg = data.config;
    onScheduleStatus(data.status);
  } catch {
    container.innerHTML = '<div class="settings-hint">Could not load the schedule.</div>';
    return;
  }
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const row = (d: DayWindow, i: number) => `
    <div class="sched-row${d.enabled ? '' : ' off'}" data-day="${i}">
      <label class="toggle-inline sched-day"><input type="checkbox" class="sched-on" ${d.enabled ? 'checked' : ''}> ${DAYS[i]}</label>
      <input type="time" class="sched-start" value="${d.start}" aria-label="${DAYS[i]} pause from">
      <span class="muted">→</span>
      <input type="time" class="sched-end" value="${d.end}" aria-label="${DAYS[i]} resume at">
      <span class="sched-note muted"></span>
    </div>`;
  container.innerHTML = `
    <label class="toggle-inline sched-master"><input type="checkbox" id="sched-enabled" ${cfg.enabled ? 'checked' : ''}>
      <strong>Pause prints on a schedule</strong></label>
    <p class="settings-hint">A running print is paused at the start of a day's window and <strong>resumed automatically</strong> at its end (motors and heaters start again). A window that ends earlier than it starts runs past midnight. Use “Skip once” on the print card to skip a night.</p>
    <div class="sched-days">${cfg.days.map(row).join('')}</div>
    <label class="toggle-inline sched-light"><input type="checkbox" id="sched-light" ${cfg.lightOff ? 'checked' : ''}>
      Turn the printer light off during these hours (back on afterwards if it was on) — the camera will be dark then</label>
    <div class="sched-tools">
      <button class="btn btn-sm btn-ghost" id="sched-copy">Copy Monday to all days</button>
      <label class="sched-grace">Don't pause if the print ends within
        <input type="number" id="sched-grace" min="0" max="600" step="5" value="${cfg.finishGraceMin}"> min</label>
    </div>
    <label class="toggle-inline sched-light"><input type="checkbox" id="sched-silent" ${cfg.silentWhenFinishing ? 'checked' : ''}>
      …and switch that print to Silent mode until it is done (its speed mode is put back afterwards). Silent prints slower, so it takes a bit longer to finish.</label>
    <div class="settings-hint">Times are in ${escapeHtml(browserTz)}${cfg.timeZone !== browserTz ? ` (saved as ${escapeHtml(cfg.timeZone)} — saving switches to yours)` : ''}.</div>
    <div class="settings-actions"><button class="btn btn-primary" id="sched-save">Save schedule</button></div>`;

  const note = (r: HTMLElement) => {
    const on = (r.querySelector('.sched-on') as HTMLInputElement).checked;
    const s = (r.querySelector('.sched-start') as HTMLInputElement).value;
    const e = (r.querySelector('.sched-end') as HTMLInputElement).value;
    r.classList.toggle('off', !on);
    const n = r.querySelector('.sched-note') as HTMLElement;
    n.textContent = on && s && e ? (e <= s ? 'until next morning' : '') : '';
  };
  container.querySelectorAll<HTMLElement>('.sched-row').forEach((r) => {
    note(r);
    r.addEventListener('input', () => note(r));
  });
  container.querySelector('#sched-copy')?.addEventListener('click', () => {
    const rows = [...container.querySelectorAll<HTMLElement>('.sched-row')];
    const src = rows[0];
    for (const r of rows.slice(1)) {
      for (const cls of ['.sched-on', '.sched-start', '.sched-end']) {
        const from = src.querySelector(cls) as HTMLInputElement;
        const to = r.querySelector(cls) as HTMLInputElement;
        if (cls === '.sched-on') to.checked = from.checked;
        else to.value = from.value;
      }
      note(r);
    }
  });
  container.querySelector('#sched-save')?.addEventListener('click', async () => {
    const days = [...container.querySelectorAll<HTMLElement>('.sched-row')].map((r) => ({
      enabled: (r.querySelector('.sched-on') as HTMLInputElement).checked,
      start: (r.querySelector('.sched-start') as HTMLInputElement).value,
      end: (r.querySelector('.sched-end') as HTMLInputElement).value,
    }));
    const data = await post('/api/schedule', {
      enabled: (container.querySelector('#sched-enabled') as HTMLInputElement).checked,
      days,
      finishGraceMin: Number(
        (container.querySelector('#sched-grace') as HTMLInputElement).value || 0,
      ),
      lightOff: (container.querySelector('#sched-light') as HTMLInputElement).checked,
      silentWhenFinishing: (container.querySelector('#sched-silent') as HTMLInputElement).checked,
      timeZone: browserTz,
    });
    if (data) {
      toast('Schedule saved', 'success');
      if (data.status) onScheduleStatus(data.status);
    }
  });
}

// ── Scheduled start banner (src/server/scheduled-start.ts) ──

interface StartStatus {
  pending: { filename: string; at: number } | null;
}

let startStatus: StartStatus | null = null;

function renderStartBanner(): void {
  const el = document.getElementById('start-banner');
  if (!el) return;
  const p = startStatus?.pending;
  if (!p) {
    el.innerHTML = '';
    el.classList.add('hidden');
    return;
  }
  const name = p.filename.split('/').pop() || p.filename;
  const day =
    new Date(p.at).toDateString() === new Date().toDateString()
      ? ''
      : `${new Date(p.at).toLocaleDateString([], { weekday: 'short' })} `;
  el.innerHTML = `<span>⏰ <strong>${escapeHtml(name)}</strong> starts ${day}at <strong>${time(p.at)}</strong> (${until(p.at)})</span>
    <button class="btn btn-sm btn-ghost" data-start="cancel">Cancel</button>`;
  el.classList.remove('hidden');
}

export function onScheduledStart(data: unknown): void {
  startStatus = data as StartStatus;
  renderStartBanner();
}

export async function initScheduledStart(): Promise<void> {
  document.getElementById('start-banner')?.addEventListener('click', async (e) => {
    if (!(e.target as HTMLElement).closest('[data-start="cancel"]')) return;
    const data = await post('/api/scheduled-start/cancel');
    if (data) onScheduledStart(data);
  });
  try {
    const res = await fetchTimeout('/api/scheduled-start');
    if (res.ok) onScheduledStart(await res.json());
  } catch {
    /* the WS update fills it in */
  }
  setInterval(renderStartBanner, 60_000);
}
