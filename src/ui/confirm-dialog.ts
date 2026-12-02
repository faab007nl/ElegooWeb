/**
 * In-page confirmation dialog — replaces the browser's native `confirm()` everywhere.
 *
 * `confirmDialog()` resolves `true` only on an explicit "yes": the confirm button.
 * Cancel, Escape, a click on the backdrop and a second request while one is open all
 * resolve `false` / wait their turn, so nothing that drives the printer can slip through.
 *
 * Focus: for `danger` actions the Cancel button has focus, so an Enter that was meant for
 * something else does not stop a print. The emergency stop opts back into a focused
 * confirm button (`focus: 'confirm'`), because there speed is the point.
 *
 * Unlike native `confirm()` this is asynchronous: callers `await` it. Keyboard shortcuts
 * check `isConfirmDialogOpen()` so they never fire behind an open dialog.
 */

import { createFocusTrap } from './focus-trap';
import { escapeHtml } from './helpers';

export interface ConfirmOptions {
  title: string;
  /** Plain text; newlines become paragraph breaks. */
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'default' | 'warning' | 'danger';
  /** Which button gets initial focus. Default: cancel for danger, confirm otherwise. */
  focus?: 'confirm' | 'cancel';
}

let el: HTMLElement | null = null;
let queue: Promise<unknown> = Promise.resolve();
let open = false;

const ICONS: Record<NonNullable<ConfirmOptions['tone']>, string> = {
  default:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.01"/></svg>',
  warning:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17v.01"/></svg>',
  danger:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/></svg>',
};

function build(): HTMLElement {
  const root = document.createElement('div');
  root.id = 'confirm-modal';
  root.className = 'confirm-overlay hidden';
  root.innerHTML = `
    <div class="confirm-box" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-message">
      <div class="confirm-icon" id="confirm-icon"></div>
      <h3 class="confirm-title" id="confirm-title"></h3>
      <div class="confirm-message" id="confirm-message"></div>
      <div class="confirm-actions">
        <button type="button" class="btn" id="confirm-cancel"></button>
        <button type="button" class="btn" id="confirm-ok"></button>
      </div>
    </div>`;
  document.body.appendChild(root);
  return root;
}

export function isConfirmDialogOpen(): boolean {
  return open;
}

function show(opts: ConfirmOptions): Promise<boolean> {
  el ??= build();
  const root = el;
  const tone = opts.tone ?? 'default';
  const box = root.querySelector('.confirm-box') as HTMLElement;
  box.dataset.tone = tone;
  (root.querySelector('#confirm-icon') as HTMLElement).innerHTML = ICONS[tone];
  (root.querySelector('#confirm-title') as HTMLElement).textContent = opts.title;
  const msg = root.querySelector('#confirm-message') as HTMLElement;
  msg.innerHTML = (opts.message ?? '')
    .split(/\n+/)
    .filter((p) => p.trim())
    .map((p) => `<p>${escapeHtml(p)}</p>`)
    .join('');
  const ok = root.querySelector('#confirm-ok') as HTMLButtonElement;
  const cancel = root.querySelector('#confirm-cancel') as HTMLButtonElement;
  ok.textContent = opts.confirmLabel ?? 'Confirm';
  cancel.textContent = opts.cancelLabel ?? 'Cancel';
  ok.className = `btn ${tone === 'danger' ? 'btn-danger' : tone === 'warning' ? 'btn-warning' : 'btn-primary'}`;
  cancel.className = 'btn btn-ghost';

  return new Promise<boolean>((resolve) => {
    let release: (() => void) | null = null;
    const finish = (result: boolean) => {
      if (!open) return;
      open = false;
      root.classList.add('hidden');
      ok.removeEventListener('click', onOk);
      cancel.removeEventListener('click', onCancel);
      root.removeEventListener('click', onBackdrop);
      release?.();
      resolve(result);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (e: MouseEvent) => {
      if (e.target === root) finish(false);
    };
    ok.addEventListener('click', onOk);
    cancel.addEventListener('click', onCancel);
    root.addEventListener('click', onBackdrop);

    open = true;
    root.classList.remove('hidden');
    release = createFocusTrap(root, { onEscape: () => finish(false) });
    const focusConfirm = (opts.focus ?? (tone === 'danger' ? 'cancel' : 'confirm')) === 'confirm';
    (focusConfirm ? ok : cancel).focus();
  });
}

/** Ask the user. Resolves true only when they press the confirm button. */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  // One at a time: a second request waits for the first to be answered.
  const next = queue.then(() => show(opts));
  queue = next.catch(() => false);
  return next;
}
