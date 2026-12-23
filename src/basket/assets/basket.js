/* The AgenPaz basket page (ADR-035 D7). Served from /agenpas/assets/basket.js under the AgenPas CSP: no inline script,
   no innerHTML; every word from the store or the server goes in through textContent. The launch token is read from the
   fragment once and dropped from the address bar; the session travels in X-Basket-Session (no cookie). */
(function () {
  'use strict';

  var match = /^\/agenpaz\/b\/(bsk_[0-9a-f]{24})$/.exec(location.pathname);
  var api = match ? '/agenpaz/api/b/' + match[1] : null;
  var inApp = new URLSearchParams(location.search).get('in_app') === '1';
  var session = null;
  var view = null;
  var busy = false;
  var picks = {}; // line_no -> [value|null, ...], the buyer's current picks (saved as a draft on every tap)
  var poll = null; // the next read while orders are being placed
  var POLL_MS = 5000;
  var photos = {}; // photo key -> data: URL, or a pending promise; never a store URL
  var photoOrder = [];
  var lanes = [Promise.resolve(), Promise.resolve(), Promise.resolve(), Promise.resolve()];
  var lane = 0;
  var PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

  var REASONS = {
    price_mismatch: 'A price changed at {store}. Check the item again.',
    store_changed: 'Something changed at {store}. Check the item again.',
    choose_option: 'Choose an option for every item.',
    variant_out_of_stock: 'That option is sold out at {store}. Choose another or remove the store.',
    buyer_removed: 'You removed this store.',
    product_unreadable: '{store} didn’t show this item. Remove the store to go on.',
    store_unavailable: 'We couldn’t reach {store} just now. Try again in a moment, or remove the store.',
    approval_expired: 'Not placed: the approval ran out. Nothing was charged.',
    buyer_skipped: 'Skipped. Nothing was charged.',
    not_available: '{store} can’t sell this item through checkout. Choose another option or remove the store.',
    buyer_presence_unavailable: 'Confirming with a passkey isn’t available yet. Nothing was approved or charged.',
    buyer_presence_refused: 'Your passkey couldn’t be set up. Nothing was approved or charged.',
    buyer_presence_required: 'Your passkey wasn’t confirmed. Nothing was approved or charged. Try again.',
    presence_missing: 'Not placed: the approval couldn’t be confirmed. Nothing was charged.',
  };
  var passkey = null; // {presence_ref, store_no?}: the step the buyer is finishing, as the server answered it

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function money(minor) {
    return typeof minor === 'number' ? '$' + (minor / 100).toFixed(2) : '';
  }
  function words(reason, store) {
    var text = REASONS[reason] || '{store} can’t sell this item through checkout. Remove the store to go on.';
    return text.replace('{store}', store || 'The store');
  }
  function openStores() {
    return (view.stores || []).filter(function (s) { return s.state !== 'skipped'; });
  }
  function storeOf(no) {
    return (view.stores || []).filter(function (s) { return s.store_no === no; })[0];
  }

  function call(body) {
    var headers = { 'Content-Type': 'application/json' };
    if (session) headers['X-Basket-Session'] = session;
    return fetch(api, { method: 'POST', headers: headers, body: JSON.stringify(body), credentials: 'omit', cache: 'no-store' })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (data && typeof data.session === 'string') session = data.session;
          return { ok: res.ok, status: res.status, data: data || {} };
        });
      })
      .catch(function () { return { ok: false, status: 0, data: { error: 'unavailable' } }; });
  }

  function act(body) {
    if (busy) return Promise.resolve();
    busy = true;
    render();
    return call(body).then(function (answer) {
      busy = false;
      if (answer.ok) {
        view = answer.data;
        syncPicks();
        var waiting = answer.data.refused && answer.data.refused.reason === 'store_unavailable';
        // A store that did not answer leaves the passkey the buyer is finishing in place: "I’ve confirmed" again.
        passkey = answer.data.presence && typeof answer.data.presence.presence_ref === 'string' ? answer.data.presence
          : (waiting ? passkey : null);
        render();
        if (answer.data.refused) notice(words(answer.data.refused.reason, (storeOf(answer.data.refused.store_no) || {}).merchant));
        return;
      }
      if (answer.status === 401) return timedOut();
      if (answer.status === 409) return call({ action: 'read' }).then(function (fresh) {
        if (fresh.ok) { view = fresh.data; syncPicks(); render(); notice('This basket changed. Here it is as it is now.'); }
      });
      render();
      notice('Something went wrong. Try again in a moment.');
    });
  }

  /** A 401: the page can't tell what happened since, so it claims nothing about orders. */
  function timedOut() {
    if (poll) { clearTimeout(poll); poll = null; }
    var placing = view && (view.state === 'placing' || view.state === 'done');
    return finish('This page has timed out', placing
      ? 'Each store emails you about its own order. Your chat has the latest.'
      : 'Ask in your chat for a new link.');
  }

  function syncPicks() {
    picks = {};
    (view.stores || []).forEach(function (s) {
      (s.lines || []).forEach(function (l) { if (Array.isArray(l.picks)) picks[l.line_no] = l.picks.slice(); });
    });
  }

  function notice(text) {
    var n = $('notice');
    n.textContent = text;
    n.hidden = !text;
  }

  function finish(title, text, stores) {
    $('loading').hidden = true;
    $('screen').hidden = true;
    var f = $('finish');
    f.querySelector('h2').textContent = title;
    f.querySelector('p').textContent = text;
    var list = $('finishStores');
    list.textContent = '';
    (stores || []).forEach(function (s) {
      if (s.state === 'skipped') return;
      var row = el('div', 'store-row');
      row.appendChild(el('span', 'merchant', s.merchant));
      row.appendChild(el('span', 'amount', 'up to ' + money(s.limit_minor)));
      list.appendChild(row);
    });
    f.hidden = false;
    f.focus();
  }

  /** Whether `value` at axis `i` leads to an available option, given the picks before it. */
  function offered(line, i, value) {
    var p = picks[line.line_no] || [];
    return line.model.rows.some(function (r) {
      if (r.values[i] !== value) return false;
      for (var j = 0; j < i; j++) if (p[j] !== null && p[j] !== r.values[j]) return false;
      return line.choices.some(function (c) { return c.id === r.id && c.available; });
    });
  }

  function pick(line, i, value) {
    var p = (picks[line.line_no] || line.model.axes.map(function () { return null; })).slice();
    p[i] = value;
    for (var j = i + 1; j < p.length; j++) if (p[j] !== null && !offered({ line_no: line.line_no, model: line.model, choices: line.choices }, j, p[j])) p[j] = null;
    var body = {};
    body[line.line_no] = p;
    picks[line.line_no] = p;
    act({ action: 'draft', version: view.version, picks: body });
  }

  /** The bytes of a line's (or option's) photo, through our own API, as a data: URL; null when there is none. */
  function fetchPhoto(lineNo, variantId) {
    var headers = { 'Content-Type': 'application/json' };
    if (session) headers['X-Basket-Session'] = session;
    var body = JSON.stringify({ action: 'photo', line_no: lineNo, variant_id: variantId });
    return fetch(api, { method: 'POST', headers: headers, body: body, credentials: 'omit', cache: 'no-store' })
      .then(function (res) { return res.ok ? res.blob() : null; })
      .then(function (blob) {
        if (!blob || PHOTO_TYPES.indexOf(blob.type) < 0 || blob.size > 2097152) return null;
        return new Promise(function (resolve) {
          var reader = new FileReader();
          reader.onload = function () { resolve(typeof reader.result === 'string' ? reader.result : null); };
          reader.onerror = function () { resolve(null); };
          reader.readAsDataURL(blob);
        });
      })
      .catch(function () { return null; });
  }

  /** A photo by its key: cached, at most four at a time, the oldest dropped past 40. */
  function photoFor(key, lineNo, variantId) {
    if (!(key in photos)) {
      var index = lane++ % lanes.length;
      var task = lanes[index].then(function () { return fetchPhoto(lineNo, variantId); });
      lanes[index] = task.then(function () {});
      photos[key] = task.then(function (src) { photos[key] = src; return src; });
      photoOrder.push(key);
      if (photoOrder.length > 40) delete photos[photoOrder.shift()];
    }
    return Promise.resolve(photos[key]);
  }

  /** The line's picture: the chosen option's own photo, else the product's. Empty while it loads or if there is none. */
  function thumbNode(line) {
    var chosen = line.variant_id && line.choices.filter(function (c) { return c.id === line.variant_id; })[0];
    var key = (chosen && chosen.photo) || line.product_photo;
    if (!key) return null;
    var box = el('div', 'thumb');
    var img = el('img');
    img.alt = line.name + (chosen && chosen.photo && line.option && line.option !== 'Default Title' ? ' · ' + line.option : '');
    img.hidden = true;
    img.addEventListener('load', function () { img.hidden = false; });
    img.addEventListener('error', function () { img.hidden = true; });
    box.appendChild(img);
    var ready = photos[key];
    if (typeof ready === 'string') img.src = ready;
    else {
      photoFor(key, line.line_no, chosen && chosen.photo === key ? chosen.id : 'product').then(function (src) {
        if (src && img.isConnected) img.src = src;
        else if (!src) box.classList.add('empty');
      });
    }
    return box;
  }

  /** One unit's price as far as the page knows it: the checked one, else the store's own for what is chosen, else the
      lowest of what can still be chosen (`from`, when they differ). Null when the store's price is not known in USD. */
  function priceOf(line) {
    if (typeof line.unit_minor === 'number') return { minor: line.unit_minor, from: false };
    var p = picks[line.line_no] || [];
    var open = line.choices.filter(function (c) {
      if (line.variant_id) return c.id === line.variant_id;
      return c.available && line.model.rows.some(function (r) {
        return r.id === c.id && r.values.every(function (v, i) { return p[i] === null || p[i] === undefined || p[i] === v; });
      });
    }).map(function (c) { return c.listed_minor; });
    if (!open.length || !open.every(function (n) { return Number.isSafeInteger(n) && n > 0; })) return null;
    var low = Math.min.apply(null, open);
    return { minor: low, from: Math.max.apply(null, open) !== low };
  }

  function lineNode(store, line) {
    var outer = el('div', 'line');
    if (!line.model) {
      outer.appendChild(el('p', 'name', store.state === 'skipped' ? 'An item from this store' : 'This item could not be shown'));
      if (store.state !== 'skipped') outer.appendChild(el('p', 'reason', words(line.unreadable || 'product_unreadable', store.merchant)));
      return outer;
    }
    var thumb = thumbNode(line);
    var item = outer;
    if (thumb) {
      outer.classList.add('has-photo');
      outer.appendChild(thumb);
      item = el('div', 'line-body');
      outer.appendChild(item);
    }
    var head = el('div', 'line-head');
    head.appendChild(el('p', 'name', line.name));
    var price = priceOf(line);
    head.appendChild(el('span', 'price', price ? (price.from ? 'From ' : '') + money(price.minor * line.quantity) : ''));
    item.appendChild(head);
    if (line.quantity > 1) item.appendChild(el('p', 'qty', 'Quantity ' + line.quantity + (price ? ' · ' + (price.from ? 'from ' : '') + money(price.minor) + ' each' : '')));
    if (store.state === 'skipped' || view.state !== 'choose') {
      if (line.option && line.option !== 'Default Title') item.appendChild(el('p', 'option', line.option));
      return outer;
    }
    line.model.axes.forEach(function (axis, i) {
      if (line.model.rows.length < 2) return;
      var group = el('div', 'axis');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', axis.name);
      group.appendChild(el('span', 'axis-name', axis.name));
      axis.values.forEach(function (value) {
        var b = el('button', 'chip', value);
        var chosen = (picks[line.line_no] || [])[i] === value;
        b.setAttribute('aria-pressed', chosen ? 'true' : 'false');
        b.disabled = busy || !offered(line, i, value);
        b.addEventListener('click', function () { pick(line, i, value); });
        group.appendChild(b);
      });
      item.appendChild(group);
    });
    return outer;
  }

  function storeNode(store) {
    var box = el('section', 'store' + (store.state === 'skipped' ? ' skipped' : ''));
    var head = el('div', 'store-head');
    head.appendChild(el('h2', 'merchant', store.merchant));
    if (view.state === 'approve' && typeof store.limit_minor === 'number') head.appendChild(el('span', 'limit', 'up to ' + money(store.limit_minor)));
    box.appendChild(head);
    if (store.state === 'skipped') box.appendChild(el('p', 'reason', words(store.reason, store.merchant)));
    (store.lines || []).forEach(function (line) { box.appendChild(lineNode(store, line)); });
    if (store.state !== 'skipped' && view.state === 'choose' && openStores().length > 1) {
      var remove = el('button', 'aux remove', 'Remove ' + store.merchant);
      remove.disabled = busy;
      remove.addEventListener('click', function () { act({ action: 'remove_store', version: view.version, store_no: store.store_no }); });
      box.appendChild(remove);
    }
    return box;
  }

  /** One store's row while orders are placed, or its own approval when it asked more than its limit (M4). */
  function placingNode(store) {
    if (store.state === 'paused' && typeof store.asked_minor === 'number') {
      var box = el('section', 'store paused');
      box.appendChild(el('h2', 'paused-title', store.merchant + ' costs more than you approved'));
      box.appendChild(el('p', 'reason', 'Its total is ' + money(store.asked_minor) + ', over your ' + money(store.limit_minor)
        + ' limit for this store. Nothing was charged at ' + store.merchant + '.'));
      var waiting = passkey && passkey.store_no === store.store_no;
      var yes = el('button', 'action', waiting ? 'I’ve confirmed with my passkey'
        : 'Confirm ' + money(store.asked_minor) + ' for ' + store.merchant + ' with passkey');
      yes.disabled = busy;
      yes.addEventListener('click', function () {
        if (waiting) act({ action: 'reapprove_store', store_no: store.store_no, store_version: store.version, confirmed: true, presence_ref: passkey.presence_ref });
        else act({ action: 'store_presence', store_no: store.store_no, store_version: store.version, confirmed: true });
      });
      if (waiting) box.appendChild(el('p', 'detail', 'Finish on your passkey screen for ' + money(store.asked_minor) + ' at ' + store.merchant + ', then come back here.'));
      var skip = el('button', 'aux', 'Skip ' + store.merchant);
      skip.disabled = busy;
      skip.addEventListener('click', function () { act({ action: 'skip_store', store_no: store.store_no, store_version: store.version }); });
      box.appendChild(yes);
      box.appendChild(skip);
      return box;
    }
    var row = el('div', 'store-row ' + store.state);
    var left = el('div');
    left.appendChild(el('span', 'merchant', store.merchant));
    var detail = {
      placed: 'The store emails your confirmation.',
      placing: 'Up to ' + money(store.limit_minor),
      approved: 'Up to ' + money(store.limit_minor),
      failed: 'This order didn’t go through.',
      skipped: words(store.reason, store.merchant),
    }[store.state];
    if (detail) left.appendChild(el('p', 'detail', detail));
    row.appendChild(left);
    row.appendChild(el('span', 'badge', { placed: 'Placed', placing: 'Placing…', approved: 'Placing…', failed: 'Didn’t go through', skipped: 'Not placed' }[store.state] || ''));
    return row;
  }

  function renderPlacing() {
    $('loading').hidden = true;
    $('screen').hidden = true;
    $('finish').hidden = true;
    $('placing').hidden = false;
    var approved = (view.stores || []).filter(function (s) { return typeof s.limit_minor === 'number'; });
    var placed = approved.filter(function (s) { return s.state === 'placed'; }).length;
    var done = view.state === 'done';
    $('placingTitle').textContent = done ? 'Your orders' : 'Placing your orders';
    $('placingLede').textContent = placed + ' of ' + approved.length + (approved.length === 1 ? ' order placed' : ' orders placed');
    var list = $('placingStores');
    list.textContent = '';
    approved.forEach(function (s) { list.appendChild(placingNode(s)); });
    $('placingNote').textContent = done ? 'Nothing more can be charged under this approval.'
      : 'This page updates on its own. Unused limit is released when every order finishes.';
    if (poll) clearTimeout(poll);
    poll = done ? null : setTimeout(function () {
      poll = null;
      if (!busy) call({ action: 'read' }).then(function (answer) {
        if (answer.ok) { view = answer.data; render(); } else if (answer.status === 401) timedOut();
        else if (!poll) poll = setTimeout(function () { poll = null; render(); }, POLL_MS);
      });
    }, POLL_MS);
  }

  function render() {
    if (!view) return;
    if (view.state === 'placing' || view.state === 'done') return renderPlacing();
    if (view.state === 'closed') return finish('This basket is closed', 'No order was placed.');
    // The server read the basket and it was never approved: only then may the page say nothing was placed.
    if (view.state === 'expired') return finish('This link has expired', 'Ask in your chat for a new link. No order was placed.');
    $('loading').hidden = true;
    $('screen').hidden = false;
    var open = openStores();
    var items = open.reduce(function (n, s) { return n + (s.lines || []).length; }, 0);
    $('lede').textContent = open.length + (open.length === 1 ? ' store · ' : ' stores · ') + items + (items === 1 ? ' item' : ' items');
    var list = $('stores');
    list.textContent = '';
    (view.stores || []).forEach(function (s) { list.appendChild(storeNode(s)); });
    var primary = $('primary');
    var complete = open.every(function (s) { return (s.lines || []).every(function (l) { return l.variant_id; }); });
    if (view.state === 'approve') {
      $('status').textContent = 'You’ll approve up to';
      $('amount').textContent = money(view.total_limit_minor);
      var waiting = passkey && passkey.store_no === undefined;
      $('detail').textContent = waiting
        ? 'Finish on your passkey screen, then come back here. Nothing is approved until your passkey confirms it.'
        : 'One approval, confirmed with your passkey. Each store charges your card separately, and never more than its limit.';
      primary.textContent = waiting ? 'I’ve confirmed with my passkey' : 'Confirm with passkey';
      primary.disabled = busy;
    } else {
      $('status').textContent = complete ? 'Every option chosen' : 'Choose an option for every item';
      $('amount').textContent = '';
      $('detail').textContent = 'Next, we check each store’s price and stock.';
      primary.textContent = complete ? 'Check prices' : 'Choose every option';
      primary.disabled = busy || !complete;
    }
    $('change').hidden = view.state !== 'approve';
    // On the approval screen the next tap lets the stores charge: "No charge now." would not be true there.
    $('trust').hidden = view.state === 'approve';
    $('change').disabled = busy;
    $('toBrowser').hidden = !inApp;
  }

  function primaryClick() {
    if (!view) return;
    notice('');
    if (view.state === 'approve' && passkey && passkey.store_no === undefined) {
      act({ action: 'approve', version: view.version, confirmed: true, presence_ref: passkey.presence_ref });
    } else if (view.state === 'approve') act({ action: 'presence', version: view.version, confirmed: true });
    else act({ action: 'check', version: view.version });
  }

  function transfer() {
    var dialog = $('transfer');
    $('transferStatus').textContent = 'Getting a link…';
    $('copyRow').hidden = true;
    $('openBrowser').hidden = true;
    dialog.showModal();
    call({ action: 'transfer' }).then(function (answer) {
      if (!answer.ok || typeof answer.data.url !== 'string') { $('transferStatus').textContent = 'Couldn’t get a link. Try again.'; return; }
      $('transferStatus').textContent = '';
      $('transferUrl').value = answer.data.url;
      $('copyRow').hidden = false;
      $('openBrowser').href = answer.data.url;
      $('openBrowser').hidden = false;
    });
  }

  function start() {
    if (!api) return finish('This link isn’t valid', 'Ask in your chat for a new link.');
    var token = /^#b=([A-Za-z0-9._-]{1,2048})$/.exec(location.hash);
    if (history.replaceState) history.replaceState(null, '', location.pathname + location.search);
    if (!token) return finish('This link isn’t valid', 'Ask in your chat for a new link.');
    $('primary').addEventListener('click', primaryClick);
    $('toBrowser').addEventListener('click', transfer);
    $('change').addEventListener('click', function () { notice(''); act({ action: 'edit', version: view.version }); });
    $('notNow').addEventListener('click', function () { $('transfer').close(); });
    $('copy').addEventListener('click', function () {
      var input = $('transferUrl');
      input.select();
      if (navigator.clipboard) navigator.clipboard.writeText(input.value).then(function () { $('copy').textContent = 'Copied'; }).catch(function () {});
    });
    call({ action: 'open', token: token[1] }).then(function (answer) {
      if (answer.status === 401) return timedOut();
      if (!answer.ok) return finish('This basket can’t be shown right now', 'Try the link again in a moment.');
      view = answer.data;
      syncPicks();
      render();
    });
  }

  // An iPhone draws a button's pressed state (`:active`, basket.css) only on a page that listens for touches.
  document.addEventListener('touchstart', function () {}, { passive: true });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
