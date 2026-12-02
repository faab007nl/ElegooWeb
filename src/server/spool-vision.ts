/**
 * "Add spool from a photo" — reads a spool's label with the configured vision model
 * (the same `AI_VLM_*` settings as the AI print monitor: an OpenAI-compatible API such as
 * Gemini, or Ollama) and returns suggested spool fields for the user to review.
 *
 *   POST /api/spools/recognize   body: the image (image/jpeg|png|webp), ≤ 8 MB
 *        → { suggestion: SpoolSuggestion, model }
 *
 * Nothing is saved here: the browser pre-fills the Add spool form and the user confirms.
 * The photo is sent to the model provider — on Gemini's free tier Google may use it to
 * improve its products — and is not stored by this service.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import sharp from 'sharp';
import type { ServiceConfig } from './config.js';
import { getLogger } from './logger.js';
import { askVisionModel, visionConfigured } from './vision.js';

const log = getLogger('SpoolVision');

const MAX_BYTES = 8 * 1024 * 1024;
const ACCEPTED = new Set(['image/jpeg', 'image/png', 'image/webp']);

export interface SpoolSuggestion {
  name: string;
  brand: string;
  /** Filament type as printed, e.g. "PLA", "PLA+", "PETG", "PLA Silk", "ABS". */
  material: string;
  colorName: string;
  /** #rrggbb best guess of the filament colour. */
  color: string;
  /** Net filament weight in grams (not the spool), e.g. 1000. */
  netWeightG: number | null;
  diameterMm: number | null;
  nozzleTempMin: number | null;
  nozzleTempMax: number | null;
  /** 0..1, the model's own confidence that this is a filament spool label it could read. */
  confidence: number;
  notes: string;
}

const SYSTEM_PROMPT = `You read 3D-printer filament spool labels and boxes from photos.
Reply with ONE JSON object and nothing else, using exactly these keys:
{"is_filament": boolean, "brand": string, "material": string, "product_name": string,
 "color_name": string, "color_hex": string, "net_weight_g": number|null,
 "diameter_mm": number|null, "nozzle_temp_min": number|null, "nozzle_temp_max": number|null,
 "confidence": number, "notes": string}
Rules:
- material: the filament type as a short code, e.g. PLA, PLA+, PLA Silk, PLA Matte, PETG, ABS, ASA, TPU, PA, PC, PLA-CF, PETG-CF.
- color_hex: your best estimate of the filament's colour as #rrggbb, from the label's colour name and the visible filament.
- net_weight_g: the NET filament weight in grams (1 kg = 1000). Not the gross weight.
- Use "" or null for anything you cannot read. Never invent a brand.
- confidence: 0..1 how sure you are the fields are correct.
- notes: at most one short sentence (e.g. "label partly hidden").`;

const USER_PROMPT = 'Read this filament spool / label and fill in the JSON.';

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}
function num(v: unknown, min: number, max: number): number | null {
  const n = typeof v === 'string' ? Number.parseFloat(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max ? n : null;
}

/** Turn the model's reply into a safe suggestion. Exported for tests. */
export function parseSuggestion(content: string): SpoolSuggestion | string {
  const match = content.match(/\{[\s\S]*\}/);
  if (!match) return 'The model did not return a result';
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(match[0]) as Record<string, unknown>;
  } catch {
    return 'The model returned malformed JSON';
  }
  if (raw.is_filament === false) return 'No filament spool or label recognised in the photo';
  const hex = str(raw.color_hex, 9);
  const brand = str(raw.brand, 60);
  const material = str(raw.material, 32) || 'PLA';
  const colorName = str(raw.color_name, 40);
  const product = str(raw.product_name, 80);
  let weight = num(raw.net_weight_g, 50, 10_000);
  // "1" or "1.0" almost always means 1 kg.
  if (weight === null) {
    const kg = num(raw.net_weight_g, 0.05, 10);
    if (kg !== null) weight = Math.round(kg * 1000);
  }
  return {
    name: product || [brand, material, colorName].filter(Boolean).join(' '),
    brand,
    material,
    colorName,
    color: /^#[0-9a-fA-F]{6}$/.test(hex) ? hex.toLowerCase() : '',
    netWeightG: weight,
    diameterMm: num(raw.diameter_mm, 1, 3.5),
    nozzleTempMin: num(raw.nozzle_temp_min, 120, 450),
    nozzleTempMax: num(raw.nozzle_temp_max, 120, 450),
    confidence: num(raw.confidence, 0, 1) ?? 0.5,
    notes: str(raw.notes, 200),
  };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** POST /api/spools/recognize. Returns false when the path is not ours. */
export function handleSpoolVision(
  req: IncomingMessage,
  res: ServerResponse,
  config: ServiceConfig,
): boolean {
  const path = (req.url || '').split('?')[0];
  if (path !== '/api/spools/recognize') return false;
  if (req.method === 'GET') {
    json(res, 200, { available: visionConfigured(config), model: config.aiVlmModel });
    return true;
  }
  if (req.method !== 'POST') {
    json(res, 405, { error: 'Method not allowed' });
    return true;
  }
  if (!visionConfigured(config)) {
    req.resume();
    json(res, 503, { error: 'No vision model configured (AI_VLM_* in .env)' });
    return true;
  }
  const type = String(req.headers['content-type'] || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!ACCEPTED.has(type)) {
    req.resume();
    json(res, 415, { error: 'Send a JPEG, PNG or WebP image' });
    return true;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  let aborted = false;
  req.on('data', (c: Buffer) => {
    if (aborted) return;
    size += c.length;
    if (size > MAX_BYTES) {
      aborted = true;
      json(res, 413, { error: 'Image too large (max 8 MB)' });
      req.resume();
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (aborted) return;
    void (async () => {
      const started = Date.now();
      try {
        // Normalise: upright (EXIF), ≤ 1600 px, JPEG — enough to read a label, small to send.
        const jpeg = await sharp(Buffer.concat(chunks))
          .rotate()
          .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 85 })
          .toBuffer();
        const content = await askVisionModel(jpeg, SYSTEM_PROMPT, USER_PROMPT, config);
        const suggestion = parseSuggestion(content);
        if (typeof suggestion === 'string') {
          log.info(`Spool photo not recognised (${Date.now() - started} ms)`);
          json(res, 422, { error: suggestion });
          return;
        }
        log.info(
          `Spool photo read in ${Date.now() - started} ms: ${suggestion.brand || '?'} ${suggestion.material} (${Math.round(suggestion.confidence * 100)}%)`,
        );
        json(res, 200, { suggestion, model: config.aiVlmModel });
      } catch (err) {
        const msg = (err as Error).message;
        log.warn(`Spool photo failed: ${msg}`);
        json(res, msg.includes('Input buffer') || msg.includes('unsupported image') ? 400 : 502, {
          error: msg.startsWith('Vision model') ? msg : 'Could not read the photo',
        });
      }
    })();
  });
  return true;
}
