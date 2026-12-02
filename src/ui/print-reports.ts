/**
 * Print Reports UI — lists saved print reports with download buttons.
 */

import { $, escapeHtml, formatTime, fetchTimeout } from './helpers';
import { type ListControls, createListControls } from './list-controls';
import { nonZero } from './list-sort';
import { confirmDialog } from './confirm-dialog';
import { createFocusTrap } from './focus-trap';

interface ReportSummary {
  id: string;
  filename: string;
  outcome: string;
  startedAt: number;
  endedAt: number;
  duration: number;
  /** Energy from the smart plug's meter, when there is one. */
  energyWh?: number | null;
  energyCost?: number | null;
}

let reportsLoaded = false;
/**
 * The last fetched payload, kept so that changing the sort or the filter re-renders from
 * memory instead of re-fetching `/api/reports` — the controls change what you see, not
 * what the server has.
 */
let reportData: { reports: ReportSummary[]; active: boolean } | null = null;

/** Kept outside the render function — see `list-controls.ts` on why that matters. */
let reportControls: ListControls<ReportSummary> | null = null;

function ensureReportControls(): ListControls<ReportSummary> {
  if (reportControls) return reportControls;
  reportControls = createListControls<ReportSummary>({
    id: 'print-reports',
    container: $('print-reports-controls'),
    noun: 'reports',
    filterPlaceholder: 'Filter reports…',
    // `.report-filename` carries the full name in its `title` (ELEG-43), so matching the
    // full string is right even where the display is ellipsised.
    filterText: (r) => r.filename,
    columns: [
      { key: 'name', label: 'Name', value: (r) => r.filename },
      // startedAt/endedAt are epoch *milliseconds* here (Date.now()), unlike print
      // history's seconds — it only matters if you compare the two, which nothing does.
      {
        key: 'started',
        label: 'Started',
        value: (r) => nonZero(r.startedAt),
        initialDirection: 'desc',
      },
      {
        key: 'duration',
        label: 'Duration',
        value: (r) => nonZero(r.duration),
        initialDirection: 'desc',
      },
      { key: 'outcome', label: 'Outcome', value: (r) => r.outcome },
    ],
    defaultSort: { key: 'started', dir: 'desc' },
    selects: [
      {
        id: 'outcome',
        label: 'Outcome',
        options: [
          { value: 'completed', label: 'completed' },
          { value: 'failed', label: 'failed' },
          { value: 'stopped', label: 'stopped' },
        ],
        match: (r, value) => r.outcome === value,
      },
    ],
    onChange: () => renderReportList(),
  });
  return reportControls;
}

export function renderReports(): void {
  const container = $('print-reports-entries');
  if (!container) return;
  if (reportsLoaded) return;
  loadReports();
}

async function loadReports(): Promise<void> {
  const container = $('print-reports-entries');
  if (!container) return;

  try {
    const res = await fetchTimeout('/api/reports');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    reportData = (await res.json()) as { reports: ReportSummary[]; active: boolean };
    reportsLoaded = true;
    renderReportList();
  } catch {
    container.innerHTML = '<div class="file-empty">Failed to load reports</div>';
  }
}

/** Renders whatever was last fetched, through the current sort and filter. */
function renderReportList(): void {
  const container = $('print-reports-entries');
  const data = reportData;
  if (!container || !data) return;

  const controls = ensureReportControls();
  const reports = controls.apply(data.reports);

  if (reports.length === 0 && !data.active) {
    // "No reports yet" and "nothing matches your filter" are different facts.
    container.innerHTML = controls.emptyHtml(
      'No print reports yet. Reports are automatically generated when prints complete.',
    );
    return;
  }

  let html = '';
  if (data.active) {
    html += '<div class="report-active">📊 Report collection in progress…</div>';
  }

  for (const r of reports) {
    const statusIcon = r.outcome === 'completed' ? '✅' : r.outcome === 'failed' ? '❌' : '⏹';
    const statusClass =
      r.outcome === 'completed' ? 'success' : r.outcome === 'failed' ? 'danger' : 'warning';
    const date = new Date(r.startedAt).toLocaleString();
    const duration = formatTime(r.duration);

    html += `<div class="report-entry">
        <div class="report-entry-main">
          <span class="history-status ${statusClass}">${statusIcon}</span>
          <span class="report-filename" title="${escapeHtml(r.filename)}">${escapeHtml(r.filename)}</span>
        </div>
        <div class="report-entry-meta">
          <span>🕐 ${escapeHtml(date)}</span>
          <span>⏱ ${escapeHtml(duration)}</span>
          ${r.energyWh != null ? `<span title="Electricity the printer used during this print">⚡ ${(r.energyWh / 1000).toFixed(2)} kWh${r.energyCost != null ? ` · ${r.energyCost.toFixed(2)}` : ''}</span>` : ''}
        </div>
        <div class="report-actions">
          <button class="btn btn-sm btn-primary report-pdf-btn" data-report-id="${escapeHtml(r.id)}" data-filename="${escapeHtml(r.filename)}" title="View the PDF report">📄 PDF</button>
          <a href="/api/reports/${encodeURIComponent(r.id)}" class="btn btn-sm btn-ghost" title="View raw JSON data" target="_blank">{ }</a>
          <button class="btn btn-sm btn-danger report-delete-btn" data-report-id="${escapeHtml(r.id)}" title="Delete report" aria-label="Delete report"><svg class="ico" aria-hidden="true"><use href="#i-trash"/></svg></button>
        </div>
      </div>`;
  }

  container.innerHTML = html;

  // PDF: view in the browser first (Download / Open from there).
  container.querySelectorAll<HTMLElement>('.report-pdf-btn').forEach((btn) => {
    btn.addEventListener('click', () =>
      openPdfViewer(btn.dataset.reportId ?? '', btn.dataset.filename ?? 'report'),
    );
  });

  // Bind delete buttons. Rebound on every render because the rows are replaced.
  container.querySelectorAll('.report-delete-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = (btn as HTMLElement).dataset.reportId;
      if (!id) return;
      const ok = await confirmDialog({
        title: 'Delete report?',
        message: 'The print report for this print is deleted. This cannot be undone.',
        confirmLabel: 'Delete',
        tone: 'danger',
      });
      if (!ok) return;
      try {
        const res = await fetchTimeout(`/api/reports/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        });
        if (res.ok) {
          reportsLoaded = false;
          loadReports();
        }
      } catch {
        /* ignore */
      }
    });
  });
}

export function refreshReports(): void {
  reportsLoaded = false;
  loadReports();
}

export function bindReportControls(): void {
  const btn = document.getElementById('btn-reports-refresh');
  if (btn) btn.addEventListener('click', () => refreshReports());
}

// ── PDF viewer ──

let pdfModal: HTMLElement | null = null;
let releasePdfTrap: (() => void) | null = null;

function closePdfViewer(): void {
  if (!pdfModal || pdfModal.classList.contains('hidden')) return;
  pdfModal.classList.add('hidden');
  (pdfModal.querySelector('iframe') as HTMLIFrameElement).src = 'about:blank';
  releasePdfTrap?.();
  releasePdfTrap = null;
}

/**
 * Show a report's PDF in the page, with Download and Open-in-new-tab. Browsers without a
 * built-in PDF viewer (Android Chrome) cannot show one in a frame, so they get a new tab,
 * where the system viewer takes over.
 */
function openPdfViewer(id: string, filename: string): void {
  if (!id) return;
  const base = `/api/reports/${encodeURIComponent(id)}/pdf`;
  const viewUrl = `${base}?inline=1`;
  const canEmbed =
    (navigator as Navigator & { pdfViewerEnabled?: boolean }).pdfViewerEnabled !== false;
  if (!canEmbed) {
    window.open(viewUrl, '_blank', 'noopener');
    return;
  }
  if (!pdfModal) {
    pdfModal = document.createElement('div');
    pdfModal.id = 'pdf-modal';
    pdfModal.className = 'modal-overlay hidden';
    pdfModal.innerHTML = `
      <div class="modal-content pdf-viewer" role="dialog" aria-modal="true" aria-labelledby="pdf-title">
        <div class="modal-header">
          <h3 id="pdf-title"></h3>
          <div class="pdf-viewer-actions">
            <a class="btn btn-sm btn-ghost" id="pdf-open" target="_blank" rel="noopener">Open in new tab</a>
            <a class="btn btn-sm btn-primary" id="pdf-download" download>Download</a>
            <button class="btn btn-sm btn-ghost" id="pdf-close" aria-label="Close">✕</button>
          </div>
        </div>
        <iframe class="pdf-frame" title="Print report PDF"></iframe>
      </div>`;
    document.body.appendChild(pdfModal);
    pdfModal.addEventListener('click', (e) => {
      if (e.target === pdfModal) closePdfViewer();
    });
    pdfModal.querySelector('#pdf-close')?.addEventListener('click', closePdfViewer);
  }
  (pdfModal.querySelector('#pdf-title') as HTMLElement).textContent = filename;
  (pdfModal.querySelector('#pdf-open') as HTMLAnchorElement).href = viewUrl;
  (pdfModal.querySelector('#pdf-download') as HTMLAnchorElement).href = base;
  (pdfModal.querySelector('iframe') as HTMLIFrameElement).src = viewUrl;
  pdfModal.classList.remove('hidden');
  releasePdfTrap = createFocusTrap(pdfModal, { onEscape: closePdfViewer });
}
