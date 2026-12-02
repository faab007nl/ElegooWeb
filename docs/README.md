# ElegooWeb documentation

ElegooWeb is a self-hosted dashboard and service for the **Elegoo Centauri Carbon 2 (CC2)**.
One small Node service keeps a single connection to the printer and serves a web
dashboard, a REST/WebSocket API, Moonraker and OctoPrint compatibility for slicers, a
Spoolman-compatible spool API, an MCP server for AI assistants, Discord notifications,
AI print monitoring and smart-plug power control.

The [project README](../README.md) covers installation and the full list of environment
variables. These pages explain how each part works and how to use it.

## Getting started

- [Installation and first run](getting-started.md) — install on a Linux server, Docker, or for development; the minimum `.env`; updating.
- [Security and remote access](security.md) — sign-in, API keys and their scopes, putting the service on the internet behind Cloudflare.

## Using it

- [The dashboard](dashboard.md) — header, print status, camera, charts, files, print dialog, history, reports, timelapses, G-code preview and the 3D viewer; phones.
- [Filament and spools](filament.md) — the spool inventory, colour names, CANVAS slots, QR labels, refills and stock, usage statistics.
- [Printing automation](automation.md) — print queue, scheduled start with the camera bed check, pause schedule, light keeper.
- [Printer power (Tapo smart plug)](smart-plug.md) — the power button, auto-off after a print, switching around the schedule, energy per print.
- [AI print monitoring](ai-monitor.md) — the vision model, the daily budget, alerts.
- [Discord notifications](notifications.md) — what is sent and how to set it up.

## Connecting other software

- [Slicers: OrcaSlicer and Spooler](slicers.md) — upload and print from OrcaSlicer, the Device tab, your spools inside OrcaSlicer.
- [API reference](api.md) — REST endpoints, WebSocket messages, the Spoolman, Moonraker and OctoPrint layers.
- [MCP server](../MCP.md) — the `/mcp` endpoint for AI assistants.

## When something is wrong

- [Troubleshooting](troubleshooting.md) — the dashboard does not connect, the plug does not answer, a slicer gets 401/403, and more.

## For contributors

[`AGENTS.md`](../AGENTS.md) holds the project conventions (TypeScript, the two tsconfigs,
`pnpm gates`, the "never command the live printer to test" rule) and links to the
deep-dives in [`.agents/`](../.agents/): architecture, deployment, testing, security and MCP.
