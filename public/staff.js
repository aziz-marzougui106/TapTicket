// Refreshes the numbers on the staff page without moving focus away from the button.
(() => {
  const offline = document.querySelector('[data-offline]');
  const url = new URL(location.href);
  url.searchParams.delete('stale');

  async function refresh() {
    try {
      const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const page = new DOMParser().parseFromString(await res.text(), 'text/html');
      for (const el of document.querySelectorAll('[data-live]')) {
        const fresh = page.querySelector(`[data-live="${el.dataset.live}"]`);
        if (el.tagName === 'INPUT') el.value = fresh.value;
        else el.textContent = fresh.textContent;
      }
      offline.hidden = true;
    } catch {
      offline.hidden = false;
    }
    setTimeout(refresh, 4000);
  }
  setTimeout(refresh, 4000);
})();
