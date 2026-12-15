/*
 * A separate signed-in Shopping Agent surface. Deliberately absent from
 * router.js's public assets and app.js's link-token checkout. No fetch,
 * storage, card input, URL handoff or payment action.
 *
 * Its first-party host must bind the entire proposal to one account session
 * and one review ID, verify it again at decision time and consume it once.
 * Neither a displayed card nor a browser callback proves authorization.
 */
(function () {
  'use strict';

  const fields = [
    'review_id', 'review_status', 'payment_authorized', 'expires_at', 'merchant', 'product_name',
    'variant_title', 'quantity', 'currency', 'unit_minor', 'shipping_minor', 'tax_minor', 'total_minor',
    'network', 'last4', 'ship_to', 'operation', 'price_source', 'quote_expires_at', 'grant_expires_at',
    'limit_minor', 'remaining_minor',
  ];
  const used = new Set();
  const active = new WeakMap();

  function snapshot(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== fields.length) return;
    const v = Object.create(null);
    for (const key of fields) {
      const d = Object.getOwnPropertyDescriptor(input, key);
      if (!d || !d.enumerable || !('value' in d)) return;
      v[key] = d.value;
    }
    if (v.review_status !== 'pending' || v.payment_authorized !== false ||
        v.currency !== 'USD' || v.network !== 'Visa' || v.price_source !== 'merchant_quote' ||
        !['create', 'draw'].includes(v.operation) ||
        ![v.review_id, v.last4, v.merchant, v.product_name, v.variant_title, v.ship_to].every(
          s => typeof s === 'string' && s.length && s.length <= 256 && s === s.trim() &&
            !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)) ||
        !/^scr_[0-9a-f]{32}$/.test(v.review_id) || !/^\d{4}$/.test(v.last4) ||
        v.merchant.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{1,63}$/.test(v.merchant) ||
        !v.ship_to.endsWith(', US')) return;
    if (![v.quantity, v.unit_minor, v.shipping_minor, v.tax_minor, v.total_minor, v.limit_minor,
          v.remaining_minor, v.expires_at, v.quote_expires_at, v.grant_expires_at].every(
          n => Number.isSafeInteger(n) && n >= 0) ||
        v.quantity < 1 || v.unit_minor < 1 || v.total_minor > 99999999 ||
        v.unit_minor * v.quantity + v.shipping_minor + v.tax_minor !== v.total_minor ||
        v.limit_minor > 99999999999 || v.total_minor > v.remaining_minor || v.remaining_minor > v.limit_minor ||
        (v.operation === 'create') !== (v.remaining_minor === v.limit_minor) ||
        Math.max(v.expires_at, v.quote_expires_at, v.grant_expires_at) > 8640000000000) return;
    return Object.freeze(v);
  }

  function add(parent, tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    parent.appendChild(node);
    return node;
  }

  function row(list, label, text) {
    const line = add(list, 'div', 'row');
    add(line, 'dt', '', label);
    add(add(line, 'dd'), 'bdi', '', text);
  }

  function when(seconds) {
    return new Date(seconds * 1000).toLocaleString('en-US', {
      year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      second: '2-digit', timeZoneName: 'short',
    });
  }

  // The shared formatter can return null on unsupported browsers. Check all
  // amounts before rendering anything and reuse identical text for consent.
  function amountLabels(v) {
    try {
      const format = window.agenpazFormatMoney;
      const labels = new Map();
      const amounts = {
        total: v.total_minor, items: v.unit_minor * v.quantity, unit: v.unit_minor,
        shipping: v.shipping_minor, tax: v.tax_minor, limit: v.limit_minor,
        remaining: v.remaining_minor, after: v.remaining_minor - v.total_minor,
      };
      for (const [key, cents] of Object.entries(amounts)) {
        if (!labels.has(cents)) {
          const label = format(cents, v.currency);
          if (typeof label !== 'string' || !label.trim()) return null;
          labels.set(cents, label);
        }
        amounts[key] = labels.get(cents);
      }
      return amounts;
    } catch (_) {
      return null;
    }
  }

  function summary(root, v, money) {
    const card = add(root, 'section', 'card summary');
    add(card, 'p', 'hero-cap', 'Test mode · No charges');
    add(card, 'p', 'hero-store', v.merchant);
    add(card, 'p', 'hero-label', 'Order total (USD)');
    add(card, 'p', 'hero-amount', money.total);
    add(card, 'p', 'hero-sub', 'Items ' + money.items +
      ' · Shipping ' + money.shipping + ' · Tax ' + money.tax);
    const item = add(add(card, 'div', 'hero-item'), 'div', 'hero-item-text');
    add(item, 'p', 'hero-item-name product', v.product_name);
    add(item, 'p', 'hero-item-meta', v.variant_title + ' · Qty ' + v.quantity + ' · ' + money.unit + ' each');
  }

  function privatePage() {
    const location = window.location;
    // Never on a buyer's AgenPas page, under either spelling of its path.
    const path = location.pathname;
    return !location.hash && !location.search && !path.startsWith('/agenpas/') && !path.startsWith('/agenpaz/');
  }

  function render(root, input, onDecision) {
    if (active.has(root)) active.get(root)();
    root.replaceChildren();
    let timer;
    let closed = false;
    function unmount() {
      if (active.get(root) !== unmount) return;
      closed = true;
      clearTimeout(timer);
      active.delete(root);
      root.replaceChildren();
    }
    active.set(root, unmount);

    const v = snapshot(input);
    const money = v && amountLabels(v);
    if (!money || typeof onDecision !== 'function' || used.has(v.review_id) || !privatePage()) {
      closed = true;
      add(add(root, 'section', 'card step'), 'h1', '', 'This review is unavailable');
      return unmount;
    }
    const first = v.operation === 'create';
    const deadline = Math.min(v.expires_at, v.quote_expires_at, v.grant_expires_at);

    let card;
    function status(title, body) {
      if (active.get(root) !== unmount) return;
      if (!card) card = add(root, 'section', 'card step');
      card.replaceChildren();
      const heading = add(card, 'h1', '', title);
      heading.tabIndex = -1;
      add(card, 'p', 'muted', body);
      heading.focus();
    }

    function expire() {
      if (closed) return;
      const left = deadline * 1000 - Date.now();
      if (left > 0) {
        timer = setTimeout(expire, Math.min(left, 2147483647));
        return;
      }
      closed = true;
      status('This review expired', 'Return to Shopping Agent for a fresh quote.');
    }
    expire();
    if (closed) return unmount;

    summary(root, v, money);
    card = add(root, 'section', 'card step');
    add(card, 'h1', '', first ? 'Set a Visa spending limit' : 'Confirm this order');
    add(card, 'p', 'muted', first
      ? 'Use your passkey to set a limit at ' + v.merchant + '. Future orders you confirm here may use this limit without another passkey. Visa can still ask you to verify.'
      : 'Use your existing approval at ' + v.merchant + '. Visa may ask you to verify again.');
    const rows = add(card, 'dl', 'rows');
    row(rows, 'Card', 'Visa ending ' + v.last4);
    row(rows, 'Ship to', v.ship_to);
    row(rows, 'Total limit', money.limit);
    if (!first) row(rows, 'Available now', money.remaining);
    row(rows, 'After this order', money.after);
    row(rows, 'Limit expires', when(v.grant_expires_at));
    row(rows, 'Review by', when(deadline));
    let check;
    if (first) {
      const label = add(card, 'label', 'consent-check');
      check = add(label, 'input');
      check.type = 'checkbox';
      check.checked = false;
      check.autocomplete = 'off';
      add(label, 'span', '', 'I agree to the ' + money.limit + ' limit including this ' + money.total + ' order.');
    }
    const approve = add(card, 'button', 'btn btn-primary', first ? 'Continue with passkey' : 'Confirm ' + money.total);
    const cancel = add(card, 'button', 'btn btn-ghost', 'Cancel');
    approve.type = cancel.type = 'button';
    approve.disabled = first;
    if (first) check.addEventListener('change', () => { approve.disabled = !check.checked || closed; });

    async function decide(action) {
      if (closed || used.has(v.review_id) || !privatePage() || (action === 'create' && !check.checked)) return;
      if (Date.now() >= deadline * 1000) return expire();
      closed = true;
      used.add(v.review_id);
      clearTimeout(timer);
      status('Checking your request', 'Please wait.');
      if (active.get(root) !== unmount) return;
      let result;
      try { result = await onDecision(Object.freeze({ action, review_id: v.review_id })); }
      catch (_) { /* A lost response may still have taken effect. Never retry. */ }
      if (action === 'cancel' && result === 'cancelled') {
        status('Review cancelled', 'Return to Shopping Agent to continue shopping.');
      } else if (action === 'create' && result === 'challenge') {
        status('Passkey required', 'Complete your passkey check to continue. No payment has been confirmed.');
      } else if (action !== 'cancel' && result === 'issued') {
        status('Authorization ready', 'No payment or merchant order has been confirmed.');
      } else {
        status('Awaiting confirmation', 'Check the status in Shopping Agent before trying again.');
      }
    }
    approve.addEventListener('click', () => decide(v.operation));
    cancel.addEventListener('click', () => decide('cancel'));
    return unmount;
  }

  // The signed-in host owns the session and the exact review to recover.
  // Focus, reload and a passkey return are signals to read, never to approve.
  const sessions = new WeakMap();
  function resume(root, host) {
    if (sessions.has(root)) sessions.get(root)();
    if (active.has(root)) active.get(root)();
    root.replaceChildren();
    const read = host && host.read;
    const decide = host && host.decide;
    let busy = false;
    let reviewing = false;
    let suspended = false;
    let generation = 0;
    let timer;
    let deadline = Date.now() + 15 * 60 * 1000;
    let polls = 0;
    let failures = 0;
    let submitted;
    let waiting = false;
    let lastStatus;
    sessions.set(root, dispose);
    const live = () => sessions.get(root) === dispose;
    const originalPath = window.location.pathname;
    const samePage = () => privatePage() && window.location.pathname === originalPath;

    function stop() {
      clearTimeout(timer);
      sessions.delete(root);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
      window.removeEventListener('blur', suspend);
      window.removeEventListener('pageshow', wake);
    }
    function dispose() {
      if (!live()) return;
      stop();
      if (active.has(root)) active.get(root)();
      root.replaceChildren();
    }
    function message(title, text, done = false) {
      if (done) stop();
      if (lastStatus === title) return;
      lastStatus = title;
      root.replaceChildren();
      const panel = add(root, 'section', 'card step');
      add(panel, 'h1', '', title);
      add(panel, 'p', 'muted', text);
    }
    function unavailable() {
      message('This review is unavailable', 'Check the order in Shopping Agent before trying again.', true);
    }
    function expired() {
      message('This review expired', 'Return to Shopping Agent to check the existing order.', true);
    }
    function schedule() {
      if (polls >= 90 || failures >= 4) return unavailable();
      const backoff = Math.min(8000, 1000 * 2 ** Math.min(3, polls - 1));
      timer = setTimeout(check, Math.max(0, Math.min(backoff, deadline - Date.now())));
    }
    function suspend() {
      // Another tab can finish this review while we're away. Drop the
      // old buttons and consent before accepting any further input.
      if (!live()) return;
      suspended = true;
      generation++;
      clearTimeout(timer);
      if (busy || !reviewing) return;
      if (active.has(root)) active.get(root)();
      reviewing = false;
      message('Checking your request', 'Please wait.');
    }
    function wake() {
      if (document.hidden) return suspend();
      suspended = false;
      if (!reviewing && !busy && live()) check();
    }
    function present(view) {
      const v = snapshot(view);
      if (!v || used.has(v.review_id) || (waiting && v.operation !== 'draw')) return unavailable();
      if (submitted && (submitted.action !== 'create' || v.operation !== 'draw' ||
          v.merchant !== submitted.merchant || v.last4 !== submitted.last4 ||
          v.limit_minor !== submitted.limit_minor || v.grant_expires_at !== submitted.grant_expires_at ||
          v.remaining_minor > submitted.limit_minor - submitted.total_minor)) return unavailable();
      reviewing = true;
      lastStatus = null;
      const current = { ...v, expires_at: Math.min(v.expires_at, Math.floor(deadline / 1000)) };
      const unmount = render(root, current, async command => {
        if (!live() || !reviewing || busy) return;
        if (!samePage() || document.hidden || Date.now() >= deadline) return unavailable();
        reviewing = false;
        busy = true;
        submitted = { ...v, action: command.action };
        deadline = Math.min(deadline, v.grant_expires_at * 1000);
        try { await decide(command); }
        catch (_) { /* A lost acknowledgement may still have committed. Read only. */ }
        if (!live()) return;
        unmount();
        busy = false;
        message('Checking your request', 'Please wait.');
        await check();
      });
    }
    async function check() {
      if (!live() || busy || reviewing) return;
      clearTimeout(timer);
      if (!samePage()) return unavailable();
      if (Date.now() >= deadline) return expired();
      if (suspended || document.hidden) return;
      const started = generation;
      busy = true;
      polls++;
      let state;
      let failed = false;
      try { state = await read(); }
      catch (_) { failed = true; }
      busy = false;
      if (!live()) return;
      if (!samePage()) return unavailable();
      if (Date.now() >= deadline) return expired();
      if (suspended || document.hidden) return;
      // A read spanning a tab switch may be older than a decision made
      // elsewhere. Resolve it first, discard it and read again serially.
      if (started !== generation) return polls < 90 ? check() : unavailable();
      if (failed) {
        failures++;
        message('Checking your request', 'Connection interrupted. Checking the same order again.');
        return schedule();
      }
      failures = 0;
      if (!state || typeof state !== 'object' || Array.isArray(state)) return unavailable();
      const shape = Object.keys(state).sort().join(',');
      if (shape === 'status' && state.status === 'issued' && submitted?.action !== 'cancel') {
        return message('Authorization ready', 'No payment or merchant order has been confirmed.', true);
      }
      if (shape === 'status' && state.status === 'cancelled') {
        return message('Review cancelled', 'Return to Shopping Agent to continue shopping.', true);
      }
      if (shape === 'status,view' && state.status === 'review') return present(state.view);
      if (shape !== 'expires_at,status' || !Number.isSafeInteger(state.expires_at) ||
          !['pending', 'challenge'].includes(state.status)) return unavailable();
      if (state.status === 'challenge' && submitted && submitted.action !== 'create') return unavailable();
      waiting = true;
      deadline = Math.min(deadline, state.expires_at * 1000);
      if (Date.now() >= deadline) return expired();
      if (state.status === 'challenge') {
        const changed = lastStatus !== 'Passkey required';
        message('Passkey required', 'Complete verification, then return to this tab. Your order will update automatically.');
        if (changed && window.location.pathname === '/shopping-agent/visa/review') {
          const link = add(root, 'a', 'btn btn-ghost', 'Open verification if it didn’t open');
          link.href = '/shopping-agent/visa/passkey';
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        }
      } else {
        message('Awaiting confirmation', 'Checking your order automatically. No payment has been confirmed.');
      }
      schedule();
    }

    if (!samePage() || typeof read !== 'function' || typeof decide !== 'function') {
      unavailable();
      return dispose;
    }
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    window.addEventListener('blur', suspend);
    window.addEventListener('pageshow', wake);
    message('Checking your request', 'Please wait.');
    check();
    return dispose;
  }

  function mount(root, input, onDecision) {
    if (sessions.has(root)) sessions.get(root)();
    return render(root, input, onDecision);
  }

  window.agenpazVisaReview = Object.freeze({ mount, resume });
}());
