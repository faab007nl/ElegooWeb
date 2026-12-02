/**
 * Phones: a list row's small buttons are hidden, and tapping the row opens a bottom sheet
 * with those actions as big buttons instead.
 *
 * Two halves:
 * - `openActionSheet` — the sheet itself, for a caller that builds its own actions (the
 *   Files list does, with file details on top).
 * - `initRowSheets` — the generic half for every other list: one document-level listener
 *   that, on a phone, turns a tap on a row into a sheet *mirroring that row's buttons*.
 *   A mirrored button just clicks the original, so each list keeps its own handlers
 *   (delegated on its container) and nothing about them changes.
 *
 * Lists re-render wholesale on WebSocket updates (AGENTS.md), so by the time a sheet
 * button is pressed the original may have been replaced. It is found again by its
 * outerHTML — the buttons carry their row's id in data attributes — and only falls back
 * to the stored element if that is still in the page.
 *
 * The CSS that hides the row buttons on a phone lives with the sheet's styles in
 * modern.css and lists the same selectors as `ROW_SHEETS` below — keep them together.
 */

import { createFocusTrap } from './focus-trap';
import { escapeHtml } from './helpers';

/** Same breakpoint as the bottom tab bar (mobile-nav.ts). */
const PHONE_QUERY = '(max-width: 800px)';
export const isPhone = (): boolean => window.matchMedia?.(PHONE_QUERY).matches ?? false;

export interface SheetAction {
  label: string;
  tone?: 'primary' | 'danger' | 'default';
  disabled?: boolean;
  run: () => void;
}

export interface SheetOptions {
  title: string;
  /** Trusted HTML between the title and the buttons (details, thumbnail). */
  bodyHtml?: string;
  /** Trusted HTML before the title (e.g. a thumbnail). */
  leadHtml?: string;
  actions: SheetAction[];
}

let current: { close: () => void } | null = null;

export function openActionSheet(opts: SheetOptions): HTMLElement {
  current?.close();
  const backdrop = document.createElement('div');
  backdrop.className = 'file-sheet-backdrop';
  const buttons = opts.actions
    .map((a, i) => {
      const cls =
        a.tone === 'primary'
          ? 'btn-primary'
          : a.tone === 'danger'
            ? 'btn-ghost file-sheet-danger'
            : 'btn-ghost';
      return `<button type="button" class="btn ${cls}" data-sheet-i="${i}"${a.disabled ? ' disabled' : ''}>${escapeHtml(a.label)}</button>`;
    })
    .join('');
  backdrop.innerHTML = `
    <div class="file-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(opts.title)}">
      <div class="file-sheet-grip" aria-hidden="true"></div>
      <div class="file-sheet-head">${opts.leadHtml ?? ''}<div class="file-sheet-name">${escapeHtml(opts.title)}</div></div>
      ${opts.bodyHtml ?? ''}
      <div class="file-sheet-actions">${buttons}<button type="button" class="btn btn-ghost" data-sheet-close>Cancel</button></div>
    </div>`;
  document.body.appendChild(backdrop);

  const release = createFocusTrap(backdrop, { onEscape: () => close() });
  function close(): void {
    if (!backdrop.isConnected) return;
    backdrop.remove();
    release();
    if (current?.close === close) current = null;
  }
  current = { close };

  backdrop.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t === backdrop || t.closest('[data-sheet-close]')) return close();
    const i = t.closest<HTMLElement>('[data-sheet-i]')?.dataset.sheetI;
    if (i == null) return;
    const action = opts.actions[Number(i)];
    if (!action || action.disabled) return;
    close();
    action.run();
  });
  backdrop
    .querySelector<HTMLButtonElement>('[data-sheet-i]:not([disabled]), [data-sheet-close]')
    ?.focus();
  return backdrop;
}

/** Rows whose buttons become a sheet on a phone. `title` is the row's name element. */
const ROW_SHEETS: ReadonlyArray<{ row: string; buttons: string; title: string }> = [
  { row: '.print-queue-item', buttons: '.file-actions > .btn', title: '.file-name' },
  { row: '.history-entry', buttons: '.history-delete-btn', title: '.history-filename' },
  { row: '.report-entry', buttons: '.report-actions > .btn', title: '.report-filename' },
  {
    row: '.timelapse-item',
    buttons: '.timelapse-actions > .btn, .timelapse-export-btn',
    title: '.file-name',
  },
  { row: '.spool-item', buttons: '.spool-item-actions > .btn', title: '.spool-item-title strong' },
  { row: '.share-item', buttons: '[data-revoke]', title: '.share-item-text strong' },
];

/** A readable label for a mirrored button: icon-only buttons get their title as words. */
function labelOf(el: HTMLElement): string {
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  const words = el.getAttribute('aria-label') || el.getAttribute('title') || '';
  if (text.length > 2 && /[a-z]/i.test(text)) return text;
  return words ? `${text} ${words}`.trim() : text;
}

function toneOf(el: HTMLElement): SheetAction['tone'] {
  const cls = el.className;
  const what = `${cls} ${el.dataset.queueAction ?? ''} ${el.dataset.act ?? ''} ${labelOf(el)}`;
  if (/danger|delete|remove|revoke/i.test(what) || el.hasAttribute('data-revoke')) {
    return 'danger';
  }
  return cls.includes('btn-primary') ? 'primary' : 'default';
}

/** Find the button again after a re-render (see the header). */
function resolve(original: HTMLElement, html: string): HTMLElement | null {
  if (original.isConnected) return original;
  const tag = original.tagName.toLowerCase();
  for (const el of document.querySelectorAll<HTMLElement>(tag)) {
    if (el.outerHTML === html) return el;
  }
  return null;
}

let bound = false;

export function initRowSheets(): void {
  if (bound) return;
  bound = true;
  document.addEventListener('click', (e) => {
    if (!isPhone()) return;
    const t = e.target as HTMLElement;
    // A real control inside the row keeps its own behaviour.
    if (t.closest('button, a, input, select, textarea, label, summary')) return;
    for (const spec of ROW_SHEETS) {
      const row = t.closest<HTMLElement>(spec.row);
      if (!row) continue;
      const originals = [...row.querySelectorAll<HTMLElement>(spec.buttons)];
      if (!originals.length) return;
      const title = row.querySelector<HTMLElement>(spec.title)?.textContent?.trim() || 'Actions';
      openActionSheet({
        title,
        actions: originals.map((el) => {
          const html = el.outerHTML;
          return {
            label: labelOf(el),
            tone: toneOf(el),
            disabled: (el as HTMLButtonElement).disabled === true,
            run: () => resolve(el, html)?.click(),
          };
        }),
      });
      return;
    }
  });
}
