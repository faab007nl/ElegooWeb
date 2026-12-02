# Slicers: OrcaSlicer and Spooler

## Upload and print from OrcaSlicer

OrcaSlicer's **Octo/Klipper** host type speaks the OctoPrint API, which the service offers in
two places:

| Host in OrcaSlicer | When |
| --- | --- |
| `https://<your domain>/octoprint` | Through the HTTPS address of the dashboard (port 443, e.g. a Cloudflare Tunnel). No extra port. |
| `http://<server LAN address>:7125` | On your own network, straight to the Moonraker port. Faster, no size limit. |

1. With sign-in on, create a key in **Settings → API keys & slicers**, scope **Slicer only**.
   (Without sign-in no key is needed.)
2. In OrcaSlicer, click the connection icon next to the printer (*Physical printer*):
   host type **Octo/Klipper**, one of the hosts above, and the key as **API Key**.
3. **Test**, then **Upload** or **Upload and print**.

**Upload and print starts the print at once** — there is no bed check on this path. Clear the
bed first.

Uploads go to the printer's storage in 1 MB chunks and are cached on the server for the
G-code preview. Through Cloudflare an upload may be at most 100 MB, and one that takes over
about 100 s may report an error although it arrived — check the Files list before sending it
again.

### The Device tab

The Device tab is a built-in browser that opens the host's web page. The upload host is an API
without a page, so set the printer's **Device UI** address to the dashboard,
`https://<your domain>/` (or `http://<server>:8088/` on the LAN), and sign in once in the tab.
The API key is not used for the tab.

### Other slicers

PrusaSlicer, Cura's OctoPrint plugin and similar use the same OctoPrint host settings. Klipper
web UIs (Mainsail, Fluidd) and KlipperScreen can connect to the Moonraker port (7125); they
show status and files, but not every Klipper feature exists on this printer.

## Your spools in OrcaSlicer (Spooler)

[Spooler](https://github.com/bloodf/spooler) is an OrcaSlicer plugin (OrcaSlicer **2.5 or
later**) that lists your spools inside OrcaSlicer and makes a filament preset, in the right
colour, for each filament you have in stock. It reads them from **Spoolman** — and the service
answers as a **read-only Spoolman** at `/spoolman`, built from the Filament tab. No Spoolman
install is needed.

1. Create a **Slicer only** key in Settings → API keys & slicers.
2. Install Spooler in OrcaSlicer (Plugins menu).
3. As the Spoolman address enter `https://spooler:<key>@<your domain>/spoolman` — any user
   name, the key as the password. (On the LAN: `http://spooler:<key>@<server>:8088/spoolman`.)
4. **Test** → "Connected to Spoolman elegoo-web (read-only)".
5. **Do not add the printer in Spooler.** The service already knows which spool is in which
   CANVAS slot (Spooler sees it as the spool's location, e.g. "Slot 2"). A second connection
   to the printer can push the service's connection off, and Spooler's printer link is not
   encrypted.

Notes:

- **Read-only** — edits made in Spooler are refused; change spools in the Filament tab.
- Spooler refreshes every 30 s (its default); changes show up within that.
- Behind Cloudflare, Spooler gets **HTTP 403, error 1010** until you turn off *Browser
  Integrity Check* for `/spoolman` ([how](security.md#cloudflare-rules-you-may-need)).
- Spools with spare rolls in stock say so in their comment; colour names are added to the
  filament name.
