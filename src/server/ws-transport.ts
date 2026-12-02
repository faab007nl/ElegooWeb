/**
 * WebSocket transport — serves browser clients.
 *
 * Protocol (JSON messages):
 *
 * Server → Client:
 *   { type: "init", sn, attributes, status, canvas, files, ... , serviceStatus }
 *   { type: "response", method, data }     // forwarded from printer api_response
 *   { type: "status", data }               // forwarded from printer api_status (delta)
 *   { type: "raw", direction, topic, data } // MQTT raw log entry
 *   { type: "connection", connected }       // printer connection state
 *   { type: "service_status", ... }         // periodic service health
 *
 * Client → Server:
 *   { type: "command", method, params }     // forwarded to printer api_request
 */

import { isLightOff, lightLocked } from './light-keeper.js';
import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage, Server } from 'http';
import { isAuthorized } from './auth.js';
import type { StateStore, EventLogEntry } from './state-store.js';
import { getCameraHealth } from './rest-api.js';
import type { MqttBridge } from './mqtt-bridge.js';
import type { DiscordIntegration } from './discord.js';
import type { PowerManager } from './power-manager.js';
import type { AIMonitor } from './ai-monitor.js';
import { getLogger } from './logger.js';
import { getBuildInfo } from './build-info.js';

const log = getLogger('WS');

export interface ServiceStatusProvider {
  discord: DiscordIntegration | null;
  aiMonitor: AIMonitor | null;
  /** The Tapo smart plug (power-manager.ts); absent = not wired. */
  power?: PowerManager | null;
}

/**
 * How much chart history an `init` carries. The dashboard's longest chart window is one
 * hour (the 1m/5m/15m/1h buttons) and the browser keeps at most 3600 points per series
 * (chart-store.ts), so anything older is sent only to be thrown away. The full history
 * stays on the server for print reports and persistence.
 *
 * Sending all of it is what broke the dashboard on 2026-12-02: ~88 000 points (a day at
 * 1 sample/s) made `init` 55 MB — over the slow-client limit before it could drain, so
 * every connection was dropped and retried forever.
 */
export const INIT_CHART_WINDOW_MS = 60 * 60_000;

/** The chart points an `init` sends: the last `windowMs`, oldest first. Exported for tests. */
export function recentChartPoints<T extends { t: number }>(
  points: readonly T[],
  now: number,
  windowMs = INIT_CHART_WINDOW_MS,
): T[] {
  const from = now - windowMs;
  // Points are appended in time order: find the first recent one from the end.
  let i = points.length;
  while (i > 0 && points[i - 1].t >= from) i--;
  return points.slice(i);
}

export class WebSocketTransport {
  private wss: WebSocketServer;
  /**
   * Clients still receiving their `init`, with the queue size that is normal for it. Until
   * it drains they are not dropped as "slow" for that backlog — only for growing past it.
   */
  private syncing = new WeakMap<WebSocket, number>();
  private statusInterval: ReturnType<typeof setInterval> | null = null;
  private services: ServiceStatusProvider = { discord: null, aiMonitor: null };
  private startTime = Date.now();

  constructor(
    server: Server,
    private store: StateStore,
    private bridge: MqttBridge,
  ) {
    // Same credential as the page (auth.ts): the session cookie rides on the handshake.
    // SameSite=Lax means a cross-site page's handshake arrives without it and is refused.
    this.wss = new WebSocketServer({
      server,
      path: '/ws',
      verifyClient: ({ req }: { req: IncomingMessage }) => isAuthorized(req),
    });

    this.wss.on('connection', (ws) => {
      log.info(`Client connected (total: ${this.wss.clients.size})`);

      // Send current state snapshot on connect
      this.sendInit(ws);

      ws.on('message', (raw) => {
        this.handleClientMessage(ws, raw.toString());
      });

      ws.on('close', () => {
        log.info(`Client disconnected (total: ${this.wss.clients.size})`);
      });
    });

    // Forward events from state store to all WS clients
    store.on('response', (method: number, data: Record<string, unknown>) => {
      this.broadcast({ type: 'response', method, data });
    });

    store.on('status', (data: Record<string, unknown>) => {
      this.broadcast({ type: 'status', data });
    });

    store.on('raw', (entry: { direction: string; topic: string; data: unknown; ts: number }) => {
      this.broadcast({ type: 'raw', ...entry });
    });

    store.on('chart_data', (point: { t: number; values: Record<string, number> }) => {
      this.broadcast({ type: 'chart_data', ...point });
    });

    store.on('event_log', (entry: EventLogEntry) => {
      this.broadcast({ type: 'event_log', ...entry });
    });

    store.on('layer_time', (entry: { layer: number; duration: number; timestamp: number }) => {
      this.broadcast({ type: 'layer_time', ...entry });
    });

    store.on('layer_clear', () => {
      this.broadcast({ type: 'layer_clear' });
    });

    // The service now talks to a different printer (ELEG-95). Browsers start over rather
    // than try to un-merge the old printer's state from their own.
    store.on('printer_switched', () => {
      this.broadcast({ type: 'printer_switched', printerIp: this.bridge.ip });
    });

    store.on('filament_usage', (usage: unknown[]) => {
      this.broadcast({ type: 'filament_usage', usage });
    });

    store.on(
      'zone_change',
      (data: { from: string; to: string; x: number; y: number; timestamp: number }) => {
        this.broadcast({ type: 'zone_change', ...data });
      },
    );

    store.on(
      'ai_chart_data',
      (point: { t: number; motion: number; scores: Record<string, number> }) => {
        this.broadcast({ type: 'ai_chart_data', ...point });
      },
    );

    bridge.on('connected', () => {
      this.broadcast({ type: 'connection', connected: true, sn: bridge.serialNumber });
      // Re-send full init to all clients after reconnect
      for (const client of this.wss.clients) {
        if (client.readyState === WebSocket.OPEN) {
          this.sendInit(client);
        }
      }
    });

    bridge.on('disconnected', () => {
      this.broadcast({ type: 'connection', connected: false });
    });

    // Broadcast service status every 5 seconds
    this.statusInterval = setInterval(() => {
      this.broadcast({ type: 'service_status', ...this.getServiceStatus() });
    }, 5000);
  }

  /** Provide references to optional services for status reporting */
  setServices(services: ServiceStatusProvider): void {
    this.services = services;
  }

  private getServiceStatus(): Record<string, unknown> {
    // Detailed MQTT state: 'connected' | 'broker_only' | 'disconnected'
    let mqttState = 'disconnected';
    if (this.bridge.isConnected) {
      mqttState = 'connected';
    } else if (this.bridge.brokerConnected) {
      mqttState = 'broker_only';
    }

    return {
      uptime: Math.floor((Date.now() - this.startTime) / 1000),
      // Which build is serving this (ELEG-48). Already on /api/health, but nothing in
      // the browser fetches that, and the UI is where "which build am I looking at?"
      // actually gets asked. Cached per process, so this costs nothing per broadcast.
      build: getBuildInfo(),
      mqtt: mqttState,
      // The coarse `mqtt` above is kept as-is for any existing consumer; `mqttPhase`
      // splits its `broker_only` into awaiting_sn / registering / rejected, which is the
      // distinction a human actually needs (ELEG-59).
      mqttPhase: this.bridge.phase,
      mqttRegisterAttempts: this.bridge.registerAttempts,
      printerSn: this.bridge.serialNumber || null,
      printerIp: this.bridge.ip,
      wsClients: this.wss.clients.size,
      discord: this.services.discord ? this.services.discord.status : 'disabled',
      tapo: this.services.power?.serviceState ?? 'disabled',
      ai: this.services.aiMonitor
        ? this.services.aiMonitor.monitoring
          ? 'monitoring'
          : this.services.aiMonitor.isRunning
            ? 'idle'
            : 'stopped'
        : 'disabled',
      aiConfig: this.services.aiMonitor?.getConfigSummary() ?? null,
      camera: getCameraHealth(),
    };
  }

  private sendInit(ws: WebSocket): void {
    const msg = {
      type: 'init',
      connected: this.bridge.isConnected,
      sn: this.bridge.serialNumber,
      printerIp: this.bridge.ip,
      attributes: this.store.attributes,
      status: this.store.status,
      canvas: this.store.canvas,
      files: this.store.files,
      thumbnail: this.store.thumbnail,
      thumbnailFailed: this.store.thumbnailFailed,
      fileTotalLayers: this.store.fileTotalLayers,
      timelapseList: this.store.timelapseList,
      videoUrl: this.store.videoUrl,
      zones: this.store.zones,
      layerTimes: this.store.layerTimes,
      filamentUsage: this.store.getFilamentUsageArray(),
      chartHistory: recentChartPoints(this.store.getChartHistory(), Date.now()),
      aiChartHistory: recentChartPoints(this.store.getAIChartHistory(), Date.now()),
      eventLog: this.store.getEventLog(),
      serviceStatus: this.getServiceStatus(),
    };
    const json = JSON.stringify(msg);
    this.syncing.set(ws, json.length);
    ws.send(json);
  }

  private handleClientMessage(_ws: WebSocket, raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'command') {
      const method = msg.method as number;
      const params = (msg.params as Record<string, unknown>) ?? {};
      if (typeof method === 'number') {
        // The light stays on while printing — the AI monitor needs it (light-keeper.ts).
        if (isLightOff(method, params) && lightLocked(this.store.status)) return;
        this.bridge.sendCommand(method, params);
      }
    }
  }

  /** Queued bytes above which superseded messages are skipped for a slow client */
  private static readonly MAX_BUFFERED = 1024 * 1024; // 1 MB
  /** Queued bytes above which the client is dropped; it reconnects and resyncs from init */
  private static readonly MAX_BACKLOG = 32 * 1024 * 1024; // 32 MB
  /** Message types the next one supersedes: safe to skip, unlike responses and status deltas */
  private static readonly LOSSY = new Set(['raw', 'chart_data', 'ai_chart_data', 'service_status']);

  broadcast(data: { type: string; [key: string]: unknown }): void {
    const json = JSON.stringify(data);
    const lossy = WebSocketTransport.LOSSY.has(data.type);
    for (const client of this.wss.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      const initBytes = this.syncing.get(client);
      if (initBytes !== undefined && client.bufferedAmount <= WebSocketTransport.MAX_BUFFERED) {
        this.syncing.delete(client); // init delivered
      }
      const limit = WebSocketTransport.MAX_BACKLOG + (this.syncing.get(client) ?? 0);
      if (client.bufferedAmount > limit) {
        log.warn(`Dropping slow client (buffered: ${client.bufferedAmount}), it will resync`);
        client.terminate();
        continue;
      }
      if (lossy && client.bufferedAmount > WebSocketTransport.MAX_BUFFERED) continue;
      client.send(json);
    }
  }

  close(): void {
    if (this.statusInterval) clearInterval(this.statusInterval);
    this.wss.close();
  }
}
