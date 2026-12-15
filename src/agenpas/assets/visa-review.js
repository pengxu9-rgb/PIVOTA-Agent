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
  // The A2A rail's markets (pivota-backend a2a_markets.MARKETS), each by its own currency: a review is in one
  // market's currency and ships inside that market. No conversion: the currency shown is the one charged.
  const marketOf = new Map([
    ['USD', 'US'], ['CAD', 'CA'], ['AUD', 'AU'], ['NZD', 'NZ'], ['SGD', 'SG'], ['JPY', 'JP'], ['KRW', 'KR'],
    ['TWD', 'TW'], ['HKD', 'HK'],
  ]);

  function snapshot(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== fields.length) return;
    const v = Object.create(null);
    for (const key of fields) {
      const d = Object.getOwnPropertyDescriptor(input, key);
      if (!d || !d.enumerable || !('value' in d)) return;
      v[key] = d.value;
    }
    if (v.review_status !== 'pending' || v.payment_authorized !== false ||
        !marketOf.has(v.currency) || v.network !== 'Visa' || v.price_source !== 'merchant_quote' ||
        !['create', 'draw'].includes(v.operation) ||
        ![v.review_id, v.last4, v.merchant, v.product_name, v.variant_title, v.ship_to].every(
          s => typeof s === 'string' && s.length && s.length <= 256 && s === s.trim() &&
            !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)) ||
        !/^scr_[0-9a-f]{32}$/.test(v.review_id) || !/^\d{4}$/.test(v.last4) ||
        v.merchant.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{1,63}$/.test(v.merchant) ||
        !v.ship_to.endsWith(', ' + marketOf.get(v.currency))) return;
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
    add(card, 'p', 'hero-label', 'Order total (' + v.currency + ')');
    add(card, 'p', 'hero-amount', money.total);
    add(card, 'p', 'hero-sub', 'Items ' + money.items +
      ' · Shipping ' + money.shipping + ' · Tax ' + money.tax);
    const item = add(add(card, 'div', 'hero-item'), 'div', 'hero-item-text');
    add(item, 'p', 'hero-item-name product', v.product_name);
    add(item, 'p', 'hero-item-meta', v.variant_title + ' · Qty ' + v.quantity + ' · ' + money.unit + ' each');
  }

  function privatePage() {
    const location = window.location;
    return !location.hash && !location.search && !location.pathname.startsWith('/agenpas/');
  }

  function mount(root, input, onDecision) {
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

  window.agenpazVisaReview = Object.freeze({ mount });
}());
