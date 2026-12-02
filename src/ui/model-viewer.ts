/**
 * Large 3D model viewer — a full-screen, interactive view of a G-code file's toolpaths.
 *
 * Opened from the Files list (🧊 on a .gcode row) and from the G-code Preview card's
 * Expand button. Drag to orbit, right-drag / two-finger drag to pan, wheel / pinch to
 * zoom (OrbitControls, from gcode-preview). A layer range slider cuts the model down to
 * any height, with a single-layer mode, travel moves and camera presets.
 *
 * The file comes from the same download proxy as the card (`/api/files/download`, served
 * from the server's gcode cache when it has it). It never sends anything to the printer.
 *
 * Like the card, the library's own 60 fps animate loop is stopped and frames are drawn
 * on demand — on orbit, on a control change, on resize — so an open viewer costs
 * nothing while you are not touching it.
 */

import { WebGLPreview } from 'gcode-preview';
import { chartPalette } from './chart-palette';
import { createFocusTrap } from './focus-trap';
import { BUILD_VOLUME, buildExtrusionColors, previewSnapshot } from './gcode-preview';
import { escapeHtml } from './helpers';
import { toast } from './toast';

export interface ModelViewerOptions {
  /** Storage the file lives on: `local` or `u-disk`. */
  source?: string;
  /** Filament colours by tool (from the file detail, 1046), if known. */
  colorMap?: Array<{ t: number; color: string }>;
  /** Printer layer to cut the view at on open (e.g. the current print layer). */
  layer?: number;
}

interface Internals {
  animationFrameId?: number;
  animate: () => void;
}

let open: { close: () => void } | null = null;

const shortName = (p: string) => p.split('/').pop() || p;

/** Download with a progress callback (fraction 0..1, or null when the size is unknown). */
async function download(url: string, onProgress: (f: number | null) => void, signal: AbortSignal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(total ? got / total : null);
  }
  const all = new Uint8Array(got);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  return new TextDecoder().decode(all);
}

export function openModelViewer(filename: string, opts: ModelViewerOptions = {}): void {
  open?.close();
  const source = opts.source ?? 'local';

  const root = document.createElement('div');
  root.className = 'model-viewer';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', `3D view of ${shortName(filename)}`);
  root.innerHTML = `
    <div class="mv-head">
      <div class="mv-title" title="${escapeHtml(filename)}">🧊 ${escapeHtml(shortName(filename))}</div>
      <div class="mv-head-actions">
        <button type="button" class="btn btn-sm btn-ghost" data-mv="fullscreen" title="Full screen">⛶</button>
        <button type="button" class="btn btn-sm btn-ghost mv-close" data-mv="close" aria-label="Close">✕</button>
      </div>
    </div>
    <div class="mv-stage">
      <canvas class="mv-canvas"></canvas>
      <div class="mv-status" role="status">Downloading…</div>
      <div class="mv-views" role="group" aria-label="Camera">
        <button type="button" class="btn btn-sm btn-ghost" data-view="iso">Iso</button>
        <button type="button" class="btn btn-sm btn-ghost" data-view="top">Top</button>
        <button type="button" class="btn btn-sm btn-ghost" data-view="front">Front</button>
        <button type="button" class="btn btn-sm btn-ghost" data-view="side">Side</button>
      </div>
      <div class="mv-hint">Drag to rotate · right-drag or two fingers to pan · scroll or pinch to zoom</div>
    </div>
    <div class="mv-controls" hidden>
      <label class="mv-layer">
        <span>Layer <b class="mv-layer-num">–</b> / <span class="mv-layer-total">–</span></span>
        <input type="range" class="mv-slider" min="1" max="1" value="1" aria-label="Show up to layer">
      </label>
      <div class="mv-toggles">
        <button type="button" class="btn btn-sm btn-ghost" data-step="-1" aria-label="Previous layer">◀</button>
        <button type="button" class="btn btn-sm btn-ghost" data-step="1" aria-label="Next layer">▶</button>
        <label class="print-dialog-checkbox"><input type="checkbox" class="mv-single"><span>Single layer</span></label>
        <label class="print-dialog-checkbox"><input type="checkbox" class="mv-travel"><span>Travel moves</span></label>
      </div>
    </div>`;
  document.body.appendChild(root);

  const q = <T extends Element>(sel: string) => root.querySelector(sel) as T;
  const canvas = q<HTMLCanvasElement>('.mv-canvas');
  const status = q<HTMLElement>('.mv-status');
  const controls = q<HTMLElement>('.mv-controls');
  const slider = q<HTMLInputElement>('.mv-slider');
  const layerNum = q<HTMLElement>('.mv-layer-num');
  const layerTotal = q<HTMLElement>('.mv-layer-total');
  const single = q<HTMLInputElement>('.mv-single');
  const travel = q<HTMLInputElement>('.mv-travel');

  const abort = new AbortController();
  let preview: WebGLPreview | null = null;
  let frame = 0;
  let rebuild = false;

  const draw = (full = false) => {
    rebuild ||= full;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!preview) return;
      if (rebuild) preview.render();
      else preview.renderer.render(preview.scene, preview.camera);
      rebuild = false;
    });
  };

  const resize = () => {
    if (!preview) return;
    preview.resize();
    draw();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);

  const release = createFocusTrap(root, { onEscape: () => close() });

  function close(): void {
    abort.abort();
    ro.disconnect();
    if (frame) cancelAnimationFrame(frame);
    try {
      preview?.dispose();
    } catch {
      /* already gone */
    }
    preview = null;
    if (document.fullscreenElement === root) void document.exitFullscreen().catch(() => {});
    root.remove();
    release();
    open = null;
  }
  open = { close };

  root.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-mv]')?.dataset.mv;
    if (act === 'close') close();
    if (act === 'fullscreen') {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      else void root.requestFullscreen?.().catch(() => {});
    }
    const view = t.closest<HTMLElement>('[data-view]')?.dataset.view;
    if (view) setView(view);
    const step = t.closest<HTMLElement>('[data-step]')?.dataset.step;
    if (step) {
      slider.value = String(
        Math.min(Number(slider.max), Math.max(1, Number(slider.value) + Number(step))),
      );
      applyLayer();
    }
  });

  /** Camera presets around the bed centre. three.js is Y-up: gcode Z is the scene's Y. */
  function setView(view: string): void {
    if (!preview) return;
    const t = preview.controls.target;
    const d = 330;
    const pos: Record<string, [number, number, number]> = {
      iso: [t.x + d * 0.6, t.y + d * 0.75, t.z + d * 0.6],
      top: [t.x, t.y + d * 1.2, t.z + 0.01],
      front: [t.x, t.y + 40, t.z + d],
      side: [t.x + d, t.y + 40, t.z],
    };
    const p = pos[view];
    if (!p) return;
    preview.camera.position.set(...p);
    preview.camera.lookAt(t);
    preview.controls.update();
    draw();
  }

  function applyLayer(): void {
    if (!preview) return;
    const n = Number(slider.value);
    layerNum.textContent = String(n);
    preview.singleLayerMode = single.checked;
    // gcode-preview counts the preamble as layer 0, so printer layer N is preview N+1.
    preview.endLayer = n + 1;
    draw(true);
  }

  slider.addEventListener('input', applyLayer);
  single.addEventListener('change', applyLayer);
  travel.addEventListener('change', () => {
    if (!preview) return;
    preview.renderTravel = travel.checked;
    draw(true);
  });

  // ── load ──
  const url = `/api/files/download?file=${encodeURIComponent(filename)}&source=${encodeURIComponent(source)}`;
  void (async () => {
    try {
      const gcode = await download(
        url,
        (f) => {
          status.textContent = f == null ? 'Downloading…' : `Downloading… ${Math.round(f * 100)}%`;
        },
        abort.signal,
      );
      if (abort.signal.aborted) return;
      status.textContent = 'Building the 3D view…';
      await new Promise((r) => setTimeout(r, 30)); // let the status paint
      const pal = chartPalette();
      preview = new WebGLPreview({
        canvas,
        backgroundColor: pal.gcodeBg,
        extrusionColor: opts.colorMap?.length
          ? buildExtrusionColors(opts.colorMap)
          : pal.gcodeExtrusion,
        topLayerColor: pal.gcodeTopLayer,
        travelColor: pal.gcodeTravel,
        buildVolume: BUILD_VOLUME,
        lineWidth: 2,
        renderExtrusion: true,
        renderTravel: false,
        renderTubes: false,
        initialCameraPosition: [200, 350, 200],
      });
      await preview.processGCode(gcode);
      if (abort.signal.aborted) return;
      // On-demand rendering (see the header): stop the library's rAF loop.
      const internals = preview as unknown as Internals;
      if (internals.animationFrameId != null) cancelAnimationFrame(internals.animationFrameId);
      internals.animate = () => {};
      preview.controls.addEventListener('change', () => draw());

      const total = Math.max(1, preview.countLayers - 1);
      slider.max = String(total);
      layerTotal.textContent = String(total);
      slider.value = String(opts.layer && opts.layer > 0 ? Math.min(opts.layer, total) : total);
      controls.hidden = false;
      status.textContent = '';
      status.hidden = true;
      resize();
      setView('iso');
      applyLayer();
    } catch (err) {
      if (abort.signal.aborted) return;
      status.textContent = `Could not load the model: ${(err as Error).message}`;
      status.classList.add('mv-error');
    }
  })();

  q<HTMLButtonElement>('.mv-close').focus();
}

/** The G-code Preview card's Expand button: the same file, at the same layer, but big. */
export function bindModelViewerExpand(): void {
  document.getElementById('btn-gcode-expand')?.addEventListener('click', () => {
    const snap = previewSnapshot();
    if (!snap.file) {
      toast('No G-code loaded in the preview yet', 'info');
      return;
    }
    openModelViewer(snap.file, { colorMap: snap.colorMap, layer: snap.layer || undefined });
  });
}
