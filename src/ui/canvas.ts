import type { PrinterState } from '../printer-state';
import type { CommandSender } from '../ws-client';
import { $, escapeHtml, escapeAttr } from './helpers';
import { spoolForTray, remaining, isPendingPick, openSlotPicker, colorNameFor } from './spools';

let canvasClient: CommandSender | null = null;
let canvasDelegationBound = false;

export function setCanvasClient(client: CommandSender): void {
  canvasClient = client;
}

export function renderCanvas(state: PrinterState): void {
  const container = $('canvas-status');
  const canvas = state.canvas;

  if (!canvas || !canvas.canvas_list?.length) {
    // Show mono filament info if available (printers without Canvas/AMS)
    if (state.monoFilament) {
      renderMonoFilament(container, state.monoFilament);
    } else {
      container.innerHTML = '<div class="canvas-empty">No Canvas/AMS detected</div>';
    }
    return;
  }

  let html = '';
  for (const unit of canvas.canvas_list) {
    const connected = !!unit.connected;
    html += `<div class="canvas-unit ${connected ? '' : 'canvas-disconnected'}">`;
    html += `<div class="canvas-unit-header">Canvas ${unit.canvas_id + 1} ${connected ? '🟢 Connected' : '🔴 Disconnected'}</div>`;

    // Feed path, top to bottom: extruder ← hub ← one line per slot ← the spools.
    const trays = [...unit.tray_list].sort((a, b) => a.tray_id - b.tray_id);
    const activeTray = trays.find(
      (t) =>
        t.status === 2 ||
        (unit.canvas_id === canvas.active_canvas_id && t.tray_id === canvas.active_tray_id),
    );
    const activeColor = activeTray
      ? `#${(activeTray.filament_color || '434343').replace(/^#/, '')}`
      : '';
    html += `<div class="canvas-device">`;

    html += `<div class="canvas-extruder${activeTray ? ' feeding' : ''}" title="Extruder">`;
    html += `<svg class="extruder-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h10v6l-2 3H9L7 9z"/><path d="M10 12h4l-1 5h-2z"/><path d="M12 17v3"/></svg>`;
    html += `<div class="extruder-text"><span class="extruder-title">Extruder</span>`;
    html += activeTray
      ? `<span class="extruder-active"><span class="spool-swatch" style="background:${escapeAttr(activeColor)}"></span>Slot ${activeTray.tray_id + 1} · ${escapeHtml(activeTray.filament_name || activeTray.filament_type || '?')}</span>`
      : `<span class="extruder-active muted">No filament feeding</span>`;
    html += `</div></div>`;

    html += `<div class="canvas-hub"><span>Canvas hub</span></div>`;

    // One line from the hub to the centre of each slot column (n columns → centres at
    // (i + 0.5) / n of the width). non-scaling-stroke keeps them crisp at any width.
    const n = Math.max(trays.length, 1);
    html += `<svg class="canvas-feed-lines" viewBox="0 0 400 56" preserveAspectRatio="none" aria-hidden="true">`;
    trays.forEach((tray, i) => {
      const x = ((i + 0.5) / n) * 400;
      const isEmpty = tray.status === 0;
      const isActive = tray === activeTray;
      const color = isEmpty
        ? 'var(--border)'
        : `#${(tray.filament_color || '434343').replace(/^#/, '')}`;
      html += `<path d="M200 0 C 200 30, ${x} 26, ${x} 56" fill="none" stroke="${escapeAttr(color)}" stroke-width="${isActive ? 5 : 3}" stroke-linecap="round" vector-effect="non-scaling-stroke"${isEmpty ? ' stroke-dasharray="4 5"' : ''} class="${isActive ? 'feed-active' : ''}"/>`;
    });
    html += `</svg>`;

    html += `<div class="canvas-spools" style="grid-template-columns: repeat(${n}, 1fr)">`;
    for (const tray of trays) {
      const isActive = tray === activeTray;
      const isEmpty = tray.status === 0;
      const color = `#${(tray.filament_color || '434343').replace(/^#/, '')}`;
      const statusClass = isActive ? 'spool-active' : isEmpty ? 'spool-empty' : 'spool-loaded';
      const typeLabel = tray.filament_name || tray.filament_type || (isEmpty ? 'Empty' : '?');
      const trayKey = `canvas_${unit.canvas_id}_tray_${tray.tray_id}`;
      const assigned = spoolForTray(trayKey);
      const pending = !assigned && !isEmpty && isPendingPick(trayKey);
      const hint = assigned
        ? `${assigned.name} — tap to change spool`
        : 'Tap to choose which spool is in this slot';

      html += `<div class="canvas-spool-slot ${statusClass}${pending ? ' attention' : ''}" role="button" tabindex="0" title="${escapeAttr(hint)}" aria-label="Slot ${tray.tray_id + 1}: ${escapeAttr(typeLabel)}. ${escapeAttr(hint)}" data-tray-key="${trayKey}">`;
      html += `<div class="spool-number">${tray.tray_id + 1}</div>`;
      html += `<div class="spool-ring" style="border-color: ${isEmpty ? 'var(--border)' : escapeAttr(color)}">`;
      html += `<div class="spool-fill" style="background: ${isEmpty ? 'transparent' : escapeAttr(color)}"></div>`;
      html += `<div class="spool-center"></div>`;
      if (isActive) html += `<div class="spool-active-indicator"></div>`;
      html += `</div>`;
      html += `<div class="spool-label">${escapeHtml(typeLabel)}</div>`;
      const colorName = isEmpty ? '' : colorNameFor(color, assigned);
      if (colorName) html += `<div class="spool-color-name">${escapeHtml(colorName)}</div>`;
      if (assigned) {
        const pctLeft =
          assigned.netWeightG > 0
            ? Math.round((remaining(assigned) / assigned.netWeightG) * 100)
            : 0;
        html += `<div class="spool-assigned" title="${escapeAttr(assigned.name)}">${escapeHtml(assigned.name)}</div>`;
        html += `<div class="spool-left-bar"><span style="width:${pctLeft}%;background:${escapeAttr(assigned.color)}"></span></div>`;
        html += `<div class="spool-left">${Math.round(remaining(assigned))} g left</div>`;
      } else if (!isEmpty) {
        html += `<div class="spool-assign-hint">Tap to assign spool</div>`;
      }
      // Motor actions on the printer (2001/2002) — not the spool inventory.
      html += `<div class="spool-actions">`;
      if (isActive) {
        html += `<button class="btn btn-sm btn-ghost spool-unload-btn" data-canvas-id="${unit.canvas_id}" data-tray-id="${tray.tray_id}" title="Retract this filament from the nozzle">Retract</button>`;
      } else if (!isEmpty) {
        html += `<button class="btn btn-sm btn-ghost spool-load-btn" data-canvas-id="${unit.canvas_id}" data-tray-id="${tray.tray_id}" title="Feed this filament to the nozzle">Feed</button>`;
      }
      html += `</div>`;
      html += `</div>`;
    }
    html += `</div>`; // canvas-spools
    html += `</div>`; // canvas-device

    // Action bar
    html += `<div class="canvas-actions">`;
    html += `<label class="canvas-meta toggle-inline">Auto-refill: `;
    html += `<label class="toggle"><input type="checkbox" class="auto-refill-toggle" ${canvas.auto_refill ? 'checked' : ''}><span class="toggle-slider"></span></label>`;
    html += `</label>`;
    html += `</div>`;

    html += `</div>`; // canvas-unit
  }

  container.innerHTML = html;

  // Bind delegated event listeners once on the container
  if (!canvasDelegationBound) {
    canvasDelegationBound = true;

    container.addEventListener('change', (e) => {
      const target = e.target as HTMLElement;
      if (!canvasClient) return;
      // Auto-refill toggle
      if (target.classList.contains('auto-refill-toggle')) {
        const on = (target as HTMLInputElement).checked;
        canvasClient.sendCommand(2004, { auto_refill: on });
      }
    });

    container.addEventListener('keydown', (e) => {
      const slot = (e.target as HTMLElement).closest('.canvas-spool-slot') as HTMLElement | null;
      if (slot?.dataset.trayKey && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        openSlotPicker(slot.dataset.trayKey);
      }
    });

    container.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (!canvasClient) return;

      // Load button
      const loadBtn = target.closest('.spool-load-btn') as HTMLElement | null;
      if (loadBtn) {
        e.stopPropagation();
        const canvasId = parseInt(loadBtn.dataset.canvasId ?? '0');
        const trayId = parseInt(loadBtn.dataset.trayId ?? '0');
        canvasClient.sendCommand(2001, { canvas_id: canvasId, tray_id: trayId });
        setTimeout(() => canvasClient!.sendCommand(2005, {}), 1000);
        return;
      }

      // Unload button
      const unloadBtn = target.closest('.spool-unload-btn') as HTMLElement | null;
      if (unloadBtn) {
        e.stopPropagation();
        const canvasId = parseInt(unloadBtn.dataset.canvasId ?? '0');
        const trayId = parseInt(unloadBtn.dataset.trayId ?? '0');
        canvasClient.sendCommand(2002, { canvas_id: canvasId, tray_id: trayId });
        setTimeout(() => canvasClient!.sendCommand(2005, {}), 1000);
        return;
      }

      // Slot → which inventory spool is in it (spools.ts). The slot's own filament
      // settings are edited from that picker ("Edit slot info…").
      const slot = target.closest('.canvas-spool-slot') as HTMLElement | null;
      if (slot?.dataset.trayKey) openSlotPicker(slot.dataset.trayKey);
    });
  }

  // Store printing state as data attr for delegation handler
  const isPrinting = state.status?.machine_status?.status === 2;
  container.setAttribute('data-printing', isPrinting ? '1' : '0');
}

function renderMonoFilament(container: HTMLElement, info: Record<string, unknown>): void {
  const type = (info.filament_type ?? info.type ?? '') as string;
  const color = (info.filament_color ?? info.color ?? '') as string;
  const name = (info.filament_name ?? info.name ?? '') as string;
  const minTemp = (info.min_nozzle_temp ?? info.minTemp ?? 0) as number;
  const maxTemp = (info.max_nozzle_temp ?? info.maxTemp ?? 0) as number;
  const brand = (info.brand ?? '') as string;

  const colorHex = color ? `#${color.replace(/^#/, '')}` : '#666';
  const label = name || type || 'Unknown';
  const tempRange = minTemp && maxTemp ? `${minTemp}–${maxTemp}°C` : '';
  const brandLabel = brand ? escapeHtml(brand) + ' ' : '';

  let html = '<div class="mono-filament">';
  html += '<div class="mono-filament-header">Direct Drive Filament</div>';
  html += '<div class="mono-filament-spool">';
  html += `<div class="spool-ring mono-spool-ring" style="border-color: ${escapeAttr(colorHex)}">`;
  html += `<div class="spool-fill" style="background: ${escapeAttr(colorHex)}"></div>`;
  html += `<div class="spool-center"></div>`;
  html += '</div>';
  html += `<div class="mono-filament-info">`;
  html += `<div class="mono-filament-type">${brandLabel}${escapeHtml(label)}</div>`;
  const monoColorName = color ? colorNameFor(colorHex) : '';
  if (monoColorName) html += `<div class="mono-filament-temp">${escapeHtml(monoColorName)}</div>`;
  if (tempRange) html += `<div class="mono-filament-temp">${tempRange}</div>`;
  html += `</div>`;
  html += '</div>';

  // Show raw fields if we got unexpected structure (helps debug)
  const knownKeys = new Set([
    'filament_type',
    'type',
    'filament_color',
    'color',
    'filament_name',
    'name',
    'min_nozzle_temp',
    'minTemp',
    'max_nozzle_temp',
    'maxTemp',
    'brand',
    'error_code',
  ]);
  const extra = Object.entries(info).filter(([k]) => !knownKeys.has(k));
  if (extra.length > 0 && !type && !name) {
    html += '<div class="mono-filament-raw">';
    for (const [k, v] of extra) {
      html += `<div class="mono-raw-field"><span>${escapeHtml(k)}:</span> ${escapeHtml(String(v))}</div>`;
    }
    html += '</div>';
  }

  html += '</div>';
  container.innerHTML = html;
}
