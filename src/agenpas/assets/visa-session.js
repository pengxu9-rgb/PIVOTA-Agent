/*
 * Private, signed-in Shopping Agent page only. The host binds one session to
 * its own order pair. The passkey handoff and all provider data stay there.
 * This script is deliberately excluded from the public checkout router.
 */
(function () {
  'use strict';

  const base = '/shopping-agent/visa/';
  const root = document.getElementById('app');
  if (!root || window.location.pathname !== base + 'review' ||
      window.location.hash || window.location.search || window.top !== window.self) return;

  async function request(path, decision) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), decision ? 30000 : 12000);
    try {
      const response = await fetch(base + path, {
        method: decision ? 'POST' : 'GET',
        mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
        redirect: 'error', referrerPolicy: 'no-referrer', signal: abort.signal,
        headers: { 'X-Pivota-Review': '1', ...(decision ? { 'Content-Type': 'application/json' } : {}) },
        body: decision ? JSON.stringify(decision) : undefined,
      });
      if (response.status >= 400 && response.status < 500) return null;
      if (!response.ok) throw Error('Review unavailable');
      // Acknowledgements are never evidence. Always recover through status.
      if (!decision) return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function start() {
    return window.agenpazVisaReview.resume(root, {
      read: () => request('status'),
      decide: command => {
        const result = request('decision', command);
        if (command.action === 'create') {
          // Open during the click, before awaiting the network. The host
          // waits for this decision and only redirects a bound challenge.
          try { window.open(base + 'passkey', '_blank', 'noopener,noreferrer'); }
          catch (_) { /* The verified challenge state also offers a link. */ }
        }
        return result;
      },
    });
  }
  let dispose = start();
  window.addEventListener('pagehide', () => dispose());
  window.addEventListener('pageshow', event => {
    if (event.persisted) dispose = start();
  });
}());
