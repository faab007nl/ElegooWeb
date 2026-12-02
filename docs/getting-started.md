# Installation and first run

## What you need

- An **Elegoo Centauri Carbon 2** on your network, with a fixed IP address (a DHCP
  reservation in your router). *LAN Only* mode works.
- The printer's **access code** (shown on the printer under network settings). It is the
  MQTT password the service logs in with.
- A small always-on Linux machine — a Raspberry Pi 4, a VM or an LXC container is enough
  (2 cores, 2 GB RAM). It must be able to reach the printer on ports 1883 (MQTT), 80
  (files) and 8080 (camera).
- **Node.js 22.13 or newer** and **pnpm 11** for a bare-metal install, or Docker.

## Install on a Linux server (systemd)

```bash
git clone https://github.com/faab007nl/ElegooWeb.git
cd ElegooWeb
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 bash contrib/install.sh
```

The installer builds the dashboard, installs the service into `/opt/elegooweb`, creates
`/opt/elegooweb/.env` (mode 600) on the first run and starts the `elegooweb` systemd
unit. Run the same command again to update: it keeps `.env` and `data/`.

Then edit the configuration and restart:

```bash
sudo nano /opt/elegooweb/.env
sudo systemctl restart elegooweb
journalctl -u elegooweb -f
```

## Install with Docker

See [Docker in the README](../README.md#docker): `docker run` or Docker Compose with
[`docker-compose.example.yml`](../docker-compose.example.yml). Mount a volume on `/app/data`
so spools, reports and settings survive an update.

## Minimum configuration

```dotenv
PRINTER_IP=192.0.2.40          # your printer's address
PRINTER_PASSWORD=<access code>
```

Everything else is optional. The useful next steps:

| Want | Set | Read |
| --- | --- | --- |
| A login on the dashboard (needed before exposing it) | `AUTH_PASSWORD` (and `AUTH_USERNAME`) | [Security](security.md) |
| Discord messages | `DISCORD_WEBHOOK_URL` | [Notifications](notifications.md) |
| AI failure detection | `AI_ENABLED`, `AI_VLM_*` | [AI monitor](ai-monitor.md) |
| Power control and energy per print | `TAPO_IP`, `TAPO_EMAIL`, `TAPO_PASSWORD` | [Smart plug](smart-plug.md) |

The complete list, with defaults, is the
[environment variable table](../README.md#environment-variables).

## First run

Open `http://<server>:8088`. The header shows the connection state; the **service status**
badge (the coloured dots) lists MQTT, Discord, AI, camera, the printer and the plug. When
MQTT says *connected* the dashboard fills in.

If it stays on *connecting*, see [Troubleshooting](troubleshooting.md#the-dashboard-does-not-connect).

## Where things are stored

Everything the service writes is under `DATA_DIR` (`/opt/elegooweb/data` for the systemd
install): spools, print reports and their snapshots, the G-code cache, schedules, power
settings, API keys (hashed), Discord preferences and the chart history. Back up that
directory and `.env`; nothing else holds state.

## Development

```bash
pnpm install
cp .env.example .env     # set PRINTER_IP
pnpm dev                 # vite on :5173 + the service on :8088
pnpm gates               # lint, both typechecks, dead code, build and tests — what CI runs
```

Read [`AGENTS.md`](../AGENTS.md) first. The one rule that matters most: **never command
the live printer (or switch the smart plug) to test a change** — reads only.
