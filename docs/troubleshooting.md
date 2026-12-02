# Troubleshooting

Start with the log:

```bash
journalctl -u elegooweb -n 100 --no-pager        # systemd install
docker logs elegoo-web --tail 100                # Docker
curl -s http://localhost:8088/api/health          # from the server itself
```

## The dashboard does not connect

**`/api/health` says `mqtt: connected` but the dashboard keeps reconnecting.** Look for
`Dropping slow client` in the log. A browser that cannot keep up is dropped and reconnects;
in current versions the first message is small (one hour of chart history) and a browser is
never dropped while it is still loading, so this should not loop. Update if you see it.

**`mqtt` is `disconnected`:**

- Is the printer on? With a smart plug, check the power button / service status.
- Can the server reach it? `ping <printer>`; ports 1883 (MQTT), 80 and 8080 must be
  reachable. Different subnets need routing between them.
- `PRINTER_IP` and `PRINTER_PASSWORD` (the access code) in `.env`.

**`mqttPhase` is `rejected — too many clients`:** the printer accepts only a few MQTT
clients. Close other apps connected to it (Elegoo's app, Spooler's printer link, another
dashboard) — the service must be the one connection.

## The smart plug

| Symptom | Cause |
| --- | --- |
| *Plug ?* / `unreachable: EHOSTUNREACH` | Wrong `TAPO_IP`, or the plug is off Wi-Fi. Check the address in the Tapo app (plug → ⚙ → Device Info) and give it a DHCP reservation. |
| `handshake refused (HTTP 403)` | **Third-Party Compatibility** is off: Tapo app → Me → Tapo Lab. |
| `the plug rejected the login` | `TAPO_EMAIL` / `TAPO_PASSWORD` are not the TP-Link account the plug belongs to. |
| `…may use the newer TPAP protocol` | The plug only speaks TPAP; turn on Third-Party Compatibility. |
| Power button: *Not switching off: a print is running* | By design — see [Printer power](smart-plug.md#the-power-button). |
| No energy in reports | The plug has no meter (P100), or no price set for the cost. |

## Slicers

| Symptom | Cause |
| --- | --- |
| OrcaSlicer *Test*: 401 | No key, a wrong or revoked key, or a *Slicer only* key used on a non-slicer path. |
| Spooler: HTTP 403, Cloudflare `error code: 1010` | Cloudflare's Browser Integrity Check blocks Spooler — turn it off for `/spoolman` ([how](security.md#cloudflare-rules-you-may-need)). |
| Upload error on a large file through Cloudflare | 100 MB limit or ~100 s timeout; the file may still have arrived — check Files. Use the LAN host for large files. |
| OrcaSlicer Device tab blank | Set the printer's Device UI address to the dashboard ([Slicers](slicers.md#the-device-tab)). |

## AI

- *AI detection might not be available during this print* — the vision API's daily quota is
  (nearly) used up; see [the daily budget](ai-monitor.md#the-daily-budget-hosted-models).
- No checks at all — analysis only runs while actually printing over the build area, and
  needs the camera and the light (kept on automatically).

## Install and update

- **`pnpm`: `libatomic.so.1: cannot open shared object file`** — install the library:
  `sudo apt-get install -y libatomic1`.
- **`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`** — run `pnpm install` once in a real
  terminal, or `pnpm install --config.confirmModulesPurge=false`.
- After an update the dashboard looks old — hard-reload the page (the service worker caches
  the previous build).
