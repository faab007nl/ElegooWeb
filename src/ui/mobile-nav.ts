/**
 * Phone navigation: a bottom tab bar that shows one group of dashboard cards at a time.
 *
 * On a phone the sidebar and the main grid stack into one very long page. Below the
 * `MOBILE_QUERY` breakpoint this bar takes over: Print / Control / Files / Logs filter the
 * dashboard's cards, and More reaches the other pages (Tools, Settings, Debug, Help),
 * whose header tab row is hidden at that width. Above the breakpoint nothing here has any
 * visible effect — the `msec-hidden` class is only honoured inside the media query.
 *
 * Grouping is by card id, so it holds wherever the user has moved a card in the layout
 * settings. A card this map does not know (one added later) shows under Print.
 */

import { switchToTab } from './settings';
import { loadUISettings, saveUISettings } from './ui-settings';

type MobileSection = 'print' | 'control' | 'files' | 'logs';

const SECTION_CARDS: Record<MobileSection, string[]> = {
  print: ['print-status-bar', 'camera-card', 'temps-card', 'gcode-preview-card', 'ai-card'],
  control: ['toolhead-card', 'fans-card', 'speed-flow-card', 'canvas-card'],
  files: [
    'files-card',
    'print-queue-card',
    'print-history-card',
    'print-reports-card',
    'timelapse-card',
  ],
  logs: ['event-log-card', 'log-card'],
};

const SECTIONS = Object.keys(SECTION_CARDS) as MobileSection[];

/** Which section a card belongs to. Unknown cards go under Print. Exported for tests. */
export function sectionOfCard(id: string): MobileSection {
  for (const s of SECTIONS) if (SECTION_CARDS[s].includes(id)) return s;
  return 'print';
}

function isMobileSection(v: unknown): v is MobileSection {
  return typeof v === 'string' && (SECTIONS as string[]).includes(v);
}

let current: MobileSection = 'print';

function applySection(section: MobileSection): void {
  current = section;
  const cards = document.querySelectorAll<HTMLElement>(
    '#dashboard-sidebar > .card, #dashboard-main > .card',
  );
  for (const card of cards) {
    card.classList.toggle('msec-hidden', sectionOfCard(card.id) !== section);
  }
  document.body.dataset.mobileSection = section;
  syncActive();
}

/** Highlight the section when the dashboard is showing, else More. */
function syncActive(): void {
  const dashboardShown = !document.getElementById('dashboard')?.classList.contains('hidden');
  const onDashboardTab =
    document.querySelector<HTMLElement>('.main-tab.active')?.dataset.tab === 'dashboard';
  const active = dashboardShown || onDashboardTab ? current : 'more';
  document.querySelectorAll<HTMLElement>('#mobile-nav .mnav-btn').forEach((b) => {
    const on = b.dataset.section === active;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
}

function closeMore(): void {
  document.getElementById('mobile-more')?.classList.add('hidden');
  document.getElementById('mnav-more')?.setAttribute('aria-expanded', 'false');
}

export function initMobileNav(): void {
  const nav = document.getElementById('mobile-nav');
  const more = document.getElementById('mobile-more');
  if (!nav || !more) return;

  const saved = loadUISettings().mobileSection;
  applySection(isMobileSection(saved) ? saved : 'print');

  nav.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('.mnav-btn');
    if (!btn) return;
    const section = btn.dataset.section;
    if (section === 'more') {
      const open = more.classList.toggle('hidden') === false;
      btn.setAttribute('aria-expanded', String(open));
      return;
    }
    if (!isMobileSection(section)) return;
    closeMore();
    switchToTab('dashboard');
    applySection(section);
    saveUISettings({ mobileSection: section });
    window.scrollTo({ top: 0 });
  });

  more.addEventListener('click', (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('[data-tab]');
    if (!item) return;
    closeMore();
    switchToTab(item.dataset.tab as 'tools' | 'settings' | 'debug' | 'help');
    syncActive();
    window.scrollTo({ top: 0 });
  });
  document.addEventListener('click', (e) => {
    if (!more.contains(e.target as Node) && !(e.target as HTMLElement).closest('#mnav-more')) {
      closeMore();
    }
  });

  // Tab changes from elsewhere (header tabs, keyboard shortcuts) move the highlight too.
  const tabs = document.getElementById('main-tabs');
  if (tabs) {
    new MutationObserver(syncActive).observe(tabs, {
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
  }
}
