// Keeps the ticket page current. All text is already in the page; this only fills in values.
(() => {
  const root = document.querySelector('[data-api]');
  const offline = document.querySelector('[data-offline]');
  const POLL_MS = 4000;
  const FINISHED = ['served', 'cancelled', 'no_show', 'expired'];
  let timer;
  let busy = false;
  let failures = 0;
  let serverErrors = 0;

  const minutes = (seconds) => (seconds === null ? null : Math.max(1, Math.ceil(seconds / 60)));

  function show(ticket) {
    const fields = {
      counter: ticket.counter,
      peopleAhead: ticket.peopleAhead,
      nowServing: ticket.nowServing.map((t) => t.number).join(', ') || '–',
      estimatedWait: minutes(ticket.estimatedWaitSeconds),
      comeWithin: minutes(ticket.secondsLeft),
    };
    for (const [name, value] of Object.entries(fields)) {
      for (const el of root.querySelectorAll(`[data-field="${name}"]`)) el.textContent = value ?? '';
      for (const el of root.querySelectorAll(`[data-needs="${name}"]`)) el.hidden = value === null;
    }
    const justCalled = ticket.status === 'called' && root.dataset.status !== 'called';
    root.dataset.status = ticket.status;
    for (const el of root.querySelectorAll('[data-show]')) {
      el.hidden = !el.dataset.show.split(' ').includes(ticket.status);
    }
    // Only works where the browser allows it; the colour and text are the real signal.
    if (justCalled) navigator.vibrate?.([300, 100, 300, 100, 300]);
  }

  function schedule() {
    clearTimeout(timer);
    if (FINISHED.includes(root.dataset.status)) return;
    // Jitter spreads phones out. Back off only when the server answers with errors: after a
    // dropped connection the visitor needs their position back quickly.
    const delay = Math.min(POLL_MS * 2 ** serverErrors, 30000);
    timer = setTimeout(poll, delay * (0.9 + Math.random() * 0.2));
  }

  async function poll() {
    if (busy) return;
    busy = true;
    try {
      const res = await fetch(root.dataset.api, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (res.status === 404) return location.reload();
      serverErrors = res.status >= 500 ? serverErrors + 1 : 0;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      show(await res.json());
      failures = 0;
    } catch {
      failures += 1;
    } finally {
      busy = false;
    }
    offline.hidden = failures === 0;
    schedule();
  }

  // Timers stop while the phone is locked, so catch up the moment the page is visible again.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) poll(); });
  window.addEventListener('online', poll);
  schedule();
})();
