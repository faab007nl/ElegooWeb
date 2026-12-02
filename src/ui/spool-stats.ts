/**
 * Filament statistics — the Filament page's Statistics tab.
 *
 * Usage per day / week / month (from the per-print usage history), averages, usage by
 * material, and a donut of the filament on hand by material. Pure aggregation at the top
 * (testable, local time zone), SVG rendering below. Data comes from spools.ts.
 *
 * Chart rules followed (dataviz skill): one series → one hue and no legend; the donut's
 * material colours come from a validated categorical palette in a fixed order assigned
 * by material NAME (so a material keeps its colour as amounts change), more than seven
 * materials fold into "Other", and every slice is also listed with its value, because
 * three of the light-mode hues are below 3:1 against the card.
 */

import { escapeHtml } from './helpers';

export interface StatsSpool {
  id: string;
  name: string;
  material: string;
  netWeightG: number;
  usedG: number;
  archived: boolean;
  /** Spare unopened rolls of the same filament (count as filament on hand). */
  stock?: number;
}

export interface StatsRecord {
  at: number;
  outcome: 'completed' | 'failed';
  entries: { spoolId: string | null; grams: number }[];
}

export type Period = 'day' | 'week' | 'month';

export interface Bucket {
  start: Date;
  label: string;
  long: string;
  grams: number;
  prints: number;
}

const COUNTS: Record<Period, number> = { day: 30, week: 12, month: 12 };

// ── aggregation (exported for tests) ──

export function startOf(period: Period, d: Date): Date {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (period === 'week') x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); // Monday
  if (period === 'month') x.setDate(1);
  return x;
}

function step(period: Period, d: Date, n: number): Date {
  const x = new Date(d);
  if (period === 'day') x.setDate(x.getDate() + n);
  else if (period === 'week') x.setDate(x.getDate() + 7 * n);
  else x.setMonth(x.getMonth() + n);
  return x;
}

const gramsOf = (r: StatsRecord) => r.entries.reduce((a, e) => a + e.grams, 0);

/** The last N days/weeks/months, oldest first, each with grams used and prints. */
export function bucketUsage(history: StatsRecord[], period: Period, now: Date): Bucket[] {
  const n = COUNTS[period];
  const current = startOf(period, now);
  const buckets: Bucket[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const start = step(period, current, -i);
    buckets.push({
      start,
      label:
        period === 'month'
          ? start.toLocaleDateString([], { month: 'short' })
          : start.toLocaleDateString([], { day: 'numeric', month: 'numeric' }),
      long:
        period === 'day'
          ? start.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
          : period === 'week'
            ? `Week of ${start.toLocaleDateString([], { day: 'numeric', month: 'short' })}`
            : start.toLocaleDateString([], { month: 'long', year: 'numeric' }),
      grams: 0,
      prints: 0,
    });
  }
  const first = buckets[0].start.getTime();
  for (const r of history) {
    if (r.at < first) continue;
    const s = startOf(period, new Date(r.at)).getTime();
    const b = buckets.find((x) => x.start.getTime() === s);
    if (!b) continue;
    b.grams += gramsOf(r);
    b.prints++;
  }
  return buckets;
}

export interface Summary {
  today: number;
  week: number;
  month: number;
  /** Average per day over the last 30 days — or since the first record, if later. */
  avgPerDay: number;
  avgPerWeek: number;
  avgPerMonth: number;
  avgPerPrint: number;
  prints30: number;
}

export function summarize(history: StatsRecord[], now: Date): Summary {
  const t = now.getTime();
  const sumSince = (from: number) =>
    history.filter((r) => r.at >= from && r.at <= t).reduce((a, r) => a + gramsOf(r), 0);
  const day = 86_400_000;
  const firstAt = history.length ? Math.min(...history.map((r) => r.at)) : t;
  // Average over the window, or over the time since records began if that is shorter —
  // a week of data should not be averaged over thirty days.
  const avg = (windowDays: number) => {
    const span = Math.max(1, Math.min(windowDays, Math.ceil((t - firstAt) / day)));
    return sumSince(t - span * day) / span;
  };
  const last30 = history.filter((r) => r.at >= t - 30 * day);
  const total30 = last30.reduce((a, r) => a + gramsOf(r), 0);
  return {
    today: sumSince(startOf('day', now).getTime()),
    week: sumSince(startOf('week', now).getTime()),
    month: sumSince(startOf('month', now).getTime()),
    avgPerDay: avg(30),
    avgPerWeek: avg(84) * 7,
    avgPerMonth: avg(365) * 30.44,
    avgPerPrint: last30.length ? total30 / last30.length : 0,
    prints30: last30.length,
  };
}

export interface Slice {
  key: string;
  grams: number;
  spools: number;
  slot: number; // 0-6 palette slot, 7 = Other
}

/** Filament on hand by material, colour slots assigned by material name (stable). */
export function onHandByMaterial(spools: StatsSpool[]): Slice[] {
  const active = spools.filter((s) => !s.archived);
  const byMat = new Map<string, { grams: number; spools: number }>();
  for (const s of active) {
    const left = Math.max(0, s.netWeightG - s.usedG) + (s.stock ?? 0) * s.netWeightG;
    const v = byMat.get(s.material) ?? { grams: 0, spools: 0 };
    v.grams += left;
    v.spools += 1 + (s.stock ?? 0);
    byMat.set(s.material, v);
  }
  const names = [...byMat.keys()].sort((a, b) => a.localeCompare(b));
  // ≤ 8 materials: one slot each. More: the seven largest keep their slot, the rest → Other.
  const keep =
    names.length <= 8
      ? names
      : [...names]
          .sort((a, b) => byMat.get(b)!.grams - byMat.get(a)!.grams)
          .slice(0, 7)
          .sort((a, b) => a.localeCompare(b));
  const slices: Slice[] = keep.map((k, i) => ({ key: k, ...byMat.get(k)!, slot: i }));
  if (names.length > 8) {
    const rest = names.filter((n) => !keep.includes(n));
    slices.push({
      key: `Other (${rest.length})`,
      grams: rest.reduce((a, n) => a + byMat.get(n)!.grams, 0),
      spools: rest.reduce((a, n) => a + byMat.get(n)!.spools, 0),
      slot: 7,
    });
  }
  return slices.filter((x) => x.grams > 0).sort((a, b) => b.grams - a.grams);
}

/** Grams used per material over the last `days`, from the history. */
export function usageByMaterial(
  history: StatsRecord[],
  spools: StatsSpool[],
  days: number,
  now: Date,
): { key: string; grams: number }[] {
  const from = now.getTime() - days * 86_400_000;
  const mat = new Map(spools.map((s) => [s.id, s.material]));
  const out = new Map<string, number>();
  for (const r of history) {
    if (r.at < from) continue;
    for (const e of r.entries) {
      const k = (e.spoolId && mat.get(e.spoolId)) || 'Unassigned';
      out.set(k, (out.get(k) ?? 0) + e.grams);
    }
  }
  return [...out.entries()]
    .map(([key, grams]) => ({ key, grams }))
    .sort((a, b) => b.grams - a.grams);
}

// ── rendering ──

const fmtG = (n: number) =>
  n >= 1000
    ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)} kg`
    : n >= 10
      ? `${Math.round(n)} g`
      : `${n.toFixed(1)} g`;

/** Round the axis maximum up to 1/2/5 × 10^k so gridlines land on readable values. */
function niceMax(v: number): number {
  if (v <= 0) return 10;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

function barChart(buckets: Bucket[], period: Period): string {
  const W = 640;
  const H = 220;
  const padL = 44;
  const padB = 24;
  const padT = 8;
  const plotW = W - padL - 8;
  const plotH = H - padT - padB;
  const max = niceMax(Math.max(...buckets.map((b) => b.grams)));
  const n = buckets.length;
  const slot = plotW / n;
  const bw = Math.max(2, Math.min(28, slot - 2)); // 2px surface gap between bars
  const y = (v: number) => padT + plotH - (v / max) * plotH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  const every = period === 'day' ? 5 : period === 'week' ? 2 : 1;

  const grid = ticks
    .map(
      (t) => `<line x1="${padL}" x2="${W - 8}" y1="${y(t)}" y2="${y(t)}" class="viz-grid"/>
      <text x="${padL - 6}" y="${y(t) + 4}" class="viz-tick" text-anchor="end">${fmtG(t)}</text>`,
    )
    .join('');
  const bars = buckets
    .map((b, i) => {
      const x = padL + i * slot + (slot - bw) / 2;
      const h = Math.max(0, plotH - (y(b.grams) - padT));
      const r = Math.min(4, bw / 2, h);
      const top = padT + plotH - h;
      // Rounded data-end (top), square at the baseline.
      const path =
        h > 0
          ? `M${x},${padT + plotH} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${padT + plotH} Z`
          : '';
      const label =
        i % every === 0 || i === n - 1
          ? `<text x="${x + bw / 2}" y="${H - 6}" class="viz-tick" text-anchor="middle">${escapeHtml(b.label)}</text>`
          : '';
      const tip = `${b.long} · ${fmtG(b.grams)} · ${b.prints} print${b.prints === 1 ? '' : 's'}`;
      // Hit target: the whole column, wider and taller than the mark.
      return `${path ? `<path d="${path}" class="viz-bar"/>` : ''}${label}
        <rect x="${padL + i * slot}" y="${padT}" width="${slot}" height="${plotH}" class="viz-hit" data-tip="${escapeHtml(tip)}"/>`;
    })
    .join('');
  return `<svg class="viz-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Filament used per ${period}">
    ${grid}<line x1="${padL}" x2="${W - 8}" y1="${padT + plotH}" y2="${padT + plotH}" class="viz-axis"/>${bars}</svg>`;
}

function donut(slices: Slice[]): string {
  const total = slices.reduce((a, s) => a + s.grams, 0);
  if (!total) return '<div class="settings-hint">No filament on hand.</div>';
  const R = 80;
  const r = 52;
  const cx = 100;
  const cy = 100;
  let a0 = -Math.PI / 2;
  const arc = (s: Slice) => {
    const frac = s.grams / total;
    const a1 = a0 + frac * Math.PI * 2;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const p = (rad: number, ang: number) =>
      `${cx + rad * Math.cos(ang)},${cy + rad * Math.sin(ang)}`;
    const d =
      frac >= 0.9999
        ? `M${cx - R},${cy} a${R},${R} 0 1,0 ${2 * R},0 a${R},${R} 0 1,0 ${-2 * R},0 M${cx - r},${cy} a${r},${r} 0 1,1 ${2 * r},0 a${r},${r} 0 1,1 ${-2 * r},0`
        : `M${p(R, a0)} A${R},${R} 0 ${large} 1 ${p(R, a1)} L${p(r, a1)} A${r},${r} 0 ${large} 0 ${p(r, a0)} Z`;
    a0 = a1;
    const tip = `${s.key} · ${fmtG(s.grams)} (${Math.round(frac * 100)}%) · ${s.spools} spool${s.spools === 1 ? '' : 's'}`;
    return `<path d="${d}" class="viz-slice" style="fill:var(--viz-${s.slot + 1})" fill-rule="evenodd" data-tip="${escapeHtml(tip)}"/>`;
  };
  const paths = slices.map(arc).join('');
  const legend = slices
    .map(
      (s) => `<li><span class="viz-key" style="background:var(--viz-${s.slot + 1})"></span>
        <span class="viz-legend-name">${escapeHtml(s.key)}</span>
        <span class="viz-legend-val">${fmtG(s.grams)}</span>
        <span class="muted">${Math.round((s.grams / total) * 100)}%</span></li>`,
    )
    .join('');
  return `<div class="viz-donut">
    <svg viewBox="0 0 200 200" role="img" aria-label="Filament on hand by type">${paths}
      <text x="100" y="98" text-anchor="middle" class="viz-center">${fmtG(total)}</text>
      <text x="100" y="118" text-anchor="middle" class="viz-tick">on hand</text></svg>
    <ul class="viz-legend">${legend}</ul></div>`;
}

function tile(value: string, label: string): string {
  return `<div class="spool-stat-tile"><strong>${value}</strong><span>${label}</span></div>`;
}

let period: Period = 'day';
let showTable = false;

/** Render into #spool-stats-view. Call again whenever the data changes. */
export function renderSpoolStats(spools: StatsSpool[], history: StatsRecord[]): void {
  const el = document.getElementById('spool-stats-view');
  if (!el) return;
  const now = new Date();
  const sum = summarize(history, now);
  const buckets = bucketUsage(history, period, now);
  const mats = usageByMaterial(history, spools, 30, now);
  const matMax = Math.max(1, ...mats.map((m) => m.grams));
  const periodName = {
    day: 'Daily · last 30 days',
    week: 'Weekly · last 12 weeks',
    month: 'Monthly · last 12 months',
  }[period];

  el.innerHTML = `
    <div class="spool-stats stats-kpis">
      ${tile(fmtG(sum.today), 'today')}
      ${tile(fmtG(sum.week), 'this week')}
      ${tile(fmtG(sum.month), 'this month')}
      ${tile(fmtG(sum.avgPerDay), 'average per day')}
      ${tile(fmtG(sum.avgPerWeek), 'average per week')}
      ${tile(fmtG(sum.avgPerMonth), 'average per month')}
      ${tile(sum.prints30 ? fmtG(sum.avgPerPrint) : '—', `average per print (${sum.prints30} in 30 days)`)}
    </div>

    <section class="filament-section stats-card">
      <div class="stats-head">
        <h3>Filament used</h3>
        <div class="filament-tabs stats-period" role="group" aria-label="Period">
          ${(['day', 'week', 'month'] as Period[])
            .map(
              (p) =>
                `<button class="filament-tab${p === period ? ' active' : ''}" data-period="${p}" aria-pressed="${p === period}">${{ day: 'Daily', week: 'Weekly', month: 'Monthly' }[p]}</button>`,
            )
            .join('')}
        </div>
      </div>
      <div class="muted stats-sub">${periodName} · ${fmtG(buckets.reduce((a, b) => a + b.grams, 0))} in total</div>
      ${
        history.length
          ? `<div class="viz-wrap">${barChart(buckets, period)}<div class="viz-tip" hidden></div></div>`
          : '<div class="file-empty">No prints recorded yet — usage appears here after the next print.</div>'
      }
      <button class="btn btn-sm btn-ghost stats-table-btn" aria-expanded="${showTable}">${showTable ? 'Hide table' : 'Show as table'}</button>
      ${
        showTable
          ? `<table class="stats-table"><thead><tr><th>Period</th><th>Used</th><th>Prints</th></tr></thead><tbody>${[
              ...buckets,
            ]
              .reverse()
              .map(
                (b) =>
                  `<tr><td>${escapeHtml(b.long)}</td><td>${fmtG(b.grams)}</td><td>${b.prints}</td></tr>`,
              )
              .join('')}</tbody></table>`
          : ''
      }
    </section>

    <div class="stats-grid">
      <section class="filament-section stats-card">
        <h3>Filament left, by type</h3>
        <div class="viz-wrap">${donut(onHandByMaterial(spools))}<div class="viz-tip" hidden></div></div>
      </section>
      <section class="filament-section stats-card">
        <h3>Used by type · last 30 days</h3>
        ${
          mats.length
            ? `<ul class="stats-bars">${mats
                .map(
                  (m) => `<li><span class="stats-bar-name">${escapeHtml(m.key)}</span>
                  <span class="stats-bar-track"><span style="width:${(m.grams / matMax) * 100}%"></span></span>
                  <span class="stats-bar-val">${fmtG(m.grams)}</span></li>`,
                )
                .join('')}</ul>`
            : '<div class="file-empty">Nothing printed in the last 30 days.</div>'
        }
      </section>
    </div>`;

  el.querySelectorAll<HTMLElement>('[data-period]').forEach((b) =>
    b.addEventListener('click', () => {
      period = b.dataset.period as Period;
      renderSpoolStats(spools, history);
    }),
  );
  el.querySelector('.stats-table-btn')?.addEventListener('click', () => {
    showTable = !showTable;
    renderSpoolStats(spools, history);
  });
  // Hover tooltips: one per chart, positioned at the pointer.
  el.querySelectorAll<HTMLElement>('.viz-wrap').forEach((wrap) => {
    const tip = wrap.querySelector('.viz-tip') as HTMLElement;
    wrap.addEventListener('pointermove', (e) => {
      const t = (e.target as Element).closest('[data-tip]') as HTMLElement | null;
      if (!t) {
        tip.hidden = true;
        return;
      }
      const box = wrap.getBoundingClientRect();
      tip.textContent = t.dataset.tip ?? '';
      tip.hidden = false;
      const x = Math.min(
        box.width - tip.offsetWidth - 4,
        Math.max(4, e.clientX - box.left - tip.offsetWidth / 2),
      );
      tip.style.left = `${x}px`;
      tip.style.top = `${Math.max(0, e.clientY - box.top - tip.offsetHeight - 12)}px`;
    });
    wrap.addEventListener('pointerleave', () => {
      tip.hidden = true;
    });
  });
}
