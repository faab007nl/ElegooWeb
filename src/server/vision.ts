/**
 * One question to the configured vision model (`AI_VLM_*`: an OpenAI-compatible API such
 * as Gemini, or Ollama) about one JPEG. Shared by "add spool from a photo"
 * (spool-vision.ts) and the bed check before a scheduled start (bed-check.ts). The AI
 * print monitor has its own older copy in ai-monitor.ts.
 */

import type { ServiceConfig } from './config.js';
import { noteVisionRequest, noteVisionStatus, visionAllowed } from './vision-budget.js';

/** Whether a vision model is configured at all. */
export function visionConfigured(config: ServiceConfig): boolean {
  return (
    !!config.aiVlmModel &&
    !!config.aiVlmBaseUrl &&
    (config.aiVlmProvider === 'ollama' || !!config.aiVlmApiKey)
  );
}

/** Ask, return the model's text reply (expected to contain JSON). Throws on API errors. */
export async function askVisionModel(
  jpeg: Buffer,
  systemPrompt: string,
  userPrompt: string,
  config: ServiceConfig,
): Promise<string> {
  if (!visionAllowed(config)) {
    throw new Error('the daily vision-model limit is reached (resets at midnight Pacific time)');
  }
  const base64 = jpeg.toString('base64');
  const isOllama = config.aiVlmProvider === 'ollama';
  const body = isOllama
    ? {
        model: config.aiVlmModel,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt, images: [base64] },
        ],
        stream: false,
        format: 'json',
        options: { temperature: 0.1 },
      }
    : {
        model: config.aiVlmModel,
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: [
              { type: 'text', text: userPrompt },
              // `high`: small details (label text, a thin first layer) need resolution.
              {
                type: 'image_url',
                image_url: { url: `data:image/jpeg;base64,${base64}`, detail: 'high' },
              },
            ],
          },
        ],
        // Room for models that think before answering (Gemini 3.x) — 500 was cut short.
        max_tokens: 2000,
        temperature: 0.1,
      };
  const endpoint = isOllama
    ? `${config.aiVlmBaseUrl}/api/chat`
    : `${config.aiVlmBaseUrl}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.aiVlmApiKey) headers.Authorization = `Bearer ${config.aiVlmApiKey}`;

  noteVisionRequest(config);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(isOllama ? 120_000 : 45_000),
  });
  noteVisionStatus(config, res.status);
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`Vision model returned ${res.status}${text ? `: ${text}` : ''}`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  if (isOllama) return ((data.message as { content?: string } | undefined)?.content ?? '').trim();
  const choices = data.choices as Array<{ message?: { content?: string } }> | undefined;
  return (choices?.[0]?.message?.content ?? '').trim();
}
