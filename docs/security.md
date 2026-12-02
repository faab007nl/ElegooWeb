# Security and remote access

The service can start prints, heat the nozzle, move the motors and cut the printer's
power. Treat access to it like access to the printer.

## Sign-in

Off by default, so a LAN-only install works without a password. Set `AUTH_PASSWORD`
(and optionally `AUTH_USERNAME`, default `admin`) to turn it on. Then:

- Browsers sign in at `/login` and get a session cookie (`HttpOnly`, `SameSite=Lax`,
  `Secure` over HTTPS), valid for `AUTH_SESSION_DAYS` (30). Changing the password signs
  everyone out.
- Every API, the WebSocket, `/mcp`, the Moonraker port (7125), the OctoPrint and Spoolman
  layers require a credential — a session or an API key.
- Failed logins are rate-limited per client and globally. Behind a proxy or tunnel set
  `TRUST_PROXY=true` so the limit sees real client addresses.
- `GET /api/health` from the server itself stays open for health checks.

**Turn sign-in on before the service is reachable from the internet.**

## API keys

Machines — slicers, scripts, MCP clients — use API keys instead of the login.

Create them in **Settings → API keys & slicers**. A key is shown **once**; the service stores
only its SHA-256 hash (`DATA_DIR/api-keys.json`, mode 600). Each key has a name, a
*last used* time and one of two scopes:

| Scope | Reaches |
| --- | --- |
| **Slicer only** | The Moonraker port (7125), `/octoprint/*`, `/moonraker/*` and `/spoolman/*` — upload and print, and the read-only spool list. Not the dashboard API (power, schedules, settings, shares). |
| **Full access** | Everything a signed-in user can do. |

Use *Slicer only* for slicers and Spooler. Revoking a key takes effect immediately. Keys can
only be created or revoked from a signed-in browser — a key can never mint another key.

`AUTH_API_KEY` from `.env` keeps working as a full-access key.

A key is accepted as:

- `X-Api-Key: <key>`
- `Authorization: Bearer <key>`
- `Authorization: Basic …` with the key as the **password** (any user name) — for clients
  that only take an address, such as Spooler: `https://spooler:<key>@host/spoolman`.

Never paste a key into chat, an issue or a screenshot. If one leaks, revoke it and create a
new one.

## Internet access through Cloudflare Tunnel

The typical setup: the service on the LAN, a Cloudflare Tunnel publishing
`https://<your domain>` → `http://<server>:8088`, sign-in on, `TRUST_PROXY=true`.

What works through the tunnel (port 443 only):

- the dashboard, the WebSocket and the camera;
- OrcaSlicer at `https://<your domain>/octoprint` — see [Slicers](slicers.md);
- Spooler at `https://spooler:<key>@<your domain>/spoolman`.

The Moonraker port (7125) is normally **not** published; use it on the LAN only.

### Cloudflare rules you may need

- **Browser Integrity Check blocks Spooler.** Its Python HTTP client gets HTTP 403 with
  `error code: 1010`. Add a *Configuration Rule*: URI Path *starts with* `/spoolman` →
  *Browser Integrity Check: Off*. The API key still protects the path.
- **Upload limits.** On the free plan a request body may be at most 100 MB, and a request
  that takes longer than about 100 s is cut off. Large uploads may report an error although
  they arrived.
- When something is blocked, **Security → Events** in Cloudflare names the rule that did it.

## Camera share links

**Share** on the camera card creates a public, expiring, read-only link to the live camera —
for a fixed time or until the current print ends. A share link grants only the camera view,
nothing else, and can be revoked at any time.

## Secrets

`PRINTER_PASSWORD`, `TAPO_PASSWORD`, `DISCORD_WEBHOOK_URL`, `AI_VLM_API_KEY` and
`AUTH_*` live only in `.env`. They are never sent to the browser or written to logs.
`.env`, `data/` and local notes are git-ignored.

For the developer view — every surface, what it can do, and the exposure posture — see
[`.agents/security.md`](../.agents/security.md).
