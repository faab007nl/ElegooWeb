# Discord notifications

The service posts print events to a Discord channel through a **webhook** — no bot, no
inbound commands.

## Setup

1. In Discord: channel → *Edit Channel* → *Integrations* → *Webhooks* → *New Webhook* →
   *Copy Webhook URL*.
2. In `.env`:

   ```dotenv
   DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/<id>/<token>
   DISCORD_MENTION=@here        # optional: who to ping on urgent events
   ```

3. Restart, then **Settings → Notifications → Send test**.

The webhook URL is a secret: anyone with it can post to the channel. It stays in `.env` and is
never shown in the dashboard.

## What is sent

Each kind can be switched on or off in Settings, applied immediately:

- Print started, first layer complete, progress (every 5–50 %, title shows the percentage),
  completed (with duration and a snapshot), failed or stopped
- Filament runout; printer errors and warnings
- AI monitor alerts, and the AI budget warning
- Spool low / empty / not enough for a print
- Schedules: pauses, resumes, scheduled starts and their cancellations
- Printer power: switched on or off by the automation, or left on and why
- Firmware updates (a "do not power off" warning while flashing)
- Printer connected / disconnected

Options: **attach camera snapshots** where an event has one, and **@mention** (`DISCORD_MENTION`)
on urgent events. Preferences are saved in `DATA_DIR/discord-settings.json`.
