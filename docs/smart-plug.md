# Printer power (Tapo smart plug)

With the printer plugged into a **TP-Link Tapo** smart plug, the service can switch it on and
off, do so automatically, and measure the energy each print uses.

Supported: **P100, P110, P115** (and other Tapo plugs with the same local protocol). Only
the P110 and P115 measure power; a P100 can switch but not measure.

## Setup

1. Give the plug a **fixed IP address** (a DHCP reservation in your router). The Tapo app
   shows its address under the plug → ⚙ → *Device Info*.
2. In the Tapo app: **Me → Tapo Lab → Third-Party Compatibility → On.** Recent plug
   firmware only allows local control with this on; without it the plug refuses the login
   (HTTP 403 on the handshake).
3. Add to `.env` — the e-mail and password of the **TP-Link account** the plug is registered
   to (the plug checks them locally; nothing goes to the cloud):

   ```dotenv
   TAPO_IP=192.0.2.51
   TAPO_EMAIL=you@example.com
   TAPO_PASSWORD=<your TP-Link password>
   ```

4. Restart the service. The header shows the **power button** and the service status lists
   **Tapo plug**: *printer power on* or *off*.

The service talks to the plug directly over your network (the KLAP protocol). No cloud, no
extra software.

## The power button

- **Off → On**: immediate.
- **On → Off**: asks first. It is **refused** while a print is running or paused, or the
  printer is updating its firmware. If the service only objects because the printer's state
  is unknown (not connected) or the nozzle is still hot, you may switch off anyway after a
  second warning — cutting power with a hot nozzle stops the hotend fan and can clog it.

## Automation

Settings → **Printer → Printer power**; all off by default.

| Option | What it does |
| --- | --- |
| **Switch off after a print completes**, *N* min later (default 5) | Cancelled if a new print starts. Waits until the nozzle is below the limit (default 50 °C). |
| **Follow the pause schedule** (margin default 5 min) | Off 5 min after a pause window starts, **only if the printer is idle** — a print the schedule paused keeps its power. On again 5 min before the window ends, only if the service switched it off. |
| **Scheduled start** (always) | The printer is switched on 5 min before a scheduled start, so it has booted and connected in time. |
| **Nozzle limit** | Automation never switches off above this temperature (35–120 °C). |

Automation **never** switches off while printing, paused, busy or updating firmware, nor while
the printer is not connected (its state unknown), nor when a scheduled start is due before the
printer would be switched back on. Every automatic switch is reported (toast and Discord, if
*Printer power* is enabled there).

## Energy per print

With a P110 or P115 the service reads the power draw every 30 s and integrates it. Each
**print report** then shows the energy the print used (kWh) — and its **cost** when you set an
**electricity price per kWh** in the power settings. The report list shows it as ⚡, the PDF in
its header line. *Partly measured* means the service was restarted or the plug was unreachable
during part of the print.

## Troubleshooting

See [Troubleshooting → smart plug](troubleshooting.md#the-smart-plug).
