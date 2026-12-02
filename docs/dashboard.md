# The dashboard

The dashboard is one page with tabs: **Dashboard**, **Filament**, **Settings**, **Debug** and
**Help**. Everything updates live over a WebSocket; nothing needs a refresh.

## Header

- **Printer name** and the connection badge (*Connected*, *Connecting…*).
- **Clock** — this device's current time; hover for the date.
- **Power button** (when a Tapo plug is configured) — shows *Off*, *On* or the live power
  draw, e.g. *142 W*. Switching on is immediate; switching off asks first and is refused
  while printing. See [Printer power](smart-plug.md).
- **Service status** — coloured dots with a count (e.g. *5/6*). Click for the details:
  MQTT, Discord, AI, camera, the printer, the Tapo plug, connected browsers, uptime and the
  installed version, plus system information.
- **Sign out** when sign-in is on.

## Print status

The main card shows the file, progress, current and total layer, elapsed and remaining
time, the **finish time**, temperatures (nozzle, bed, chamber) and fans, and the controls:
pause, resume, stop, speed mode, the light, fans and temperatures.

- **The light stays on while printing** — the AI monitor needs it. The light switch is
  disabled during a print, and the service switches the light back on if anything turns it
  off.
- A **banner** appears for a pending scheduled start, an active pause window, or an AI
  budget warning.

## Camera

Live MJPEG from the printer's camera, proxied by the service so many viewers cost the
printer one stream. **Overlay** adds the status as text; **Share** creates a public,
expiring, camera-only link ([Security](security.md#camera-share-links)).

## Charts

Temperatures, fans, extrusion and flow rate, layer times and AI scores. Each chart has
**1m / 5m / 15m / 1h** windows; the browser keeps the last hour. The service keeps a longer
history for print reports.

## Files

The printer's storage (and a USB stick, when inserted), with folders, thumbnails, sort and
filters. Each file shows a **printed** badge (✓ Printed N×, ✗ Failed/Stopped, Printing) from
the print history; the *Printed* filter hides printed files by default.

Per file: **Print**, **Add to queue**, **View in 3D**, **Download**, **Delete**.

## The print dialog

Opened by *Print*. It shows the file's details and filament per colour, and lets you choose:

- the options the printer offers (auto bed levelling, timelapse, …) and which **CANVAS slot**
  feeds each colour — with a warning if a loaded spool has too little filament;
- **Finishes ≈ …** — the expected end time, updated as you change the start;
- **Start at a set time** — up to 2 days ahead, defaulting to the next morning; see
  [Scheduled start](automation.md#scheduled-start);
- the **bed-clear confirmation** for a queued or scheduled job — "The bed is clear — start this
  job", just above the buttons. *Print* without it highlights the box.

## Print queue

A list of jobs to print one after another, with the **start time and finish time** of each
item in the current order, and the total. Every job is started by a person — see
[Print queue](automation.md#print-queue).

## History, reports and timelapses

- **Print History** — the printer's own list of past prints.
- **Print Reports** — the service's report per print: outcome, duration, temperatures,
  fans, layer times, snapshots during the print, filament used and — with a metering plug —
  **energy (kWh) and its cost**. Download as PDF.
- **Timelapse** — the printer's timelapse videos, played in the browser or downloaded.

## G-code preview and the 3D viewer

The **G-code Preview** card draws the current print's toolpaths up to the current layer.
**⛶ Expand** (or *View in 3D* on a file) opens the **3D viewer**: full screen, orbit, pan and
zoom with mouse or touch, a layer slider with single-layer mode, travel moves, and Iso / Top
/ Front / Side views. It downloads the file once and draws only when you move it.

## Other cards

Event log, structured MQTT log, maintenance counters, zone detection (where the toolhead is),
layer-time chart, and the AI panel.

## Settings

A side menu groups the settings (a scrollable row on phones):

| Section | Contents |
| --- | --- |
| General | Theme (auto/light/dark), relative log timestamps |
| Dashboard layout | Which cards are shown, sidebar or main area, order |
| Printer | Pause schedule; printer power (Tapo) automation and electricity price |
| Notifications | Discord: which events, progress step, snapshots, mentions, test message |
| API keys & slicers | Create and revoke API keys; OrcaSlicer and Spooler setup with your address filled in |

## Phones

Below 800 px wide the dashboard switches to a bottom tab bar. List rows (files, queue,
history, reports, timelapses, spools, share links) hide their small buttons: **tap a row**
to get a sheet with the same actions as large buttons.
