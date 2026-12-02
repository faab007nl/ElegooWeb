# API reference

All endpoints are on the service port (8088) unless noted. With sign-in on, every request
needs a session cookie or an API key ([Security](security.md#api-keys)). Requests and
responses are JSON unless noted.

**Writes that move the printer — starting prints, temperatures, motion, the plug — are real
commands to a physical machine.**

## Service

| Method | Path | |
| --- | --- | --- |
| GET | `/api/health` | Health, MQTT phase, printer serial, build stamp (open from localhost) |
| GET | `/api/status` | The printer's current state |
| GET | `/api/metrics` | Structured metrics |
| GET | `/api/metrics/prometheus` | Prometheus text format |
| GET | `/api/auth/status` | `{ enabled, authenticated, username }` |

## Camera

| Method | Path | |
| --- | --- | --- |
| GET | `/api/snapshot` | JPEG snapshot |
| GET | `/api/stream` | MJPEG stream (one upstream, shared) |
| GET | `/api/stream/overlay` | MJPEG with a status overlay |
| GET / POST | `/api/shares` | List share links / create `{ label?, durationSec? \| untilPrintEnds: true }` → `{ share, token }` |
| POST | `/api/shares/:id/revoke` | End a share link |

## Files and reports

| Method | Path | |
| --- | --- | --- |
| GET | `/api/files/download?file=…&source=local` | Download a file from the printer (cached) |
| POST | `/api/files/upload` | Upload to the printer |
| GET | `/api/timelapse/video?url=…[&download=1]` | Stream or download a timelapse |
| GET | `/api/reports` | Print reports (id, file, outcome, times, duration, energy) |
| GET | `/api/reports/:id` | One report (JSON); `/api/reports/:id/pdf` as PDF |

## Print queue

| Method | Path | |
| --- | --- | --- |
| GET | `/api/queue` | The queue |
| POST | `/api/queue/items` | Add `{ filename, source?, printTimeSec? }` |
| DELETE | `/api/queue/items/:id` | Remove |
| POST | `/api/queue/items/:id/move` | Reorder `{ index }` |
| POST | `/api/queue/clear` | Empty the waiting list |
| POST | `/api/queue/resume` | Release a hold (never starts a job) |
| POST | `/api/queue/start-next` | Start the head `{ id, bedCleared: true, config? }` |

## Schedules

| Method | Path | |
| --- | --- | --- |
| GET / POST | `/api/schedule` | Pause schedule `{ config, status }` / save (partial) |
| POST | `/api/schedule/skip`, `/api/schedule/unskip` | Skip the current or next window once / undo |
| GET / POST | `/api/scheduled-start` | Pending start / schedule `{ filename, source, config, at, bedCleared: true }` |
| POST | `/api/scheduled-start/cancel` | Cancel it |

## Printer power

| Method | Path | |
| --- | --- | --- |
| GET | `/api/power` | `{ configured, plug: { reachable, on, watts, model, … }, settings, pending, last }` |
| POST | `/api/power` | Switch `{ on, force? }` — off is refused while printing (409) |
| POST | `/api/power/settings` | `{ autoOffAfterPrint, delayMin, followSchedule, marginMin, maxNozzleC, pricePerKwh }` (partial) |

## Spools

| Method | Path | |
| --- | --- | --- |
| GET | `/api/spools` | `{ spools, colors, assignments, history, currentPrint }` |
| GET | `/api/spools/history` | All usage records |
| POST | `/api/spools` | Create (`quantity` for several) |
| POST | `/api/spools/:id` | Update fields |
| POST | `/api/spools/:id/{weigh,remaining,archive,delete,refill,merge}` | Actions |
| POST | `/api/spools/assign` | `{ trayKey, spoolId \| null }` |
| POST | `/api/spools/recognize` | A label photo (image body) → suggested fields |

## Settings and keys

| Method | Path | |
| --- | --- | --- |
| GET / POST | `/api/config/discord` | Discord preferences; `POST /api/config/discord/test` |
| GET / POST / DELETE | `/api/config/ai-labels` | Local AI labels |
| GET | `/api/keys` | API keys (no secrets) — signed-in browser only |
| POST | `/api/keys` | Create `{ name, scope: "slicer" \| "full" }` → `{ key, entry }` (key shown once) |
| DELETE | `/api/keys/:id` | Revoke |
| GET / POST / DELETE | `/api/printers…` | Saved printer connections (when `CONNECTION_PRESETS_API=true`) |

## WebSocket `/ws`

The dashboard's live channel. On connect the service sends `init` (state, files, the last hour
of chart history, event log, service status); afterwards:

`status`, `connection`, `response`, `raw`, `chart_data`, `layer_time`, `layer_clear`,
`filament_usage`, `zone_change`, `event_log`, `service_status`, `printer_switched`,
`ai_analysis`, `ai_alert`, `ai_budget`, `ai_chart_data`, `spools`, `spool_alert`, `spool_ams`,
`print_queue`, `schedule`, `schedule_event`, `scheduled_start`, `power`, `power_event`.

Clients send `{ "type": "command", "method": <number>, "params": {…} }` to send a printer
command through the service's single MQTT connection.

## Compatibility layers

| Surface | Where | For |
| --- | --- | --- |
| OctoPrint API | `/octoprint/api/*` (8088), `/api/*` (7125) | Slicers' OctoPrint host type: version, job, files, **upload** (`POST …/api/files/local`) |
| Moonraker API + WebSocket | `/moonraker/*` (8088), root of port 7125 | Mainsail, Fluidd, KlipperScreen, slicers |
| Spoolman API (read-only) | `/spoolman/api/v1/*` | Spooler and other Spoolman clients: `info`, `health`, `spool`, `filament`, `vendor`, `location`, `field` |
| MCP | `/mcp` | AI assistants — see [MCP.md](../MCP.md) |
