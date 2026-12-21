// Browser adapter for one buyer and one session. The offline test mounts the real
// element with a stub popup. No session URLs or provider event bodies enter the view model.
import '@shopify/checkout-kit/shop-pay';

const terminal = new Set(['reported', 'ejected', 'error']);

export function mountWallet(root, src, shops) {
  const states = new Map(shops.map((id) => [id, { revision: -1, state: 'pending' }]));
  const wallet = document.createElement('shop-pay');
  const open = document.createElement('button');
  const notice = document.createElement('p');
  notice.setAttribute('role', 'status');
  open.type = 'button';
  open.textContent = 'Review in Shop Pay';
  wallet.setAttribute('log-level', 'none');
  wallet.setAttribute('target', 'popup');
  let session,
    ended = false,
    latest = -1;
  const listeners = [];
  function listen(type, fn) {
    wallet.addEventListener(type, fn);
    listeners.push(() => wallet.removeEventListener(type, fn));
  }

  function render(message, allowOpen = false) {
    const rows = [...states.values()];
    const count = (state) => rows.filter((row) => row.state === state).length;
    const reported = count('reported');
    const left = count('ejected') + count('error');
    if (reported && reported + left === rows.length) ended = true;
    open.disabled = ended || reported > 0 || !allowOpen;
    notice.textContent =
      [
        message,
        reported &&
          'Shop Pay reported ' +
            reported +
            ' of ' +
            rows.length +
            ' orders. Check merchant confirmations before buying again.',
        left && (left === 1 ? 'One store could not continue.' : left + ' stores could not continue.'),
        count('failed') && 'A store is having trouble. Follow the instructions in Shop Pay.',
      ]
        .filter(Boolean)
        .join(' ') || 'Review your order in Shop Pay.';
  }

  function receive({ type, detail }) {
    if (ended || !Array.isArray(detail)) return;
    let changed = false;
    for (const entry of detail) {
      const context = entry?.context;
      if (!context && type === 'error') {
        ended = true;
        break;
      }
      const { sessionId, shopId, revision, status } = context ?? {};
      if (
        typeof sessionId !== 'string' ||
        !sessionId ||
        (session && sessionId !== session) ||
        !Number.isSafeInteger(revision) ||
        revision < 0
      )
        continue;
      if (type === 'error' && shopId == null) {
        if (revision >= latest) {
          ended = true;
          break;
        }
        continue;
      }
      const prior = states.get(shopId);
      if (!prior || revision < prior.revision || terminal.has(prior.state)) continue;
      let state;
      if (status === 'ejected') state = 'ejected';
      else if (type === 'error') state = 'error';
      else if (type === 'complete') {
        if (
          entry.checkout?.status !== 'completed' ||
          typeof entry.checkout.order?.id !== 'string' ||
          !entry.checkout.order.id.trim() ||
          (status && !['active', 'completed'].includes(status))
        )
          continue;
        state = 'reported';
      } else if (status === 'failed') state = 'failed';
      else if (status == null || status === 'active') state = 'active';
      else continue;
      session = sessionId;
      latest = Math.max(latest, revision);
      states.set(shopId, { revision, state });
      changed = true;
    }
    if (ended) render('Shop Pay stopped. Check your order status before trying again.');
    else if (changed) {
      render('');
      if (ended) wallet.close();
    }
  }

  for (const event of ['start', 'update', 'complete', 'error']) listen(event, receive);
  listen('blocked', () => {
    if (!ended) render('Allow popups, then select Review in Shop Pay again.', !session);
  });
  listen('close', () => {
    if (ended) return;
    ended = !!session;
    render(session ? 'Window closed. Check your order status before trying again.' : 'Sign-in closed.', !session);
  });
  open.onclick = () => {
    if (ended || open.disabled) return;
    open.disabled = true;
    try {
      wallet.open();
    } catch {
      ended = true;
      render('Shop Pay could not open. Check your order status before trying again.');
    }
  };
  wallet.src = src;
  notice.textContent = 'Review shipping and totals in Shop Pay before you pay.';
  root.replaceChildren(open, wallet, notice);
  return () => {
    ended = true;
    listeners.forEach((remove) => remove());
    open.onclick = null;
    wallet.close();
    wallet.removeAttribute('src');
    open.remove();
    wallet.remove();
    notice.remove();
  };
}

// Called inside an isolated buyer surface only. Never pass the RPC envelope to a
// production browser. Server-side verification and buyer session binding come first.
export function presentToBuyer(root, prepared, rpc) {
  let dispose = () => root.replaceChildren();
  const outcome = prepared.present(rpc, {
    showWallet(src, shops) {
      dispose = mountWallet(root, src, shops);
    },
    showStores(links) {
      const heading = document.createElement('p');
      heading.textContent = 'Combined checkout is unavailable. Review each store separately.';
      const list = document.createElement('ul');
      for (const { host, url } of links.values()) {
        const item = document.createElement('li');
        const link = document.createElement('a');
        link.textContent = 'Review at ' + host;
        link.href = url;
        link.rel = 'noreferrer noopener';
        link.referrerPolicy = 'no-referrer';
        item.append(link);
        list.append(item);
      }
      root.replaceChildren(heading, list);
    },
  });
  if (outcome === 'unavailable')
    root.textContent = 'Checkout is unavailable. Check your order status before trying again.';
  return dispose;
}
