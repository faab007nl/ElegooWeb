import type { CommandSender } from '../ws-client';
import type { PrinterState } from '../printer-state';
import { $, escapeHtml, escapeAttr, formatTime } from './helpers';
import { toast } from './toast';
import { type ListControls, createListControls } from './list-controls';
import { nonZero, spanSeconds } from './list-sort';
import { confirmDialog } from './confirm-dialog';

let historyClient: CommandSender | null = null;

export function setHistoryClient(client: CommandSender): void {
  historyClient = client;
}

export function requestHistory(): void {
  if (!historyClient) return;
  // Method 1036 takes NO params per CC2 protocol — page/page_size not supported
  historyClient.sendCommand(1036, {});
}

type HistoryItem = PrinterState['printHistory'][number];

/** Kept outside the render function — see `list-controls.ts` on why that matters. */
let historyControls: ListControls<HistoryItem> | null = null;
let lastHistoryState: PrinterState | null = null;

function ensureHistoryControls(): ListControls<HistoryItem> {
  if (historyControls) return historyControls;
  historyControls = createListControls<HistoryItem>({
    id: 'print-history',
    container: $('print-history-controls'),
    noun: 'prints',
    filterPlaceholder: 'Filter by job name…',
    filterText: (item) => item.filename,
    columns: [
      { key: 'name', label: 'Name', value: (i) => i.filename },
      // nonZero/spanSeconds, not the raw fields: the printer sends 0 for a time it did
      // not record, and 0 sorts as 1970 — top of "newest first" — rather than as absent.
      {
        key: 'started',
        label: 'Started',
        value: (i) => nonZero(i.begin_time),
        initialDirection: 'desc',
      },
      {
        key: 'duration',
        label: 'Duration',
        value: (i) => spanSeconds(i.begin_time, i.end_time),
        initialDirection: 'desc',
      },
      { key: 'status', label: 'Status', value: (i) => i.status },
    ],
    // Newest first: the last thing you printed is the thing you are asking about.
    defaultSort: { key: 'started', dir: 'desc' },
    selects: [
      {
        id: 'status',
        label: 'Status',
        options: [
          { value: 'completed', label: 'completed' },
          { value: 'failed', label: 'failed' },
          { value: 'stopped', label: 'stopped' },
        ],
        match: (item, value) => item.status === value,
      },
    ],
    onChange: () => {
      if (lastHistoryState) renderPrintHistory(lastHistoryState);
    },
  });
  return historyControls;
}

export function renderPrintHistory(state: PrinterState): void {
  const container = $('print-history-entries');
  if (!container) return;
  lastHistoryState = state;

  const controls = ensureHistoryControls();
  // Client-side over the whole set: 1036 takes no paging parameters, so there is no
  // server-side ordering to ask for even if there were enough entries to want one.
  const items = controls.apply(state.printHistory ?? []);

  if (items.length === 0) {
    // Two different facts: "narrow your filter" and "you have never printed".
    container.innerHTML = controls.emptyHtml('No print history');
    updateHistoryTotal(state);
    return;
  }

  const html = items
    .map((item) => {
      const statusClass =
        item.status === 'completed'
          ? 'success'
          : item.status === 'failed'
            ? 'danger'
            : item.status === 'stopped'
              ? 'warning'
              : '';
      const statusIcon =
        item.status === 'completed'
          ? '✅'
          : item.status === 'failed'
            ? '❌'
            : item.status === 'stopped'
              ? '⏹'
              : '❓';

      const begin = item.begin_time ? new Date(item.begin_time * 1000).toLocaleString() : '--';
      const _end = item.end_time ? new Date(item.end_time * 1000).toLocaleString() : '--';
      const duration =
        item.begin_time && item.end_time ? formatTime(item.end_time - item.begin_time) : '--';

      // A record with no task_id cannot be addressed by 1038, so it gets no button
      // rather than one that silently does nothing.
      const deleteBtn = item.uuid
        ? `<button class="btn btn-sm btn-ghost history-delete-btn" data-task-id="${escapeAttr(item.uuid)}" data-filename="${escapeAttr(item.filename)}" title="Delete this entry from the printer" aria-label="Delete this entry from the printer"><svg class="ico" aria-hidden="true"><use href="#i-trash"/></svg></button>`
        : '';

      return `<div class="history-entry">
      <div class="history-entry-main">
        <span class="history-status ${statusClass}" title="${escapeHtml(item.status)}">${statusIcon}</span>
        <span class="history-filename" title="${escapeHtml(item.filename)}">${escapeHtml(item.filename)}</span>
        ${deleteBtn}
      </div>
      <div class="history-entry-meta">
        <span title="Start time">🕐 ${escapeHtml(begin)}</span>
        <span title="Duration">⏱ ${escapeHtml(duration)}</span>
      </div>
    </div>`;
    })
    .join('');

  container.innerHTML = html;
  updateHistoryTotal(state);
}

/** The printer's own total, which is not the same number as the filtered count. */
function updateHistoryTotal(state: PrinterState): void {
  const totalEl = $('print-history-total');
  if (totalEl) {
    totalEl.textContent = `${state.printHistoryTotal} prints`;
  }
}

/**
 * Clear-all state. 1038 takes a list, so one request covers everything 1036 returned;
 * if the printer reports more than it listed, the 1036 refresh after the delete shows
 * the rest and `continueClearAll` sends another round (bounded).
 */
let clearAllRounds = 0;
const MAX_CLEAR_ROUNDS = 5;

/** True while a clear-all is in flight, so the 1038 toast can say so. */
export function isClearingHistory(): boolean {
  return clearAllRounds > 0;
}

function sendClearRound(state: PrinterState): boolean {
  const ids = state.printHistory.map((h) => h.uuid).filter((id): id is string => !!id);
  if (!ids.length || !historyClient) return false;
  clearAllRounds++;
  historyClient.sendCommand(1038, { list: ids });
  return true;
}

/** Called after each 1036 response: finish or continue a clear-all. */
export function continueClearAll(state: PrinterState): void {
  if (!clearAllRounds) return;
  if (!state.printHistory.length || clearAllRounds >= MAX_CLEAR_ROUNDS) {
    if (state.printHistory.length) {
      toast(`${state.printHistory.length} history entries could not be deleted`, 'warning');
    } else {
      toast('Print history cleared', 'success');
    }
    clearAllRounds = 0;
    return;
  }
  if (!sendClearRound(state)) clearAllRounds = 0;
}

/** Abandon a clear-all (the printer refused a round). */
export function cancelClearAll(): void {
  clearAllRounds = 0;
}

export function bindHistoryControls(): void {
  $('btn-history-refresh').addEventListener('click', () => requestHistory());

  $('btn-history-clear').addEventListener('click', async () => {
    const state = lastHistoryState;
    if (!state || !historyClient) return;
    const count = state.printHistoryTotal || state.printHistory.length;
    if (!state.printHistory.some((h) => h.uuid)) {
      toast('No history entries to clear — try Refresh first', 'info');
      return;
    }
    const ok = await confirmDialog({
      title: `Delete all ${count} history entries?`,
      message:
        'They are removed from the printer, with their timelapse records. This cannot be undone.',
      confirmLabel: 'Delete all',
      tone: 'danger',
    });
    if (!ok) return;
    if (sendClearRound(state)) toast('Clearing print history…', 'info');
  });

  // Delegated, because the list is re-rendered on every 1036 response and per-row
  // listeners would be rebound each time.
  $('print-history-entries').addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('.history-delete-btn') as HTMLElement | null;
    if (!btn) return;
    const taskId = btn.dataset.taskId;
    if (!taskId || !historyClient) return;

    const name = btn.dataset.filename || 'this entry';
    // The record is destroyed on the printer, not hidden here — same shape as the file
    // delete in files.ts, and equally irreversible.
    const ok = await confirmDialog({
      title: 'Delete history entry?',
      message: `${name}\nThis removes it from the printer and cannot be undone.`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || !historyClient) return;

    // Method 1038 (HistoryDelete) takes a list of task ids. NOT 1049 — that is
    // UpdateToken, and sending it here would have written the printer's auth token
    // (ELEG-38).
    historyClient.sendCommand(1038, { list: [taskId] });
    toast('Deleting history entry…', 'info');
  });
}
