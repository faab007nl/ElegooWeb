# Printing automation

The service can start, pause and resume prints on its own — always under rules that keep a
person in charge of what goes on the bed.

## Print queue

The printer has no queue; the service keeps one. Add files with **Add to queue** in the
Files list.

- **Times** — every item shows when it would start and finish if the queue runs in its
  current order, after the current print; the footer shows when all are done. The time to
  clear the bed between jobs is not included.
- **Every job is started by a person.** When a print ends the queue does not start the next
  job: the bed has to be cleared first. *Start next* opens the print dialog, which asks you to
  tick **"The bed is clear — start this job"**.
- If a job fails to start or something unexpected happens, the queue **holds** until you
  resume it.
- Reorder, remove or clear items at any time.

## Scheduled start

In the print dialog tick **Start at a set time**, pick the time (up to 2 days ahead; it
suggests the next morning, after your pause window) and confirm the bed is clear.

Just before the time:

1. With a [smart plug](smart-plug.md), the printer is switched on 5 minutes early.
2. The light is switched on, a camera frame is taken, and the vision model is asked whether
   the build plate is clear.
3. Only a confident *clear* starts the print. Anything else cancels it.

It is also cancelled — never started blind — when another print started or ended meanwhile,
the printer is not idle at the time, or the service was down and the time passed more than
15 minutes ago. You are told either way (toast and Discord). A banner on the print card shows
the pending start with **Cancel**. One scheduled start at a time.

## Pause schedule

Settings → **Printer → Pause schedule**: one window per day of the week, e.g. 23:00 → 07:00
(a window may run past midnight).

- A running print is **paused** when a window starts and **resumed automatically** when it
  ends.
- A print that will finish within *N* minutes is left running — optionally switched to
  **Silent** speed for the rest of the window.
- A print you resume by hand during a window is left alone for that window.
- **Skip once** on the print card skips tonight's window (or resumes now).
- Optionally the printer **light** goes off for the window (the camera is dark then) and comes
  back afterwards.
- Never during a printer error; each command is retried once at most.

Times are in your browser's time zone, saved with the schedule.

## Light keeper

While printing the printer light is kept on — the AI monitor and the camera need it. The
light switch is disabled in the dashboard during a print, MCP refuses to turn it off, and if
the printer reports it off anyway, the service turns it back on (at most every 30 s).

## With the smart plug

The power options combine with the above: switch off after a completed print, switch off
during pause windows when idle, and switch on before a scheduled start. See
[Printer power](smart-plug.md).
