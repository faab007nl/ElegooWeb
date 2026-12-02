/** Settings panel — persistent card layout, schedules, notifications */

import { $, fetchTimeout, escapeHtml } from './helpers';
import { type CardLayout, CARD_NAMES, defaultCardLayout, normaliseCardLayout } from './card-layout';
import { toast } from './toast';
import { renderSpoolCalc } from './spool-calc';
import { renderHelp } from './help';
import { getThemeChoice, setThemeChoice, isThemeChoice } from './theme';
import { refreshTimestamps } from './relative-time';
import { loadUISettings, saveUISettings } from './ui-settings';
import { renderScheduleSettings } from './print-schedule';
import { renderPowerSettings } from './power';
import { renderApiKeysSettings } from './api-keys';
import { confirmDialog } from './confirm-dialog';

const STORAGE_KEY = 'elegoo-web-card-layout';

// ---- Card layout settings (localStorage) ----
//
// What the layout *is* lives in `card-layout.ts`, free of DOM and storage so it can be
// unit-tested (ELEG-44). This half owns persistence and the DOM.

function loadCardLayout(): CardLayout {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return normaliseCardLayout(JSON.parse(raw));
  } catch {
    /* unreadable or malformed — fall through to the defaults */
  }
  return defaultCardLayout();
}

function saveCardLayout(layout: CardLayout): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
}

let currentLayout = loadCardLayout();

/** Toggle a card's collapsed state */
export function toggleCardCollapse(cardId: string): void {
  const idx = currentLayout.collapsed.indexOf(cardId);
  if (idx >= 0) {
    currentLayout.collapsed.splice(idx, 1);
  } else {
    currentLayout.collapsed.push(cardId);
  }
  const card = document.getElementById(cardId);
  if (card) setCollapsed(card, currentLayout.collapsed.includes(cardId));
  saveCardLayout(currentLayout);
}

/** The collapsed class, plus `aria-expanded` on the title so it is announced. */
function setCollapsed(card: HTMLElement, collapsed: boolean): void {
  card.classList.toggle('collapsed', collapsed);
  const title = card.querySelector(':scope > h3, :scope > * > h3');
  title?.setAttribute('aria-expanded', String(!collapsed));
}

/** Apply card order, panel assignment, visibility, and collapse to the DOM */
export function applyCardLayout(): void {
  const sidebar = document.getElementById('dashboard-sidebar');
  const main = document.getElementById('dashboard-main');
  if (!sidebar || !main) return;

  // Backfilling a newly added card used to happen here, on the in-memory copy only —
  // so the settings panel, which re-reads from storage, never saw it. It is part of
  // `normaliseCardLayout` now, which both paths go through (ELEG-44).

  // Move cards into sidebar in order
  for (const id of currentLayout.sidebar) {
    const card = document.getElementById(id);
    if (card) {
      sidebar.appendChild(card);
      card.style.display = currentLayout.hidden.includes(id) ? 'none' : '';
      setCollapsed(card, currentLayout.collapsed.includes(id));
    }
  }

  // Move cards into main in order
  for (const id of currentLayout.main) {
    const card = document.getElementById(id);
    if (card) {
      main.appendChild(card);
      card.style.display = currentLayout.hidden.includes(id) ? 'none' : '';
      setCollapsed(card, currentLayout.collapsed.includes(id));
    }
  }

  // Bind collapse toggle on card headers (idempotent via data attribute)
  const allCards = [...sidebar.children, ...main.children] as HTMLElement[];
  for (const card of allCards) {
    if (!card.id || card.dataset.collapseInit) continue;
    card.dataset.collapseInit = '1';
    const header =
      (card.querySelector('.card-header, .card-head, .files-header, .log-header') as HTMLElement) ||
      (card.querySelector('h3') as HTMLElement);
    if (!header) continue;
    header.style.cursor = 'pointer';
    header.addEventListener('click', (e) => {
      // Don't collapse when clicking buttons/inputs/selects inside the header
      const t = e.target as HTMLElement;
      if (t.closest('button, input, select, label, a, .toggle')) return;
      toggleCardCollapse(card.id);
    });
    // Keyboard: the title is the toggle (the header may also hold real buttons, so it
    // cannot itself be role=button).
    const title = header.matches('h3') ? header : header.querySelector('h3');
    if (title) {
      title.tabIndex = 0;
      title.setAttribute('aria-expanded', String(!card.classList.contains('collapsed')));
      title.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        toggleCardCollapse(card.id);
      });
    }
  }
}

// ---- Settings Tab ----

let settingsRendered = false;

/** Switch to the Settings tab */
export function openSettings(): void {
  switchToTab('settings');
  renderSettingsContent();
}

/** Switch between main tabs (dashboard / settings / tools / help / debug) */
export function switchToTab(tab: 'dashboard' | 'settings' | 'tools' | 'help' | 'debug'): void {
  const connectDialog = document.getElementById('connect-dialog');
  const dashboard = document.getElementById('dashboard');
  const settingsPage = document.getElementById('settings-tab-content');
  const toolsPage = document.getElementById('tools-tab-content');
  const helpPage = document.getElementById('help-tab-content');
  const debugPage = document.getElementById('debug-tab-content');
  const tabs = document.querySelectorAll('.main-tab');

  if (!dashboard || !settingsPage) return;

  tabs.forEach((t) => {
    const el = t as HTMLElement;
    el.classList.toggle('active', el.dataset.tab === tab);
  });

  // Hide all pages first
  settingsPage.classList.add('hidden');
  toolsPage?.classList.add('hidden');
  helpPage?.classList.add('hidden');
  debugPage?.classList.add('hidden');
  dashboard.classList.add('hidden');
  connectDialog?.classList.add('hidden');

  if (tab === 'dashboard') {
    // Show dashboard (or connect dialog if not yet connected)
    if (dashboard.dataset.connected !== 'true' && connectDialog) {
      connectDialog.classList.remove('hidden');
    } else {
      dashboard.classList.remove('hidden');
    }
  } else if (tab === 'settings') {
    settingsPage.classList.remove('hidden');
    renderSettingsContent();
  } else if (tab === 'tools') {
    toolsPage?.classList.remove('hidden');
    renderSpoolCalc();
  } else if (tab === 'help') {
    helpPage?.classList.remove('hidden');
    renderHelp();
  } else if (tab === 'debug') {
    debugPage?.classList.remove('hidden');
  }
}

// ---- Side menu ----
//
// Each section carries `data-group`; the menu shows one group at a time. The AI labels
// section is hidden and has no menu entry.

const SETTINGS_GROUPS = [
  { id: 'general', label: 'General', icon: '🎨' },
  { id: 'layout', label: 'Dashboard layout', icon: '▦' },
  { id: 'printer', label: 'Printer', icon: '🖨' },
  { id: 'notifications', label: 'Notifications', icon: '🔔' },
  { id: 'connections', label: 'API keys & slicers', icon: '🔑' },
] as const;

function bindSettingsNav(content: HTMLElement): void {
  const show = (id: string) => {
    if (!SETTINGS_GROUPS.some((g) => g.id === id)) id = SETTINGS_GROUPS[0].id;
    content.querySelectorAll<HTMLElement>('.settings-nav-item').forEach((b) => {
      const on = b.dataset.settingsGroup === id;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    content.querySelectorAll<HTMLElement>('.settings-section[data-group]').forEach((sec) => {
      if (sec.dataset.group === 'ai') return; // stays hidden
      sec.hidden = sec.dataset.group !== id;
    });
    saveUISettings({ settingsGroup: id });
  };
  content.querySelector('.settings-nav')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-settings-group]');
    if (b?.dataset.settingsGroup) show(b.dataset.settingsGroup);
  });
  show(loadUISettings().settingsGroup);
}

/** Render settings content into the settings page (called on tab switch) */
export function renderSettingsContent(): void {
  const content = document.getElementById('settings-content');
  if (!content) return;
  if (settingsRendered) return;
  settingsRendered = true;

  buildSettingsHTML(content);
}

function buildSettingsHTML(content: HTMLElement): void {
  currentLayout = loadCardLayout();

  // Build card list grouped by panel
  function buildCardRows(cards: string[], panel: 'sidebar' | 'main'): string {
    return cards
      .map((id) => {
        const name = CARD_NAMES[id] || id;
        const isHidden = currentLayout.hidden.includes(id);
        return `
        <div class="settings-card-row" data-card-id="${id}" data-panel="${panel}">
          <span class="settings-drag-handle" title="Drag to reorder">⠿</span>
          <label class="settings-card-label">
            <input type="checkbox" class="settings-card-visible" data-card-id="${id}" ${isHidden ? '' : 'checked'}>
            <span>${name}</span>
          </label>
          <select class="settings-card-panel log-select" data-card-id="${id}">
            <option value="sidebar" ${panel === 'sidebar' ? 'selected' : ''}>Sidebar</option>
            <option value="main" ${panel === 'main' ? 'selected' : ''}>Main</option>
          </select>
          <span class="settings-card-move">
            <button class="btn btn-sm btn-ghost settings-move-up" data-card-id="${id}" data-panel="${panel}" title="Move up">▲</button>
            <button class="btn btn-sm btn-ghost settings-move-down" data-card-id="${id}" data-panel="${panel}" title="Move down">▼</button>
          </span>
        </div>
      `;
      })
      .join('');
  }

  const nav = SETTINGS_GROUPS.map(
    (g) =>
      `<button type="button" class="settings-nav-item" data-settings-group="${g.id}" role="tab" aria-controls="settings-panels">
        <span class="settings-nav-icon" aria-hidden="true">${g.icon}</span><span>${g.label}</span></button>`,
  ).join('');

  content.innerHTML = `
   <div class="settings-layout">
    <nav class="settings-nav" role="tablist" aria-label="Settings sections">${nav}</nav>
    <div class="settings-panels" id="settings-panels">
    <section class="settings-section" data-group="general">
      <h3>Appearance</h3>
      <p class="settings-hint">Auto follows your operating system's light/dark setting.</p>
      <div class="settings-row">
        <label for="settings-theme">Theme</label>
        <select id="settings-theme" class="log-select">
          <option value="auto">Auto</option>
          <option value="dark">Dark</option>
          <option value="light">Light</option>
        </select>
      </div>
      <p class="settings-hint">Relative log timestamps read as &ldquo;2m ago&rdquo; instead of a clock. The exact time stays on hover. Absolute is the default, because it is what you need when comparing against <code>journalctl</code>, the printer&rsquo;s display or someone else&rsquo;s screenshot.</p>
      <div class="settings-row">
        <label for="settings-relative-time">Relative log timestamps</label>
        <input type="checkbox" id="settings-relative-time">
      </div>
    </section>

    <section class="settings-section" data-group="layout">
      <h3>Panel Layout</h3>
      <p class="settings-hint">Assign cards to the sidebar (always-visible) or main area. Reorder within each panel.</p>
      <h4 class="settings-panel-heading">Sidebar</h4>
      <div id="settings-card-list-sidebar" class="settings-card-list">
        ${buildCardRows(currentLayout.sidebar, 'sidebar')}
      </div>
      <h4 class="settings-panel-heading">Main Area</h4>
      <div id="settings-card-list-main" class="settings-card-list">
        ${buildCardRows(currentLayout.main, 'main')}
      </div>
      <div class="settings-actions">
        <button id="settings-reset-layout" class="btn btn-sm btn-ghost">Reset to default</button>
      </div>
    </section>

    <section class="settings-section" data-group="printer">
      <h3>Pause schedule</h3>
      <div id="settings-schedule"><div class="settings-hint">Loading...</div></div>
    </section>

    <section class="settings-section" data-group="printer">
      <h3>Printer power</h3>
      <p class="settings-hint">The TP-Link Tapo smart plug the printer is plugged into. The power button in the header switches it; these options switch it automatically.</p>
      <div id="settings-power"><div class="settings-hint">Loading...</div></div>
    </section>

    <section class="settings-section" data-group="notifications">
      <h3>Discord notifications</h3>
      <p class="settings-hint">Choose what gets posted to your Discord channel. The webhook itself is set with <code>DISCORD_WEBHOOK_URL</code> in <code>.env</code>. Changes apply immediately.</p>
      <div id="settings-discord"><div class="settings-hint">Loading...</div></div>
    </section>

    <section class="settings-section" data-group="connections">
      <h3>API keys &amp; slicers</h3>
      <p class="settings-hint">Keys let OrcaSlicer (or a script, or an MCP client) talk to this service without the dashboard login. A <strong>slicer-only</strong> key reaches just the Moonraker / OctoPrint surface (upload and print); <strong>full access</strong> reaches everything. <code>AUTH_API_KEY</code> from <code>.env</code> keeps working as a full-access key.</p>
      <div id="settings-api-keys"><div class="settings-hint">Loading...</div></div>
    </section>

    <section class="settings-section" data-group="ai" hidden>
      <h3>AI Local Labels</h3>
      <p class="settings-hint">Customize the CLIP/SigLIP classification labels, their severity types, and detection thresholds.</p>
      <div id="settings-ai-labels">
        <div class="settings-hint">Loading...</div>
      </div>
    </section>
    </div>
   </div>
  `;
  bindSettingsNav(content);

  // Bind card visibility toggles
  content.querySelectorAll('.settings-card-visible').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const input = e.target as HTMLInputElement;
      const cardId = input.dataset.cardId!;
      if (input.checked) {
        currentLayout.hidden = currentLayout.hidden.filter((h) => h !== cardId);
      } else {
        if (!currentLayout.hidden.includes(cardId)) {
          currentLayout.hidden.push(cardId);
        }
      }
      saveCardLayout(currentLayout);
      applyCardLayout();
    });
  });

  // Bind panel (sidebar/main) selector
  content.querySelectorAll('.settings-card-panel').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const select = e.target as HTMLSelectElement;
      const cardId = select.dataset.cardId!;
      const newPanel = select.value as 'sidebar' | 'main';
      // Remove from current panel
      currentLayout.sidebar = currentLayout.sidebar.filter((id) => id !== cardId);
      currentLayout.main = currentLayout.main.filter((id) => id !== cardId);
      // Add to new panel
      if (newPanel === 'sidebar') {
        currentLayout.sidebar.push(cardId);
      } else {
        currentLayout.main.push(cardId);
      }
      saveCardLayout(currentLayout);
      applyCardLayout();
      settingsRendered = false;
      renderSettingsContent();
    });
  });

  // Bind move up/down buttons (works within the card's current panel)
  content.querySelectorAll('.settings-move-up').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cardId = (btn as HTMLElement).dataset.cardId!;
      const panel = (btn as HTMLElement).dataset.panel as 'sidebar' | 'main';
      const list = panel === 'sidebar' ? currentLayout.sidebar : currentLayout.main;
      const idx = list.indexOf(cardId);
      if (idx > 0) {
        [list[idx - 1], list[idx]] = [list[idx], list[idx - 1]];
        saveCardLayout(currentLayout);
        applyCardLayout();
        settingsRendered = false;
        renderSettingsContent();
      }
    });
  });

  content.querySelectorAll('.settings-move-down').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cardId = (btn as HTMLElement).dataset.cardId!;
      const panel = (btn as HTMLElement).dataset.panel as 'sidebar' | 'main';
      const list = panel === 'sidebar' ? currentLayout.sidebar : currentLayout.main;
      const idx = list.indexOf(cardId);
      if (idx < list.length - 1) {
        [list[idx], list[idx + 1]] = [list[idx + 1], list[idx]];
        saveCardLayout(currentLayout);
        applyCardLayout();
        settingsRendered = false;
        renderSettingsContent();
      }
    });
  });

  // Reset button
  const themeSelect = content.querySelector('#settings-theme') as HTMLSelectElement | null;
  if (themeSelect) {
    themeSelect.value = getThemeChoice();
    themeSelect.addEventListener('change', () => {
      if (isThemeChoice(themeSelect.value)) setThemeChoice(themeSelect.value);
    });
  }

  // ---- Relative log timestamps (ELEG-45) ----
  const relTime = content.querySelector('#settings-relative-time') as HTMLInputElement | null;
  if (relTime) {
    relTime.checked = loadUISettings().relativeTimestamps;
    relTime.addEventListener('change', () => {
      saveUISettings({ relativeTimestamps: relTime.checked });
      // Apply immediately rather than waiting up to a second for the next tick — and
      // note this rewrites the existing spans in place, so the log is not re-rendered
      // and the scroll position and expanded rows survive the switch.
      refreshTimestamps();
    });
  }

  content.querySelector('#settings-reset-layout')?.addEventListener('click', async () => {
    // Confirmed because it discards arranging work and cannot be undone. Scoped to the
    // layout key alone: chart resolution, log filters and camera selection live in a
    // separate store (`ui-settings.ts`) and are untouched — which is the whole reason
    // to have this rather than telling people to clear site data (ELEG-44).
    const ok = await confirmDialog({
      title: 'Reset the dashboard layout?',
      message:
        'Card order, panel assignment, and hidden and collapsed cards are all restored to the default.\nOther settings — chart resolution, log filters, camera selection — are kept.',
      confirmLabel: 'Reset layout',
      tone: 'warning',
    });
    if (!ok) return;
    currentLayout = defaultCardLayout();
    saveCardLayout(currentLayout);
    applyCardLayout();
    settingsRendered = false;
    renderSettingsContent();
    toast('Layout reset to default', 'success');
  });

  loadDiscordSettings();
  const schedEl = document.getElementById('settings-schedule');
  if (schedEl) void renderScheduleSettings(schedEl);
  const powerEl = document.getElementById('settings-power');
  if (powerEl) void renderPowerSettings(powerEl);
  const keysEl = document.getElementById('settings-api-keys');
  if (keysEl) void renderApiKeysSettings(keysEl);
  // Load AI label configs
  loadAILabels();
}

// ---- Discord notifications ----

interface DiscordSettingsDto {
  events: Record<string, boolean>;
  progressStep: number;
  snapshots: boolean;
  mentionUrgent: boolean;
}

interface DiscordConfigDto {
  enabled: boolean;
  settings: DiscordSettingsDto | null;
  notifications: { key: string; label: string }[];
  progressSteps: number[];
  status: string;
}

async function saveDiscord(partial: Partial<DiscordSettingsDto>): Promise<boolean> {
  try {
    const res = await fetchTimeout('/api/config/discord', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(partial),
    });
    if (!res.ok) {
      toast('Could not save Discord settings', 'error');
      return false;
    }
    toast('Discord settings saved', 'success');
    return true;
  } catch {
    toast('Network error', 'error');
    return false;
  }
}

async function loadDiscordSettings(): Promise<void> {
  const container = $('settings-discord');
  if (!container) return;
  let data: DiscordConfigDto;
  try {
    const res = await fetchTimeout('/api/config/discord');
    if (!res.ok) throw new Error(String(res.status));
    data = (await res.json()) as DiscordConfigDto;
  } catch {
    container.innerHTML = '<span class="settings-hint">Could not load Discord settings</span>';
    return;
  }

  if (!data.enabled || !data.settings) {
    container.innerHTML = `<div class="settings-telegram-row"><span class="ai-config-off">Disabled</span>
      <span class="settings-hint">Set <code>DISCORD_WEBHOOK_URL</code> in <code>.env</code> and restart the service.</span></div>`;
    return;
  }
  const st = data.settings;
  const toggles = data.notifications
    .map(
      (n) => `<label class="discord-toggle">
        <input type="checkbox" data-event="${escapeHtml(n.key)}" ${st.events[n.key] ? 'checked' : ''}>
        <span>${escapeHtml(n.label)}</span>
      </label>`,
    )
    .join('');
  const steps = data.progressSteps
    .map(
      (v) => `<option value="${v}" ${v === st.progressStep ? 'selected' : ''}>every ${v}%</option>`,
    )
    .join('');

  container.innerHTML = `
    <div class="settings-telegram-row">
      <span class="${data.status === 'error' ? 'ai-config-off' : 'ai-config-on'}">${escapeHtml(data.status === 'error' ? 'Last delivery failed' : 'Enabled')}</span>
      <button id="settings-discord-test" class="btn btn-sm btn-ghost">Send test</button>
    </div>
    <div class="discord-toggles">${toggles}</div>
    <div class="discord-options">
      <label class="discord-option">Progress updates
        <select id="settings-discord-step" class="settings-input">${steps}</select>
      </label>
      <label class="discord-toggle"><input type="checkbox" id="settings-discord-snapshots" ${st.snapshots ? 'checked' : ''}><span>Attach camera snapshots</span></label>
      <label class="discord-toggle"><input type="checkbox" id="settings-discord-mention" ${st.mentionUrgent ? 'checked' : ''}><span>@mention on urgent events (needs <code>DISCORD_MENTION</code>)</span></label>
    </div>`;

  container.querySelectorAll<HTMLInputElement>('input[data-event]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      const key = cb.dataset.event!;
      if (!(await saveDiscord({ events: { [key]: cb.checked } }))) cb.checked = !cb.checked;
    });
  });
  const stepSel = container.querySelector('#settings-discord-step') as HTMLSelectElement;
  stepSel.addEventListener('change', () => {
    void saveDiscord({ progressStep: Number(stepSel.value) });
  });
  for (const [id, field] of [
    ['#settings-discord-snapshots', 'snapshots'],
    ['#settings-discord-mention', 'mentionUrgent'],
  ] as const) {
    const cb = container.querySelector(id) as HTMLInputElement;
    cb.addEventListener('change', async () => {
      if (!(await saveDiscord({ [field]: cb.checked }))) cb.checked = !cb.checked;
    });
  }
  const testBtn = container.querySelector('#settings-discord-test') as HTMLButtonElement;
  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true;
    try {
      const res = await fetchTimeout('/api/config/discord/test', { method: 'POST' });
      if (res.ok) toast('Test message sent to Discord', 'success');
      else
        toast(
          `Test failed: ${((await res.json()) as { error?: string }).error ?? res.status}`,
          'error',
        );
    } catch {
      toast('Network error', 'error');
    } finally {
      testBtn.disabled = false;
    }
  });
}

// ---- AI Label Configuration ----

interface AILabelConfig {
  label: string;
  issueType: string;
  severity: 'ok' | 'warning' | 'critical';
  warnThreshold: number;
  critThreshold: number;
  group: string;
}

async function loadAILabels(): Promise<void> {
  const container = $('settings-ai-labels');
  if (!container) return;

  try {
    const res = await fetchTimeout('/api/config/ai-labels');
    if (!res.ok) {
      container.innerHTML = '<span class="settings-hint">Could not load AI label config</span>';
      return;
    }
    const data = (await res.json()) as { labels: AILabelConfig[]; enabled: boolean };

    if (!data.enabled) {
      container.innerHTML = `
        <div class="settings-hint">AI local classification is not enabled. Set <code>AI_ENABLED=true</code> and <code>AI_LOCAL_ENABLED=true</code> in <code>.env</code>.</div>
      `;
      return;
    }

    renderAILabelEditor(container, data.labels);
  } catch {
    container.innerHTML = '<span class="settings-hint">Could not reach service</span>';
  }
}

function renderAILabelEditor(container: HTMLElement, labels: AILabelConfig[]): void {
  const rows = labels
    .map((lc, idx) => {
      const sevOpts = ['ok', 'warning', 'critical']
        .map(
          (s) =>
            `<option value="${s}" ${lc.severity === s ? 'selected' : ''}>${s.toUpperCase()}</option>`,
        )
        .join('');
      const groupOpts = [
        'Print in Progress',
        'Spaghetti/Failure',
        'Empty Bed',
        'Paused/Stopped',
        'Other',
      ]
        .map((g) => `<option value="${g}" ${lc.group === g ? 'selected' : ''}>${g}</option>`)
        .join('');
      return `
      <div class="ai-label-config-row" data-idx="${idx}">
        <div class="ai-label-config-field ai-label-config-label">
          <label>Label</label>
          <textarea class="settings-input ai-lc-label" rows="2" data-idx="${idx}" title="${lc.label}">${lc.label}</textarea>
        </div>
        <div class="ai-label-config-field">
          <label>Issue Type</label>
          <input type="text" class="settings-input ai-lc-issue" value="${lc.issueType}" data-idx="${idx}" placeholder="e.g. spaghetti">
        </div>
        <div class="ai-label-config-field">
          <label>Group</label>
          <select class="settings-input ai-lc-group" data-idx="${idx}">${groupOpts}</select>
        </div>
        <div class="ai-label-config-field">
          <label>Severity</label>
          <select class="settings-input ai-lc-severity" data-idx="${idx}">${sevOpts}</select>
        </div>
        <div class="ai-label-config-field">
          <label>Warn @</label>
          <input type="number" class="settings-input ai-lc-warn" value="${lc.warnThreshold}" data-idx="${idx}" min="0" max="1" step="0.05">
        </div>
        <div class="ai-label-config-field">
          <label>Crit @</label>
          <input type="number" class="settings-input ai-lc-crit" value="${lc.critThreshold}" data-idx="${idx}" min="0" max="1" step="0.05">
        </div>
        <div class="ai-label-config-field ai-label-config-delete">
          <label>&nbsp;</label>
          <button class="btn btn-sm btn-ghost ai-lc-delete" data-idx="${idx}" title="Delete this label">✕</button>
        </div>
      </div>
    `;
    })
    .join('');

  container.innerHTML = `
    <div class="ai-label-config-list">${rows}</div>
    <div class="settings-actions">
      <button id="ai-labels-add" class="btn btn-sm btn-ghost">➕ Add Label</button>
      <button id="ai-labels-save" class="btn btn-sm btn-primary">Save Labels</button>
      <button id="ai-labels-reset" class="btn btn-sm btn-ghost">Reset to Defaults</button>
    </div>
  `;

  // Delete label buttons
  container.querySelectorAll('.ai-lc-delete').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = parseInt((btn as HTMLElement).dataset.idx!, 10);
      const current = collectLabelConfigs(container);
      if (!current) return;
      current.splice(idx, 1);
      renderAILabelEditor(container, current);
    });
  });

  // Add label button
  container.querySelector('#ai-labels-add')?.addEventListener('click', () => {
    const current = collectLabelConfigs(container);
    if (!current) return;
    current.push({
      label: '',
      issueType: 'ok',
      severity: 'ok',
      warnThreshold: 0.5,
      critThreshold: 0.8,
      group: 'Other',
    });
    renderAILabelEditor(container, current);
  });

  container.querySelector('#ai-labels-save')?.addEventListener('click', async () => {
    const updated = collectLabelConfigs(container);
    if (!updated) return;
    if (updated.length === 0) {
      toast('Add at least one label', 'error');
      return;
    }
    const emptyIdx = updated.findIndex((l) => !l.label);
    if (emptyIdx >= 0) {
      toast(`Label ${emptyIdx + 1} cannot be empty`, 'error');
      return;
    }
    try {
      const res = await fetchTimeout('/api/config/ai-labels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ labels: updated }),
      });
      if (res.ok) {
        toast('AI label config saved', 'success');
      } else {
        const err = await res.json().catch(() => ({ error: 'Unknown' }));
        toast(`Save failed: ${(err as { error: string }).error}`, 'error');
      }
    } catch {
      toast('Network error', 'error');
    }
  });

  container.querySelector('#ai-labels-reset')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Reset AI labels?',
      message: 'All AI label configurations go back to their defaults.',
      confirmLabel: 'Reset',
      tone: 'warning',
    });
    if (!ok) return;
    try {
      const res = await fetchTimeout('/api/config/ai-labels', { method: 'DELETE' });
      if (res.ok) {
        const data = (await res.json()) as { labels: AILabelConfig[] };
        renderAILabelEditor(container, data.labels);
        toast('AI labels reset to defaults', 'success');
      } else {
        toast('Reset failed', 'error');
      }
    } catch {
      toast('Network error', 'error');
    }
  });
}

function collectLabelConfigs(container: HTMLElement): AILabelConfig[] | null {
  const rows = container.querySelectorAll('.ai-label-config-row');
  const configs: AILabelConfig[] = [];
  for (const row of rows) {
    const idx = (row as HTMLElement).dataset.idx!;
    const label = (
      row.querySelector(`.ai-lc-label[data-idx="${idx}"]`) as HTMLTextAreaElement
    )?.value.trim();
    const issueType = (
      row.querySelector(`.ai-lc-issue[data-idx="${idx}"]`) as HTMLInputElement
    )?.value.trim();
    const group =
      (row.querySelector(`.ai-lc-group[data-idx="${idx}"]`) as HTMLSelectElement)?.value || 'Other';
    const severity = (row.querySelector(`.ai-lc-severity[data-idx="${idx}"]`) as HTMLSelectElement)
      ?.value as 'ok' | 'warning' | 'critical';
    const warnThreshold = parseFloat(
      (row.querySelector(`.ai-lc-warn[data-idx="${idx}"]`) as HTMLInputElement)?.value,
    );
    const critThreshold = parseFloat(
      (row.querySelector(`.ai-lc-crit[data-idx="${idx}"]`) as HTMLInputElement)?.value,
    );

    // Allow empty labels only for newly added rows (they'll be filled in)
    configs.push({
      label: label || '',
      issueType: issueType || 'ok',
      severity: severity || 'ok',
      warnThreshold: isNaN(warnThreshold) ? 0.5 : warnThreshold,
      critThreshold: isNaN(critThreshold) ? 0.8 : critThreshold,
      group: group || 'Other',
    });
  }
  return configs;
}
