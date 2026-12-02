/**
 * Camera share dialog — create, copy and revoke public camera links (share-links.ts).
 *
 * A link is shown in full only once, right after it is created: the service keeps a hash,
 * not the token, so the list below can say what is shared but cannot re-show the link.
 */

import { $, escapeHtml, fetchTimeout } from './helpers';
import { toast } from './toast';
import { createFocusTrap } from './focus-trap';
import { confirmDialog } from './confirm-dialog';

interface ShareView {
  id: string;
  label: string;
  createdAt: number;
  expiresAt: number;
  untilPrintEnds: boolean;
  printFilename: string | null;
  viewers: number;
}

const DURATIONS: [string, number][] = [
  ['15 minutes', 15 * 60],
  ['1 hour', 3600],
  ['4 hours', 4 * 3600],
  ['24 hours', 24 * 3600],
  ['7 days', 7 * 24 * 3600],
];

let modal: HTMLElement | null = null;
let release: (() => void) | null = null;

function build(): HTMLElement {
  const el = document.createElement('div');
  el.id = 'share-modal';
  el.className = 'modal-overlay hidden';
  el.innerHTML = `
    <div class="modal-content share-modal" role="dialog" aria-modal="true" aria-labelledby="share-title">
      <div class="modal-header">
        <h3 id="share-title">Share camera</h3>
        <button class="btn btn-sm btn-ghost" id="share-close" aria-label="Close">✕</button>
      </div>
      <div class="modal-body">
        <p class="settings-hint">Anyone with the link can watch the live camera and the print's progress — nothing else. No login needed.</p>
        <div class="form-group">
          <label for="share-label">Name (optional)</label>
          <input type="text" id="share-label" maxlength="60" placeholder="e.g. For Sam">
        </div>
        <div class="form-group">
          <label for="share-duration">Link works for</label>
          <select id="share-duration">
            <option value="print" id="share-opt-print">Until this print ends</option>
            ${DURATIONS.map(([l, s]) => `<option value="${s}">${l}</option>`).join('')}
          </select>
        </div>
        <button class="btn btn-primary share-create" id="share-create">Create link</button>
        <div id="share-result" class="share-result hidden">
          <label for="share-url">Your link — copy it now, it is only shown once</label>
          <div class="share-url-row">
            <input type="text" id="share-url" readonly>
            <button class="btn btn-sm btn-primary" id="share-copy">Copy</button>
            <button class="btn btn-sm btn-ghost hidden" id="share-native">Share…</button>
          </div>
        </div>
        <h4 class="share-list-title">Active links</h4>
        <div id="share-list" class="share-list"><div class="settings-hint">Loading…</div></div>
      </div>
    </div>`;
  document.body.appendChild(el);

  el.addEventListener('click', (e) => {
    if (e.target === el) close();
  });
  $('share-close').addEventListener('click', close);
  $('share-create').addEventListener('click', () => void create());
  $('share-copy').addEventListener('click', () => void copyLink());
  const native = $('share-native');
  if (typeof navigator.share === 'function') native.classList.remove('hidden');
  native.addEventListener('click', () => {
    const url = ($('share-url') as HTMLInputElement).value;
    navigator.share?.({ title: 'Live printer camera', url }).catch(() => {});
  });
  $('share-list').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-revoke]');
    if (btn) void revoke(btn.dataset.revoke!, btn.dataset.name || 'this link');
  });
  return el;
}

function close(): void {
  if (!modal || modal.classList.contains('hidden')) return;
  modal.classList.add('hidden');
  release?.();
  release = null;
}

export function openShareDialog(): void {
  modal ??= build();
  $('share-result').classList.add('hidden');
  ($('share-url') as HTMLInputElement).value = '';
  ($('share-label') as HTMLInputElement).value = '';
  modal.classList.remove('hidden');
  release = createFocusTrap(modal, { onEscape: close });
  void refresh();
}

function formatWhen(ts: number): string {
  return new Date(ts).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
}

async function refresh(): Promise<void> {
  const list = $('share-list');
  try {
    const res = await fetchTimeout('/api/shares');
    if (!res.ok) throw new Error(String(res.status));
    const data = (await res.json()) as { shares: ShareView[]; printing: boolean };

    // "Until this print ends" only makes sense during a print.
    const sel = $('share-duration') as HTMLSelectElement;
    const opt = $('share-opt-print') as HTMLOptionElement;
    opt.disabled = !data.printing;
    opt.textContent = data.printing
      ? 'Until this print ends'
      : 'Until this print ends (no print running)';
    if (!data.printing && sel.value === 'print') sel.value = String(3600);

    if (!data.shares.length) {
      list.innerHTML = '<div class="settings-hint">No active links.</div>';
      return;
    }
    list.innerHTML = data.shares
      .map((s) => {
        const name = s.label || `Link ${s.id.slice(0, 4)}`;
        const until = s.untilPrintEnds
          ? `until ${s.printFilename ? escapeHtml(s.printFilename) : 'the print'} ends`
          : `until ${formatWhen(s.expiresAt)}`;
        const viewers = s.viewers ? ` · ${s.viewers} watching` : '';
        return `<div class="share-item">
          <div class="share-item-text"><strong>${escapeHtml(name)}</strong>
            <span class="settings-hint">${until}${viewers}</span></div>
          <button class="btn btn-sm btn-ghost btn-danger-ghost" data-revoke="${escapeHtml(s.id)}" data-name="${escapeHtml(name)}">Revoke</button>
        </div>`;
      })
      .join('');
  } catch {
    list.innerHTML = '<div class="settings-hint">Could not load links.</div>';
  }
}

async function create(): Promise<void> {
  const btn = $('share-create') as HTMLButtonElement;
  const value = ($('share-duration') as HTMLSelectElement).value;
  const label = ($('share-label') as HTMLInputElement).value.trim();
  const body =
    value === 'print' ? { label, untilPrintEnds: true } : { label, durationSec: Number(value) };
  btn.disabled = true;
  try {
    const res = await fetchTimeout('/api/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as { token?: string; error?: string };
    if (!res.ok || !data.token) {
      toast(data.error ?? 'Could not create link', 'error');
      return;
    }
    const url = `${location.origin}/share/${data.token}`;
    ($('share-url') as HTMLInputElement).value = url;
    $('share-result').classList.remove('hidden');
    void copyLink(true);
    void refresh();
  } catch {
    toast('Network error', 'error');
  } finally {
    btn.disabled = false;
  }
}

async function copyLink(quiet = false): Promise<void> {
  const input = $('share-url') as HTMLInputElement;
  if (!input.value) return;
  try {
    // The Clipboard API needs a secure context (https or localhost).
    await navigator.clipboard.writeText(input.value);
    toast('Link copied', 'success');
  } catch {
    input.focus();
    input.select();
    if (!quiet) toast('Select the link and copy it', 'info');
  }
}

async function revoke(id: string, name: string): Promise<void> {
  const ok = await confirmDialog({
    title: `Revoke ${name}?`,
    message: 'The link stops working and anyone watching is disconnected immediately.',
    confirmLabel: 'Revoke',
    tone: 'danger',
  });
  if (!ok) return;
  try {
    const res = await fetchTimeout(`/api/shares/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
    });
    if (res.ok) toast('Link revoked', 'success');
    else toast('Could not revoke', 'error');
  } catch {
    toast('Network error', 'error');
  }
  void refresh();
}
