/**
 * Settings → API keys — create and revoke keys for slicers and scripts
 * (src/server/api-keys.ts). A new key is shown exactly once; the service keeps only a hash.
 */

import { confirmDialog } from './confirm-dialog';
import { escapeAttr, escapeHtml, fetchTimeout } from './helpers';
import { toast } from './toast';

interface KeyEntry {
  id: string;
  name: string;
  scope: 'slicer' | 'full';
  hint: string;
  createdAt: number;
  lastUsedAt: number | null;
}

const SCOPE_LABEL: Record<KeyEntry['scope'], string> = {
  slicer: 'Slicer only',
  full: 'Full access',
};

const when = (t: number | null) => (t ? new Date(t).toLocaleString() : 'never');

/** The two addresses a slicer can use (see README → Connecting OrcaSlicer). */
function slicerHosts(): { https: string; lan: string } {
  return {
    https: `${location.protocol === 'https:' ? 'https' : 'http'}://${location.host}/octoprint`,
    lan: `http://${location.hostname}:7125`,
  };
}

async function authEnabled(): Promise<boolean> {
  try {
    const res = await fetchTimeout('/api/auth/status');
    if (res.ok) return ((await res.json()) as { enabled: boolean }).enabled;
  } catch {
    /* assume on */
  }
  return true;
}

/**
 * Spooler (OrcaSlicer plugin) reads spools from Spoolman; /spoolman is a read-only
 * Spoolman API over the Filament tab. The key rides in the address as a Basic-auth
 * password, the only way Spooler can send one.
 */
function spoolerHelp(key?: string): string {
  const base = `${location.protocol}//${location.host}/spoolman`;
  const withKey = `${location.protocol}//spooler:${key ?? '<key>'}@${location.host}/spoolman`;
  return `<p class="settings-hint"><strong>Spooler</strong> (OrcaSlicer plugin) shows these spools inside OrcaSlicer, through a read-only Spoolman API at <code>${escapeHtml(base)}</code>.</p>
    <ol class="api-key-steps">
      <li>Install Spooler in OrcaSlicer 2.5 or later (Plugins menu).</li>
      <li>As the Spoolman address, enter <code>${escapeHtml(withKey)}</code>${key ? '' : ' with your key in place of <code>&lt;key&gt;</code>'}.</li>
      <li>Click <strong>Test</strong> — it should say “Connected to Spoolman ${escapeHtml('elegoo-web (read-only)')}”.</li>
      <li>Don’t add the printer in Spooler: this service already knows which spool is in which slot, and a second connection to the printer can push this one off.</li>
    </ol>
    <p class="settings-hint">Edits made in Spooler are not saved — change spools in the Filament tab.</p>`;
}

function orcaHelp(key?: string): string {
  const h = slicerHosts();
  return `<ol class="api-key-steps">
      <li>In OrcaSlicer, click the Wi-Fi/connection icon next to the printer (<em>Physical printer</em>).</li>
      <li>Host type: <strong>Octo/Klipper</strong>.</li>
      <li>Hostname, IP or URL — either:
        <ul>
          <li><code>${escapeHtml(h.https)}</code> — this address, works wherever the dashboard does (port 443 through a tunnel, no extra port);</li>
          <li><code>${escapeHtml(h.lan)}</code> — the Moonraker port, on your own network (faster, no size limit).</li>
        </ul></li>
      <li>API Key / Password: ${key ? 'the key above' : 'a key created here'}.</li>
      <li>Click <strong>Test</strong>, then OK. “Upload” and “Upload and print” send the G-code to the printer.</li>
    </ol>
    <p class="settings-hint">Through Cloudflare an upload may be at most 100 MB, and a slow one can report an error although the file arrived — check the printer’s file list before sending it again. “Upload and print” starts the print straight away: clear the bed first.</p>`;
}

export async function renderApiKeysSettings(container: HTMLElement): Promise<void> {
  const enabled = await authEnabled();
  let keys: KeyEntry[] = [];
  try {
    const res = await fetchTimeout('/api/keys');
    if (!res.ok) throw new Error(String(res.status));
    keys = ((await res.json()) as { keys: KeyEntry[] }).keys;
  } catch {
    container.innerHTML = '<div class="settings-hint">Could not load the API keys.</div>';
    return;
  }

  const rows = keys.length
    ? keys
        .map(
          (k) => `<div class="api-key-row" data-key-id="${escapeAttr(k.id)}">
          <div class="api-key-main">
            <strong>${escapeHtml(k.name)}</strong>
            <span class="api-key-scope api-key-scope-${k.scope}">${SCOPE_LABEL[k.scope]}</span>
            <div class="settings-hint"><code>${escapeHtml(k.hint)}…</code> · created ${escapeHtml(when(k.createdAt))} · last used ${escapeHtml(when(k.lastUsedAt))}</div>
          </div>
          <button class="btn btn-sm btn-ghost btn-danger-ghost" data-revoke-key="${escapeAttr(k.id)}" data-name="${escapeAttr(k.name)}">Revoke</button>
        </div>`,
        )
        .join('')
    : '<div class="settings-hint">No keys yet.</div>';

  container.innerHTML = `
    ${enabled ? '' : '<div class="api-key-note">Sign-in is off (<code>AUTH_PASSWORD</code> is not set), so the slicer connects without a key. Keys made here start to matter once it is set.</div>'}
    <div class="api-key-list">${rows}</div>
    <div class="api-key-new">
      <input type="text" id="api-key-name" class="settings-input" maxlength="60" placeholder="Name, e.g. OrcaSlicer laptop">
      <select id="api-key-scope" class="settings-input">
        <option value="slicer" selected>Slicer only — upload and print</option>
        <option value="full">Full access — everything</option>
      </select>
      <button class="btn btn-sm btn-primary" id="api-key-create">Create key</button>
    </div>
    <div id="api-key-created"></div>
    <details class="api-key-help"><summary>Connect OrcaSlicer</summary>${orcaHelp()}</details>
    <details class="api-key-help"><summary>Show your spools in OrcaSlicer (Spooler)</summary>${spoolerHelp()}</details>`;

  container.querySelector('#api-key-create')?.addEventListener('click', async () => {
    const name = (container.querySelector('#api-key-name') as HTMLInputElement).value.trim();
    const scope = (container.querySelector('#api-key-scope') as HTMLSelectElement).value;
    if (!name) {
      toast('Give the key a name first', 'error');
      return;
    }
    try {
      const res = await fetchTimeout('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, scope }),
      });
      const data = (await res.json()) as { key?: string; error?: string };
      if (!res.ok || !data.key) {
        toast(data.error ?? 'Could not create the key', 'error');
        return;
      }
      await renderApiKeysSettings(container);
      const out = container.querySelector('#api-key-created') as HTMLElement;
      out.innerHTML = `<div class="api-key-reveal">
          <div><strong>Copy this key now</strong> — it is not shown again.</div>
          <div class="share-url-row"><input type="text" readonly class="settings-input" id="api-key-value" value="${escapeAttr(data.key)}">
          <button class="btn btn-sm btn-primary" id="api-key-copy">Copy</button></div>
          <details class="api-key-help" open><summary>Connect OrcaSlicer</summary>${orcaHelp(data.key)}</details>
          <details class="api-key-help"><summary>Show your spools in OrcaSlicer (Spooler)</summary>${spoolerHelp(data.key)}</details>
        </div>`;
      const input = out.querySelector('#api-key-value') as HTMLInputElement;
      input.select();
      out.querySelector('#api-key-copy')?.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(input.value);
          toast('Key copied', 'success');
        } catch {
          input.select();
          toast('Select the key and copy it', 'info');
        }
      });
    } catch {
      toast('Network error', 'error');
    }
  });

  container.querySelectorAll<HTMLButtonElement>('[data-revoke-key]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: `Revoke “${btn.dataset.name}”?`,
        message: 'Anything using this key (a slicer, a script) stops working at once.',
        confirmLabel: 'Revoke',
        tone: 'danger',
      });
      if (!ok) return;
      try {
        const res = await fetchTimeout(`/api/keys/${btn.dataset.revokeKey}`, { method: 'DELETE' });
        if (!res.ok) throw new Error(String(res.status));
        toast('Key revoked', 'success');
        await renderApiKeysSettings(container);
      } catch {
        toast('Could not revoke the key', 'error');
      }
    });
  });
}
