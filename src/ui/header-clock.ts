/** The current time in the header — this device's clock, ticking every second. */

let started = false;

export function startHeaderClock(): void {
  const el = document.getElementById('header-clock');
  if (!el || started) return;
  started = true;
  const fmt = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const day = new Intl.DateTimeFormat(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  const tick = () => {
    const now = new Date();
    el.textContent = fmt.format(now);
    el.setAttribute('datetime', now.toISOString());
    el.title = day.format(now);
    // Re-align to the next whole second so the display never lags by up to a second.
    setTimeout(tick, 1000 - (Date.now() % 1000) + 5);
  };
  tick();
}
