# AI print monitoring

The AI monitor watches the camera while printing and warns about failures — spaghetti,
detached prints, blobs, stringing. It also answers the bed check before a
[scheduled start](automation.md#scheduled-start) and reads spool labels from photos.

Enable with `AI_ENABLED=true`. The variables are in the
[environment table](../README.md#environment-variables).

## Detection

- **Vision model (VLM)** — `AI_VLM_ENABLED=true`. Camera frames go to a vision-language model,
  either a local **Ollama** model or any **OpenAI-compatible API** (for example Google
  Gemini through its OpenAI endpoint). This is the reliable detector.
- **Local zero-shot model** — `AI_LOCAL_ENABLED`. A SigLIP model running on the server.
  Cheap but weak; with `AI_LOCAL_REQUIRE_CONFIRM` (default) its detections only count when
  the vision model agrees. On a small server, consider turning it off.
- **Motion** — frame-to-frame difference; no movement while printing flags a stall.

Analysis only runs while actually printing with the toolhead over the build area — not while
heating, changing filament or homing.

## Alerts

Each check scores the frame. Critical findings add 2, warnings 1, a clean frame takes 1 off;
at `AI_ALERT_THRESHOLD` (3) an alert fires — on the dashboard and on Discord with a snapshot —
at most once per `AI_ALERT_COOLDOWN` (300 s).

The AI panel and charts show the scores per group and the motion level.

## The daily budget (hosted models)

Hosted vision APIs have daily quotas — Gemini's free tier allows roughly 500 requests a day,
reset at midnight Pacific time. The service counts its requests per quota day
(`DATA_DIR/vision-usage.json`) and **paces** the checks:

- `AI_VLM_DAILY_LIMIT` (500) — requests per day; `0` turns budgeting off.
- `AI_VLM_RESERVE` (20) — kept back for the scheduled-start bed check and spool photos.
- `AI_INTERVAL` — the shortest gap between checks. When the remaining budget would not last
  the print, the gap is stretched to spread the checks evenly until the reset.

When a print starts with too little budget left — or the API answers *quota exceeded* — the
dashboard shows **"AI detection might not be available during this print"**, with when the
quota resets, and Discord is told. Checks continue when the quota comes back.

Local models (Ollama) are not budgeted.
