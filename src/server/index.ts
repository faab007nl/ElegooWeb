/**
 * Elegoo CC2 Service — single MQTT connection shared by all consumers.
 *
 * Architecture:
 *   Printer MQTT ←→ MqttBridge (singleton) ←→ StateStore
 *                                               ↓
 *                            ┌──────────────────┼──────────────────┐
 *                            WebSocket        REST/Camera      Discord
 *                           (browsers)        (snapshots)       (webhook)
 */

import { createServer } from 'http';
import { loadConfig } from './config.js';
import { MqttBridge } from './mqtt-bridge.js';
import { StateStore } from './state-store.js';
import { WebSocketTransport } from './ws-transport.js';
import { createRestRouter, precacheGcode, resetCameraForPrinterSwitch } from './rest-api.js';
import { handleMcpRequest } from './mcp-server.js';
import { createOctoPrintRouter, isOctoPrintUpload } from './octoprint-compat.js';
import { createMoonrakerRouter } from './moonraker-compat.js';
import { MoonrakerServer } from './moonraker-server.js';
import { DiscordIntegration } from './discord.js';
import { handleDiscordSettingsRequest } from './discord-settings.js';
import { initAuth, handleAuthRoute, gateRequest, isSessionOrOpen, setApiKeyStore } from './auth.js';
import { ApiKeyStore } from './api-keys.js';
import { handleSpoolmanApi } from './spoolman-api.js';
import { ShareLinks } from './share-links.js';
import { SpoolManager, type SpoolAlert, type AmsEvent } from './spool-manager.js';
import { handleSpoolVision } from './spool-vision.js';
import { PrintSchedule, type ScheduleEvent } from './print-schedule.js';
import { ScheduledStart, type StartEvent } from './scheduled-start.js';
import { checkBedClear } from './bed-check.js';
import { StatePersistence } from './state-persistence.js';
import { LightKeeper } from './light-keeper.js';
import { AIMonitor, type AIAlert, type BudgetWarning } from './ai-monitor.js';
import { PrintReportCollector } from './print-report-collector.js';
import { getBuildInfo } from './build-info.js';
import { applyCors, corsHeaders } from './cors.js';
import { initLogger, getLogger } from './logger.js';
import {
  connectionPresetsPath,
  initDataPaths,
  printQueueFile,
  authSecretPath,
  shareLinksPath,
  spoolsPath,
  scheduleFile,
  scheduledStartFile,
  powerSettingsPath,
  apiKeysPath,
} from './data-paths.js';
import { PowerManager, type PowerEvent } from './power-manager.js';
import { TapoPlug } from './tapo.js';
import { PrintQueue } from './print-queue.js';
import { readCachedSn, writeCachedSn } from './sn-cache.js';
import {
  ConnectionPresets,
  handlePresetsRequest,
  type PresetsRouteDeps,
  type ResolvedPreset,
} from './connection-presets.js';

const config = loadConfig();
initLogger(config.dataDir);
// Beside initLogger on purpose: both exist so DATA_DIR is honoured from one place, and
// keeping them adjacent is what stops the next path from drifting back to cwd (ELEG-70).
initDataPaths(config.dataDir);
initAuth(config.auth, authSecretPath());
// Named API keys from Settings → API keys (OrcaSlicer etc.), alongside AUTH_API_KEY.
const apiKeys = new ApiKeyStore(apiKeysPath());
setApiKeyStore(apiKeys);
const log = getLogger('Service');

// Read the deploy stamp here so it is in the startup banner and in the process cache
// before the first /api/health request arrives.
const build = getBuildInfo();

// --- MQTT Bridge (singleton connection to printer) ---
// A remembered SN turns "wait for the printer to say something" into "register now".
// Without it a restart can hang in broker_only indefinitely (ELEG-60).
//
// Which printer that is comes from the connection presets (ELEG-95): PRINTER_IP unless a
// saved preset was made active. Still one bridge — switching retargets it.
const presets = new ConnectionPresets(
  {
    ip: config.printerIp,
    password: config.printerPassword,
    sn: config.printerSn || readCachedSn(config.dataDir),
    cameraUrl: config.cameraUrl,
    onSnLearned: (sn) => writeCachedSn(config.dataDir, sn),
  },
  connectionPresetsPath(),
);
const envPrinterIp = config.printerIp;
/** Everything that reads the printer's address from `config` follows the active preset. */
function applyActivePrinter(p: ResolvedPreset): void {
  config.printerIp = p.ip;
  config.printerPassword = p.password;
  config.cameraUrl = presets.cameraUrlFor(p);
}
const activePrinter = presets.active();
applyActivePrinter(activePrinter);
const knownSn = activePrinter.sn;
const bridge = new MqttBridge(activePrinter.ip, activePrinter.password, knownSn, (sn) =>
  presets.rememberSn(activePrinter.id, sn),
);

log.info('🖨  Elegoo CC2 Service');
log.info(
  `Build:   ${build.describe ?? build.shortCommit ?? 'unstamped (not an installed deploy?)'}`,
);
log.info(
  `Printer: ${config.printerIp}${knownSn ? ` (SN ${knownSn}${config.printerSn ? ', from PRINTER_SN' : ', cached'})` : ' (SN not yet known)'}`,
);
log.info(`Service: http://${config.bindAddress}:${config.servicePort}`);
log.info(`Camera:  ${config.cameraEnabled ? config.cameraUrl : 'disabled'}`);
log.info(`Data:    ${config.dataDir}`);
if (config.discordEnabled) {
  log.info(`Discord:  enabled (progress every ${config.progressInterval}%)`);
}
if (config.aiEnabled) {
  log.info(
    `AI:       enabled (VLM: ${config.aiVlmEnabled ? config.aiVlmModel : 'off'}, Local: ${config.aiLocalEnabled ? 'on' : 'off'})`,
  );
}
log.info(`Moonraker: http://${config.bindAddress}:${config.moonrakerPort}`);
const tapoConfigured = !!(config.tapoHost && config.tapoEmail && config.tapoPassword);
log.info(
  `Power:    ${tapoConfigured ? `Tapo smart plug at ${config.tapoHost}` : config.tapoHost ? 'TAPO_IP set but TAPO_EMAIL / TAPO_PASSWORD missing — disabled' : 'no smart plug'}`,
);
if (config.auth.enabled) {
  log.info(
    `Auth:     enabled (user ${config.auth.username}, API key ${config.auth.apiKey ? 'set' : 'not set'}, sessions ${config.auth.sessionDays}d)`,
  );
} else {
  log.warn(
    'Auth:     DISABLED — anyone who can reach this port can control the printer. Set AUTH_PASSWORD.',
  );
}

// --- State Store (shared state for all consumers) ---
const store = new StateStore(bridge, config.progressInterval);
// Every feature subscribes to print events (queue, schedule, spools, power, reports, …);
// more than Node's default of 10 listeners is by design, not a leak.
store.setMaxListeners(30);

// --- Print Queue (ELEG-35) — holds the list; every start is a human's explicit request ---
const printQueue = new PrintQueue(store, bridge, printQueueFile());

// Pre-download gcode to cache when a print starts so the preview
// can be served from cache instead of hitting the busy printer
store.on('print_event', (event: { type: string; filename?: string }) => {
  if (event.type === 'print_started' && event.filename) {
    precacheGcode(event.filename, config);
  }
});

// --- State Persistence ---
const persistence = new StatePersistence(store, config.dataDir, {
  current: () => presets.active().ip,
  legacy: envPrinterIp,
});

// --- Discord webhook notifications (optional) ---
let discord: DiscordIntegration | null = null;
if (config.discordEnabled) {
  discord = new DiscordIntegration(store, config);
}

// --- AI Monitor (optional, created early so REST API can reference it) ---
let aiMonitor: AIMonitor | null = null;
if (config.aiEnabled) {
  aiMonitor = new AIMonitor(store, config);
}

// --- Camera share links (public, expiring, read-only) ---
const shareLinks = new ShareLinks(store, config, shareLinksPath());

// --- Spool inventory + usage (never commands the printer) ---
const spoolManager = new SpoolManager(store, spoolsPath());

// --- Light stays on while printing (the AI monitor needs it) ---
new LightKeeper(store, bridge);

// --- Pause schedule (opt-in; pauses and auto-resumes prints in set hours) ---
const printSchedule = new PrintSchedule(store, bridge, scheduleFile());
store.on('print_event', () => printSchedule.nudge());
// --- Scheduled start (opt-in per print; starts a print at a set time — see its rules) ---
const scheduledStart = new ScheduledStart(
  store,
  bridge,
  scheduledStartFile(),
  (t) => printSchedule.isPauseAt(t),
  (t) => printSchedule.formatWhen(t),
  () => checkBedClear(config, store, bridge),
);

// --- Printer power via a Tapo smart plug (opt-in automation; see power-manager.ts) ---
const powerManager = new PowerManager(
  tapoConfigured ? new TapoPlug(config.tapoHost, config.tapoEmail, config.tapoPassword) : null,
  store,
  bridge,
  powerSettingsPath(),
  (t) => printSchedule.windowsAround(t),
  () => scheduledStart.status().pending?.at ?? null,
);

// --- Print Report Collector ---
const reportCollector = new PrintReportCollector(store, config);
reportCollector.setEnergySource((from, to) => powerManager.energyBetween(from, to));

// --- Connection presets over REST (ELEG-95) — deliberately not /mcp or the compat layers ---
const presetsDeps: PresetsRouteDeps = {
  presets,
  bridge,
  store,
  writable: config.connectionPresetsApi,
  afterSwitch: (p) => {
    applyActivePrinter(p);
    resetCameraForPrinterSwitch(config);
    // The queue's items, active job and hold all describe the printer that was active
    // when they were made — none of that carries over to the new one (ELEG-107).
    printQueue.resetForPrinterSwitch();
    void persistence.saveNow();
  },
};

// --- HTTP Server ---
const restHandler = createRestRouter(
  store,
  config,
  aiMonitor,
  reportCollector,
  bridge,
  (req, res) => handlePresetsRequest(req, res, presetsDeps),
  printQueue,
  (req, res) => handleDiscordSettingsRequest(req, res, discord),
  (req, res) => shareLinks.handleApi(req, res),
  (req, res) => handleSpoolVision(req, res, config) || spoolManager.handleApi(req, res),
  (req, res) =>
    printSchedule.handleApi(req, res) ||
    scheduledStart.handleApi(req, res) ||
    powerManager.handleApi(req, res),
);
const octoPrintHandler = createOctoPrintRouter(store, bridge, config);
const moonrakerHandler = createMoonrakerRouter(store, bridge, config);
const moonrakerServer = new MoonrakerServer(store, bridge, config);
const httpServer = createServer((req, res) => {
  // Share links are public by design (a token in the URL) and grant only the camera view.
  if (shareLinks.handlePublic(req, res)) return;
  // Authentication (auth.ts): the login routes, then the gate for everything else.
  if (handleAuthRoute(req, res)) return;
  if (!gateRequest(req, res)) return;
  // Key management: a signed-in browser only — a key may not mint or revoke keys.
  if (apiKeys.handleApi(req, res, isSessionOrOpen(req))) return;
  // Read-only Spoolman API over the Filament tab, for OrcaSlicer's Spooler plugin.
  if (handleSpoolmanApi(req, res, () => spoolManager.snapshot())) return;
  const url = req.url || '';
  if (url === '/mcp' || url.startsWith('/mcp?')) {
    // CORS for MCP endpoint — same-origin unless CORS_ALLOWED_ORIGINS says otherwise
    applyCors(
      res,
      corsHeaders(
        config.corsPolicy,
        req.headers.origin,
        'GET, POST, DELETE, OPTIONS',
        'Content-Type, mcp-session-id',
        'mcp-session-id',
      ),
    );
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    handleMcpRequest(req, res, store, bridge).catch((err) => {
      log.error('MCP request error:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      }
    });
    return;
  }

  // OctoPrint compatibility API
  if (url === '/octoprint' || url.startsWith('/octoprint/') || url.startsWith('/octoprint?')) {
    applyCors(
      res,
      corsHeaders(
        config.corsPolicy,
        req.headers.origin,
        'GET, POST, OPTIONS',
        'Content-Type, X-Api-Key, Authorization',
      ),
    );
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    // Uploads ("Upload" / "Upload and print" from OrcaSlicer with the host set to
    // https://<domain>/octoprint) share the Moonraker port's upload code, so a slicer
    // works through the tunnel on 443 without opening 7125.
    if (req.method === 'POST' && isOctoPrintUpload(url)) {
      moonrakerServer.handleOctoPrintUpload(req, res);
      return;
    }
    if (octoPrintHandler(req, res)) return;
  }

  // Moonraker compatibility API
  if (url === '/moonraker' || url.startsWith('/moonraker/') || url.startsWith('/moonraker?')) {
    applyCors(
      res,
      corsHeaders(
        config.corsPolicy,
        req.headers.origin,
        'GET, POST, DELETE, OPTIONS',
        'Content-Type, Authorization',
      ),
    );
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (moonrakerHandler(req, res)) return;
  }

  restHandler(req, res);
});

// --- WebSocket Transport (for browser clients) ---
const wsTransport = new WebSocketTransport(httpServer, store, bridge);

// Provide service references for status panel
wsTransport.setServices({ discord, aiMonitor, power: powerManager });

// Spool changes and alerts go to every browser; alerts also to Discord.
spoolManager.on('change', (snapshot: unknown) => {
  wsTransport.broadcast({ type: 'spools', data: snapshot });
});
printSchedule.on('change', () => {
  wsTransport.broadcast({ type: 'schedule', status: printSchedule.status() });
});
scheduledStart.on('change', () => {
  wsTransport.broadcast({ type: 'scheduled_start', status: scheduledStart.status() });
});
scheduledStart.on('event', (event: StartEvent) => {
  wsTransport.broadcast({ type: 'schedule_event', ...event });
  discord?.sendScheduleEvent(event);
});
const broadcastPower = () =>
  wsTransport.broadcast({ type: 'power', status: powerManager.status() });
powerManager.on('change', broadcastPower);
powerManager.on('power', broadcastPower);
powerManager.on('event', (event: PowerEvent) => {
  wsTransport.broadcast({ type: 'power_event', ...event });
  discord?.sendPowerEvent(event);
});
printSchedule.on('event', (event: ScheduleEvent) => {
  wsTransport.broadcast({ type: 'schedule_event', ...event });
  discord?.sendScheduleEvent(event);
});

spoolManager.on('ams', (event: AmsEvent) => {
  wsTransport.broadcast({ type: 'spool_ams', ...event });
});
spoolManager.on('alert', (alert: SpoolAlert) => {
  wsTransport.broadcast({ type: 'spool_alert', ...alert });
  discord?.sendSpoolAlert(alert);
});

// Push print queue changes to browsers rather than having the card poll.
printQueue.on('change', (queue: unknown) => {
  wsTransport.broadcast({ type: 'print_queue', queue });
});

// Forward AI events to WS clients
if (aiMonitor) {
  aiMonitor.on('analysis', (analysis: Record<string, unknown>) => {
    wsTransport.broadcast({ type: 'ai_analysis', ...analysis });
  });

  aiMonitor.on('budget_warning', (w: BudgetWarning) => {
    wsTransport.broadcast({ type: 'ai_budget', ...w });
    discord?.sendAIBudgetWarning(w);
  });
  aiMonitor.on('alert', (alert: AIAlert) => {
    wsTransport.broadcast({ type: 'ai_alert', ...alert });
    discord?.sendAIAlert(alert);
  });

  aiMonitor.on(
    'ai_chart_data',
    (data: { t: number; motion: number; scores: Record<string, number> }) => {
      store.pushAIChartData(data);
    },
  );
}

// --- Startup ---
async function start(): Promise<void> {
  // Restore persisted state before connecting
  await persistence.load();
  persistence.start();

  // Restore the print queue. Loading never starts a job.
  printQueue.load();

  // Initialize report collector
  await reportCollector.init();

  // Start MQTT connection
  bridge.connect();

  // Start HTTP + WebSocket server
  httpServer.listen(config.servicePort, config.bindAddress, () => {
    log.info(`Listening on :${config.servicePort}`);
  });

  // Start dedicated Moonraker compat server
  moonrakerServer.start();

  discord?.start();
  powerManager.start();

  // Start AI monitor if configured
  if (aiMonitor) {
    await aiMonitor.start();
  }
}

// Graceful shutdown
function shutdown(): void {
  log.info('Shutting down...');
  aiMonitor?.stop();
  shareLinks.stop();
  spoolManager.stop();
  printSchedule.stop();
  scheduledStart.stop();
  persistence.stop();
  powerManager.stop();
  apiKeys.stop();
  moonrakerServer.stop();
  wsTransport.close();
  bridge.disconnect();
  httpServer.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start().catch((err) => {
  log.error('Fatal:', err);
  process.exit(1);
});
