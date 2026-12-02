/**
 * Discord notifications — plugs into the shared StateStore, like the Telegram integration.
 *
 * Outbound only, through a channel webhook (DISCORD_WEBHOOK_URL): no bot account, no
 * gateway connection, and therefore no inbound commands. It sends the same events Telegram
 * does, as colour-coded embeds, with a camera snapshot where Telegram attaches one. Print
 * progress is a single message edited in place, so a long print does not flood the channel.
 *
 * No own MQTT connection and no printer commands — it only reads events.
 */

import type { StateStore, PrintEvent } from './state-store.js';
import type { ServiceConfig } from './config.js';
import type { AIAlert, BudgetWarning } from './ai-monitor.js';
import { getSnapshot } from './rest-api.js';
import { CRITICAL_EXCEPTIONS } from '../types.js';
import { classifyOtaTransition, otaPhaseName } from './ota-status.js';
import { getLogger } from './logger.js';
import type { SpoolAlert } from './spool-manager.js';
import type { ScheduleEvent } from './print-schedule.js';
import type { StartEvent } from './scheduled-start.js';
import type { PowerEvent } from './power-manager.js';
import { discordSettingsPath } from './data-paths.js';
import {
  type DiscordNotificationKey,
  type DiscordSettings,
  type DiscordSettingsTarget,
  loadDiscordSettings,
  normaliseDiscordSettings,
  saveDiscordSettings,
} from './discord-settings.js';

const log = getLogger('Discord');

const COLOR = {
  info: 0x5b8cff,
  success: 0x34d399,
  warning: 0xfbbf24,
  danger: 0xf87171,
  neutral: 0x8a93a3,
} as const;

/** Discord message flag: deliver without a push notification. */
const SUPPRESS_NOTIFICATIONS = 1 << 12;

export interface DiscordEmbed {
  title: string;
  description?: string;
  color: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  image?: { url: string };
  /** Makes the title a link. */
  url?: string;
  footer?: { text: string };
  timestamp?: string;
}

export interface DiscordMessage {
  embed: DiscordEmbed;
  /** Urgent messages get DISCORD_MENTION prepended, so they can ping someone. */
  urgent: boolean;
}

/**
 * Escape Discord markdown in printer-supplied text such as filenames, and break any "@" so
 * a file called "@everyone.gcode" cannot ping anyone.
 */
function esc(text: string): string {
  return text.replace(/([\\*_~`|>#[\]()-])/g, '\\$1').replace(/@/g, '@\u200b');
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/**
 * Map a print event to a Discord embed, or null when the event is not sent. Exported so
 * the wording and the which-events-notify decision can be tested without a webhook.
 */
export function formatDiscordEvent(event: PrintEvent): DiscordMessage | null {
  switch (event.type) {
    case 'connected':
      return {
        embed: {
          title: '🟢 Connected to printer',
          description: `SN \`${event.sn}\``,
          color: COLOR.success,
        },
        urgent: false,
      };
    case 'disconnected':
      return { embed: { title: '🔴 Printer disconnected', color: COLOR.danger }, urgent: true };
    case 'print_started':
      return {
        embed: {
          title: '🚀 Print started',
          description: `📄 ${esc(event.filename)}`,
          color: COLOR.info,
        },
        urgent: false,
      };
    case 'print_completed':
      return {
        embed: {
          title: '✅ Print completed',
          description: `📄 ${esc(event.filename)}`,
          color: COLOR.success,
          fields: [{ name: 'Duration', value: formatDuration(event.duration), inline: true }],
        },
        urgent: true,
      };
    case 'print_failed':
      return {
        embed: {
          title: '❌ Print failed or stopped',
          description: `📄 ${esc(event.filename)}\n💬 ${esc(event.reason)}`,
          color: COLOR.danger,
        },
        urgent: true,
      };
    case 'print_progress': {
      const eta = new Date(Date.now() + event.remaining * 1000);
      const layer = event.totalLayers ? `${event.layer} / ${event.totalLayers}` : `${event.layer}`;
      return {
        embed: {
          title: `📊 Printing — ${event.progress}%`,
          description: `📄 ${esc(event.filename)}`,
          color: COLOR.info,
          fields: [
            { name: 'Layer', value: layer, inline: true },
            { name: 'Remaining', value: formatDuration(event.remaining), inline: true },
            // Discord renders <t:…> in the reader's own time zone.
            { name: 'ETA', value: `<t:${Math.floor(eta.getTime() / 1000)}:t>`, inline: true },
          ],
          footer: { text: 'Updates in place' },
          timestamp: new Date().toISOString(),
        },
        urgent: false,
      };
    }
    case 'error': {
      const hasCritical = event.codes.some((c) => CRITICAL_EXCEPTIONS.has(c));
      const lines = event.names.map((name, i) => {
        const code = event.codes[i];
        return `${CRITICAL_EXCEPTIONS.has(code) ? '🚨' : '⚠️'} ${esc(name)} (${code})`;
      });
      return {
        embed: {
          title: hasCritical ? '🚨 Printer error' : '⚠️ Printer warning',
          description: lines.join('\n'),
          color: hasCritical ? COLOR.danger : COLOR.warning,
        },
        urgent: hasCritical,
      };
    }
    case 'filament_runout':
      return {
        embed: {
          title: '🧵 Filament runout',
          description: 'The printer is paused — load new filament to continue.',
          color: COLOR.warning,
        },
        urgent: true,
      };
    case 'first_layer_complete':
      return {
        embed: {
          title: '🥇 First layer complete',
          description: `📄 ${esc(event.filename)}`,
          color: COLOR.success,
          fields: [{ name: 'Layer time', value: formatDuration(event.durationSec), inline: true }],
        },
        urgent: false,
      };
    case 'sub_status_change':
      return formatOtaTransition(event);
    default:
      return null;
  }
}

/** Firmware-update progress: once on the way in and once on the way out, like Telegram. */
function formatOtaTransition(
  event: Extract<PrintEvent, { type: 'sub_status_change' }>,
): DiscordMessage | null {
  switch (classifyOtaTransition(event.fromCode, event.toCode)) {
    case 'entered':
      return {
        embed: {
          title: '⚠️ Firmware update in progress — do not power off the printer',
          description: `Phase: ${esc(otaPhaseName(event.toCode))}`,
          color: COLOR.warning,
        },
        urgent: true,
      };
    case 'completed':
      return {
        embed: {
          title: '✅ Firmware update complete',
          description: 'The printer will restart on its own.',
          color: COLOR.success,
        },
        urgent: false,
      };
    case 'failed':
      return {
        embed: {
          title: '❌ Firmware update failed',
          description: `Last phase: ${esc(otaPhaseName(event.fromCode))}`,
          color: COLOR.danger,
        },
        urgent: true,
      };
    case 'ended':
      return {
        embed: {
          title: 'ℹ️ Firmware update ended',
          description: `The printer now reports: ${esc(event.to)}`,
          color: COLOR.neutral,
        },
        urgent: false,
      };
    default:
      return null;
  }
}

/** Embed for an AI monitor alert. Exported for tests. */
export function formatDiscordAIAlert(alert: AIAlert): DiscordMessage {
  const icon = alert.status === 'critical' ? '🚨' : '⚠️';
  const issues = alert.issues
    .map((i) => `${icon} ${esc(i.type)} (${Math.round(i.confidence * 100)}%)`)
    .join('\n');
  return {
    embed: {
      title: '🤖 AI print alert',
      description: issues || `${icon} ${esc(alert.description.slice(0, 300))}`,
      color: alert.status === 'critical' ? COLOR.danger : COLOR.warning,
      footer: { text: `Consecutive warnings: ${alert.consecutiveWarnings}` },
      timestamp: new Date(alert.timestamp).toISOString(),
    },
    urgent: true,
  };
}

const SNAPSHOT_EVENTS: PrintEvent['type'][] = [
  'print_started',
  'print_completed',
  'print_failed',
  'print_progress',
  'first_layer_complete',
];

/**
 * A webhook has no connection to watch, so "healthy" means: configured, and the last
 * delivery (if any) succeeded. `ready` = nothing sent yet since startup.
 */
export type DiscordStatus = 'ready' | 'ok' | 'error';

/** Which user-facing switch governs a print event. null = never sent. */
export function notificationKeyFor(type: PrintEvent['type']): DiscordNotificationKey | null {
  switch (type) {
    case 'connected':
    case 'disconnected':
      return 'connection';
    case 'sub_status_change':
      return 'firmware';
    case 'print_started':
    case 'print_completed':
    case 'print_failed':
    case 'print_progress':
    case 'first_layer_complete':
    case 'filament_runout':
    case 'error':
      return type;
    default:
      return null;
  }
}

export class DiscordIntegration implements DiscordSettingsTarget {
  private liveMessageId: string | null = null;
  private lastDelivery: 'ok' | 'error' | null = null;
  private prefs: DiscordSettings;
  /** Last progress % actually posted, for `progressStep` (the store emits more often). */
  private lastPostedProgress = -1;
  private eventQueue: Promise<void> = Promise.resolve();

  constructor(
    store: StateStore,
    private config: ServiceConfig,
  ) {
    this.prefs = loadDiscordSettings(discordSettingsPath(), config.progressInterval);
    // Serialised, so the live progress message is never edited and replaced concurrently.
    store.on('print_event', (event: PrintEvent) => {
      this.eventQueue = this.eventQueue
        .then(() => this.handleEvent(event))
        .catch((err) => {
          log.error(`Unhandled error in event handler: ${(err as Error).message}`);
        });
    });
    // A different printer: its progress must start a message of its own.
    store.on('printer_switched', () => {
      this.liveMessageId = null;
    });
  }

  start(): void {
    log.info('Discord notifications enabled (webhook)');
  }

  get settings(): DiscordSettings {
    return this.prefs;
  }

  /** Apply a partial update from the Settings tab and persist it. */
  updateSettings(partial: unknown): DiscordSettings {
    const next = normaliseDiscordSettings(partial, this.prefs);
    saveDiscordSettings(discordSettingsPath(), next);
    this.prefs = next;
    log.info('Notification settings updated');
    return next;
  }

  /** Pause schedule actions (print-schedule.ts). */
  async sendPowerEvent(event: PowerEvent): Promise<void> {
    if (!this.prefs.events.power) return;
    const title =
      event.kind === 'off'
        ? '🔌 Printer switched off'
        : event.kind === 'on'
          ? '🔌 Printer switched on'
          : event.kind === 'skipped'
            ? '🔌 Printer left on'
            : '⚠️ Smart plug problem';
    try {
      await this.send(
        {
          embed: {
            title,
            description: esc(event.message),
            color: event.kind === 'failed' ? COLOR.warning : COLOR.info,
          },
          urgent: event.kind === 'failed',
        },
        null,
      );
    } catch (err) {
      log.error(`Power event failed: ${(err as Error).message}`);
    }
  }

  async sendScheduleEvent(event: ScheduleEvent | StartEvent): Promise<void> {
    if (!this.prefs.events.schedule) return;
    const startTitles: Partial<Record<string, string>> = {
      'start-scheduled': '⏰ Print scheduled to start',
      'start-sent': '▶️ Scheduled print starting',
      'start-cancelled': '⏹️ Scheduled start cancelled',
      'start-failed': '⚠️ Scheduled start failed',
    };
    const title =
      startTitles[event.kind] ??
      (event.kind === 'paused'
        ? '🌙 Print paused by schedule'
        : event.kind === 'resumed'
          ? '☀️ Print resumed'
          : event.kind === 'failed'
            ? '⚠️ Pause schedule problem'
            : event.kind === 'skipped'
              ? '⏭️ Scheduled pause skipped'
              : '⏳ Pause window — print left running');
    try {
      await this.send(
        {
          embed: {
            title,
            description: esc(event.message),
            color:
              event.kind === 'failed' ||
              event.kind === 'start-failed' ||
              event.kind === 'start-cancelled'
                ? COLOR.warning
                : COLOR.info,
          },
          urgent:
            event.kind === 'failed' || event.kind === 'start-failed' || event.kind === 'start-sent',
        },
        null,
      );
    } catch (err) {
      log.error(`Schedule event failed: ${(err as Error).message}`);
    }
  }

  /** Spool low / empty / not enough for this print (spool-manager.ts). */
  async sendSpoolAlert(alert: SpoolAlert): Promise<void> {
    if (!this.prefs.events.spool) return;
    const name = alert.spool
      ? `${esc(alert.spool.name)} (${esc(alert.spool.material)})`
      : 'the AMS';
    const g = (n: number) => `${Math.round(n)} g`;
    const msg: DiscordMessage =
      alert.kind === 'insufficient'
        ? {
            embed: {
              title: '⚠️ Not enough filament for this print',
              description: `This print needs about **${g(alert.neededG ?? 0)}**, but ${name} has **${g(alert.remainingG)}** left.`,
              color: COLOR.warning,
            },
            urgent: true,
          }
        : alert.kind === 'empty'
          ? {
              embed: {
                title: '🧵 Spool empty',
                description: `${name} has run out.`,
                color: COLOR.danger,
              },
              urgent: true,
            }
          : {
              embed: {
                title: '🧵 Spool running low',
                description: `${name}: **${g(alert.remainingG)}** left.`,
                color: COLOR.warning,
              },
              urgent: false,
            };
    // A shop link on the spool: the title links to it, plus a stock note.
    const sp = alert.spool;
    if (sp?.buyUrl && alert.kind !== 'insufficient') {
      msg.embed.url = sp.buyUrl;
      msg.embed.fields = [
        {
          name: 'In stock',
          value:
            sp.stock > 0
              ? `${sp.stock} more roll${sp.stock === 1 ? '' : 's'}`
              : 'none — time to buy more',
          inline: true,
        },
        { name: 'Buy more', value: `[Open shop](${sp.buyUrl})`, inline: true },
      ];
    }
    try {
      await this.send(msg, null);
    } catch (err) {
      log.error(`Spool alert failed: ${(err as Error).message}`);
    }
  }

  /** Settings tab "Send test". Throws so the route can report the failure. */
  async sendTest(): Promise<void> {
    const photo =
      this.prefs.snapshots && this.config.cameraEnabled ? await getSnapshot(this.config) : null;
    await this.send(
      {
        embed: {
          title: '🔔 Test notification',
          description: 'Discord notifications from elegoo-web are working.',
          color: COLOR.info,
        },
        urgent: false,
      },
      photo,
    );
  }

  get status(): DiscordStatus {
    return this.lastDelivery ?? 'ready';
  }

  /** "AI detection might not be available during this print" (ai-monitor.ts checkBudget). */
  async sendAIBudgetWarning(w: BudgetWarning): Promise<void> {
    if (!this.prefs.events.ai_alert || !w.message) return;
    try {
      await this.send(
        {
          embed: {
            title: w.level === 'ok' ? '🤖 AI detection available again' : '🤖 AI detection limited',
            description: esc(w.message),
            color: w.level === 'ok' ? COLOR.success : COLOR.warning,
          },
          urgent: false,
        },
        null,
      );
    } catch (err) {
      log.warn(`Budget warning not sent: ${(err as Error).message}`);
    }
  }

  async sendAIAlert(alert: AIAlert): Promise<void> {
    if (!this.prefs.events.ai_alert) return;
    try {
      const photo =
        this.prefs.snapshots && this.config.cameraEnabled ? await getSnapshot(this.config) : null;
      await this.send(formatDiscordAIAlert(alert), photo);
    } catch (err) {
      log.error(`AI alert failed: ${(err as Error).message}`);
    }
  }

  private async handleEvent(event: PrintEvent): Promise<void> {
    const msg = formatDiscordEvent(event);
    if (!msg) return;
    const key = notificationKeyFor(event.type);
    if (!key || !this.prefs.events[key]) return;
    if (event.type === 'print_started') this.lastPostedProgress = -1;
    if (event.type === 'print_progress') {
      // The store emits every PROGRESS_INTERVAL %; post only every `progressStep` %.
      const step = this.prefs.progressStep;
      const bucket = Math.floor(event.progress / step) * step;
      if (bucket <= this.lastPostedProgress) return;
      this.lastPostedProgress = bucket;
    }
    if (event.type === 'print_started' && event.resumed) {
      log.info('Skipping print_started — reconnected to an active print');
      return;
    }

    try {
      const photo =
        this.prefs.snapshots && this.config.cameraEnabled && SNAPSHOT_EVENTS.includes(event.type)
          ? await getSnapshot(this.config)
          : null;

      if (event.type === 'print_progress') {
        if (this.liveMessageId && (await this.edit(this.liveMessageId, msg, photo))) return;
        this.liveMessageId = await this.send(msg, photo, { silent: true });
        return;
      }

      const id = await this.send(msg, photo);
      if (event.type === 'print_started') this.liveMessageId = null;
      if (event.type === 'print_completed' || event.type === 'print_failed') {
        this.liveMessageId = null;
      }
      log.info(`Sent ${event.type} (${id ?? 'no id'})`);
    } catch (err) {
      log.error(`Failed to send ${event.type}: ${(err as Error).message}`);
    }
  }

  private payload(msg: DiscordMessage, photo: Buffer | null, silent: boolean) {
    const embed: DiscordEmbed = { ...msg.embed };
    if (photo) embed.image = { url: 'attachment://snapshot.jpg' };
    const mention =
      msg.urgent && this.prefs.mentionUrgent && this.config.discordMention
        ? this.config.discordMention
        : '';
    return {
      username: 'Centauri Carbon 2',
      content: mention,
      embeds: [embed],
      // Pings are only possible when DISCORD_MENTION is set; printer text is escaped above.
      allowed_mentions: { parse: (mention ? ['everyone', 'users', 'roles'] : []) as string[] },
      ...(silent ? { flags: SUPPRESS_NOTIFICATIONS } : {}),
      ...(photo ? { attachments: [{ id: 0, filename: 'snapshot.jpg' }] } : { attachments: [] }),
    };
  }

  private body(
    json: object,
    photo: Buffer | null,
  ): { body: string | FormData; headers: Record<string, string> } {
    if (!photo) {
      return { body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } };
    }
    const form = new FormData();
    form.append('payload_json', JSON.stringify(json));
    form.append(
      'files[0]',
      new Blob([new Uint8Array(photo)], { type: 'image/jpeg' }),
      'snapshot.jpg',
    );
    return { body: form, headers: {} };
  }

  /** Post a new message; returns its id. */
  private async send(
    msg: DiscordMessage,
    photo: Buffer | null,
    opts: { silent?: boolean } = {},
  ): Promise<string | null> {
    const json = this.payload(msg, photo, !!opts.silent);
    if (!photo) delete (json as { attachments?: unknown }).attachments;
    const res = await this.request(
      'POST',
      `${this.config.discordWebhookUrl}?wait=true`,
      json,
      photo,
    );
    const data = (await res.json()) as { id?: string };
    return data.id ?? null;
  }

  /** Edit an earlier message in place; false if it is gone and a new one is needed. */
  private async edit(id: string, msg: DiscordMessage, photo: Buffer | null): Promise<boolean> {
    try {
      const json = this.payload(msg, photo, false);
      delete (json as { flags?: number }).flags;
      await this.request('PATCH', `${this.config.discordWebhookUrl}/messages/${id}`, json, photo);
      return true;
    } catch (err) {
      log.warn(`Editing progress message failed, sending a new one: ${(err as Error).message}`);
      this.liveMessageId = null;
      return false;
    }
  }

  /** One request with a single retry on rate limiting. Never logs the webhook URL. */
  private async request(
    method: 'POST' | 'PATCH',
    url: string,
    json: object,
    photo: Buffer | null,
  ): Promise<Response> {
    try {
      const res = await this.attempt(method, url, json, photo);
      this.lastDelivery = 'ok';
      return res;
    } catch (err) {
      this.lastDelivery = 'error';
      throw err;
    }
  }

  private async attempt(
    method: 'POST' | 'PATCH',
    url: string,
    json: object,
    photo: Buffer | null,
  ): Promise<Response> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const { body, headers } = this.body(json, photo);
      const res = await fetch(url, { method, body, headers, signal: AbortSignal.timeout(20_000) });
      if (res.status === 429 && attempt === 0) {
        const retry = Number(((await res.json()) as { retry_after?: number }).retry_after ?? 1);
        await new Promise((r) => setTimeout(r, Math.min(10, retry) * 1000 + 100));
        continue;
      }
      if (!res.ok) {
        const text = (await res.text()).slice(0, 200);
        throw new Error(`Discord ${method} returned ${res.status}: ${text}`);
      }
      return res;
    }
    throw new Error('Discord rate limit persisted');
  }
}
