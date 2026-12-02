# Filament and spools

The **Filament** tab is a spool inventory linked to the printer's CANVAS (AMS) slots. The
data lives in the service (`DATA_DIR/spools.json`), so every browser sees the same.

## Spools

A spool has a name, brand, material, **colour** and **colour name**, diameter, filament
weight (full and remaining), the empty-spool weight, price, a low-filament warning level,
notes, a shop link (*Buy*), and the number of **spare rolls in stock**.

- **Add** a spool by hand, from a CANVAS slot (material and colour pre-filled), or from a
  **photo of the label** — the vision model reads brand, material, colour and weight.
- **Several identical rolls** are one entry with *rolls in stock*; **Next roll** opens one.
  If you have separate identical entries that were never used, a banner offers
  **Combine into one**.
- **Refillable spools** take refill coils: *Refill…* starts a new fill and keeps the
  finished fills in the spool's history, with the same QR label.
- **Re-weigh**: put the spool on a scale and enter the total; with the empty-spool weight
  known, the remaining filament is corrected.
- **Archive** a finished spool — it stays in the statistics.

## Colour names

Filament is sold by colour name ("Galaxy Black", "Sky Blue"), not hex codes. The *Colour
name* field suggests names as you type:

- a built-in list of common filament colours, plus
- every name you have used before — a name the service does not know is **learned** with
  that spool's colour and offered next time (stored with the spools, shared by all
  browsers).

Picking a known name sets the colour; picking a colour fills in the matching name. The name
shows in the spool list, the search, the QR label and on the CANVAS slots.

## CANVAS slots

Each slot shows what the printer reports (material, colour and its name) and which spool you
assigned. When the printer's report does not match the assigned spool, the slot warns and
offers **Write spool to slot** (sets the slot's material and colour on the printer — no
motors move). The AMS overview on the dashboard shows the colour name per slot too.

Loading a spool on the printer can be matched automatically when exactly one spool fits;
otherwise you are asked to pick.

## Usage and warnings

- Filament is counted per slot while printing and charged to the assigned spool; when the
  print completes the total is corrected to the slicer's figure.
- Each print's usage (and cost, with a price) is kept. The **Statistics** tab shows usage per
  day, week and month, averages, usage by material, and the filament on hand by material.
- Warnings: a spool below its threshold, an empty spool, or a print that needs more than the
  loaded spools have — in the print dialog, at print start and on Discord.

## QR labels

**QR** prints a label per spool. Scanning it with a phone opens the dashboard on that spool
with **Load** / **Unload**. Labels encode the address they were printed from, so print them
from the address you will scan from (your domain, not a LAN IP). The dashboard also has an
in-app scanner where the browser supports it.

## In OrcaSlicer

With the **Spooler** plugin your spools appear inside OrcaSlicer as filament presets, read
from the service's Spoolman-compatible API. See [Slicers](slicers.md#your-spools-in-orcaslicer-spooler).
