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

  var REASONS = {
    price_mismatch: 'A price changed at {store}. Check the item again.',
    store_changed: 'Something changed at {store}. Check the item again.',
    choose_option: 'Choose an option for every item.',
    variant_out_of_stock: 'That option is sold out at {store}. Choose another or remove the store.',
    buyer_removed: 'You removed this store.',
    product_unreadable: '{store} didn’t show this item. Remove the store to go on.',
    approval_expired: 'Not placed: the approval ran out. Nothing was charged.',
    buyer_skipped: 'Skipped. Nothing was charged.',
    not_available: '{store} can’t sell this item through checkout. Choose another option or remove the store.',
  };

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
        render();
        if (answer.data.refused) notice(words(answer.data.refused.reason, (storeOf(answer.data.refused.store_no) || {}).merchant));
        return;
      }
      if (answer.status === 401) return finish('This link has expired', 'Ask in your chat for a new link. No order was placed.');
      if (answer.status === 409) return call({ action: 'read' }).then(function (fresh) {
        if (fresh.ok) { view = fresh.data; syncPicks(); render(); notice('This basket changed. Here it is as it is now.'); }
      });
      render();
      notice('Something went wrong. Try again in a moment.');
    });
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

  function lineNode(store, line) {
    var item = el('div', 'line');
    if (!line.model) {
      item.appendChild(el('p', 'name', store.state === 'skipped' ? 'Item ' + line.line_no : 'This item could not be shown'));
      return item;
    }
    var head = el('div', 'line-head');
    head.appendChild(el('p', 'name', line.name));
    var price = typeof line.unit_minor === 'number' ? line.unit_minor
      : ((line.choices.filter(function (c) { return c.id === line.variant_id; })[0] || {}).listed_minor);
    head.appendChild(el('span', 'price', price ? money(price * line.quantity) : ''));
    item.appendChild(head);
    if (line.quantity > 1) item.appendChild(el('p', 'qty', 'Quantity ' + line.quantity + (price ? ' · ' + money(price) + ' each' : '')));
    if (store.state === 'skipped' || view.state !== 'choose') {
      if (line.option && line.option !== 'Default Title') item.appendChild(el('p', 'option', line.option));
      return item;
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
    return item;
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
      var yes = el('button', 'action', 'Approve ' + money(store.asked_minor) + ' for ' + store.merchant);
      yes.disabled = busy;
      yes.addEventListener('click', function () { act({ action: 'reapprove_store', store_no: store.store_no, store_version: store.version }); });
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
      if (!busy) call({ action: 'read' }).then(function (answer) { if (answer.ok) { view = answer.data; render(); } });
    }, POLL_MS);
  }

  function render() {
    if (!view) return;
    if (view.state === 'placing' || view.state === 'done') return renderPlacing();
    if (view.state === 'closed') return finish('This basket is closed', 'No order was placed.');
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
      $('detail').textContent = 'One approval. Each store charges your card separately, and never more than its limit.';
      primary.textContent = open.length > 1 ? 'Approve up to ' + money(view.total_limit_minor) : 'Approve this order';
      primary.disabled = busy;
    } else {
      $('status').textContent = complete ? 'Every option chosen' : 'Choose an option for every item';
      $('amount').textContent = '';
      $('detail').textContent = 'Next, we check each store’s price and stock.';
      primary.textContent = complete ? 'Check prices' : 'Choose every option';
      primary.disabled = busy || !complete;
    }
    $('change').hidden = view.state !== 'approve';
    $('change').disabled = busy;
    $('cancel').disabled = busy;
    $('toBrowser').hidden = !inApp;
  }

  function primaryClick() {
    if (!view) return;
    notice('');
    if (view.state === 'approve') act({ action: 'approve', version: view.version, confirmed: true });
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
    $('cancel').addEventListener('click', function () { $('confirmCancel').showModal(); });
    $('keep').addEventListener('click', function () { $('confirmCancel').close(); });
    $('close').addEventListener('click', function () { $('confirmCancel').close(); act({ action: 'cancel', version: view.version }); });
    $('toBrowser').addEventListener('click', transfer);
    $('change').addEventListener('click', function () { notice(''); act({ action: 'edit', version: view.version }); });
    $('notNow').addEventListener('click', function () { $('transfer').close(); });
    $('copy').addEventListener('click', function () {
      var input = $('transferUrl');
      input.select();
      if (navigator.clipboard) navigator.clipboard.writeText(input.value).catch(function () {});
    });
    call({ action: 'open', token: token[1] }).then(function (answer) {
      if (answer.status === 401) return finish('This link has expired', 'Ask in your chat for a new link. No order was placed.');
      if (!answer.ok) return finish('This basket can’t be shown right now', 'Try the link again in a moment.');
      view = answer.data;
      syncPicks();
      render();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
