/*
 * AgenPas buyer page (docs/agenpas.md). Vanilla JS, no dependencies, served same-origin under a strict CSP.
 *
 * - Reads the purchase id from the path and the link token from the URL fragment (`#t=`, never sent to a server);
 *   clears the fragment and sends the token only in the API's `X-Agenpas-Link` header. An invalid or expired link
 *   is judged by the API (404 / 410) and shown as a friendly screen.
 * - Renders with createElement/textContent only: nothing from the API is ever parsed as HTML.
 * - There is NO card input anywhere: the card is typed only on the payment partner's hosted page, which opens in a
 *   popup (desktop) or a new tab / this tab (mobile and in-app webviews), because it cannot be framed. When the
 *   server says `open_mode: "embed"` (AGENPAS_EMBED_HOSTED_PAGES) it is framed instead.
 * - Polls every second for the first moments after anything happened here (the page opened, a press, the buyer back from the
 *   secure page, a new step), every 2 s for the minutes after, then at the server's poll_after_seconds (2..15 s); backs off
 *   on errors, stops when the purchase is final or the link has expired ("polling", below).
 * - CONSENT (only when the API sends `consent`, i.e. AGENPAS_CONSENT_ENABLED is on and the backend asks for it): before
 *   the card or approval step, links to the terms and the privacy notice, an UNCHECKED checkbox and
 *   "Agree and continue" (disabled until checked, and for a few seconds after the offer is first shown). The click
 *   POSTs {step, offer_id, issued_at} as JSON; the hosted page's button appears only once a later read carries its URL.
 * - IN AN AGENT'S APP (`?in_app=1`, set by the agent that opened this page in its own in-app browser or WebView): on the
 *   steps where a card or passkey screen appears, a small "Trouble paying in this app? Open in your browser" offers
 *   this page's own link (the same token, until it expires) to copy or open in Safari or Chrome. A fallback only:
 *   nothing moves the buyer unless they tap it, and the link it offers never carries `in_app`. Display only.
 */
(function () {
  'use strict';

  var POLL_MIN = 2;
  var FIRST_WAITS_QUIET = 3;
  var POLL_MAX = 15;
  // The buyer has the offer in front of them at least this long before "Agree and continue" works: the backend's own
  // minimum plus a second when the API states it (`consent.min_dwell_seconds`), else 4 s (above the backend's default).
  var CONSENT_DWELL_MS = 4000;
  // An offer is kept while THIS PAGE first saw it less than this long ago (the backend accepts up to 30 minutes). Measured
  // on the page's own clock from when it saw the offer, never from the offer's `issued_at`: a phone's clock can be off.
  var CONSENT_OFFER_MAX_AGE_MS = 25 * 60 * 1000;
  // `/agenpaz/p/` (links from 12-15 on) or `/agenpas/p/` (links sent before): the same page.
  var PATH_RE = /^\/agenpa[sz]\/p\/((?:pp|ap|rp|sp)_[0-9a-f]{24})\/?$/;

  var app = document.getElementById('app');
  var match = PATH_RE.exec(window.location.pathname);
  var TOKEN_KEY = 'agenpas:t:' + (match ? match[1] : '');
  // Given by the browser the buyer began in, on its "another browser" link (`&b=…`): it lets this one show their saved cards
  // for this purchase. Kept with the token, sent only in the `X-Agenpas-Browser` header.
  var HANDOVER_KEY = 'agenpas:b:' + (match ? match[1] : '');
  var HANDOVER_RE = /^[A-Za-z0-9_-]{43}$/;
  // The secure page this tab last sent the buyer to (`pageMark`: its step and a check number, never its address).
  var OPENED_KEY = 'agenpas:o:' + (match ? match[1] : '');
  var handover = '';
  var token = readToken();

  // THE LINK TOKEN. It arrives in the URL FRAGMENT (`#t=…`), which no browser sends to a server, is kept in memory,
  // and is sent only in the `X-Agenpas-Link` header. The fragment is then cleared from the address bar and history.
  // A copy also goes to this tab's sessionStorage (never sent anywhere): on a phone the hosted page often replaces
  // this page in the same tab, and coming back reloads it without the fragment it was opened with.
  function readToken() {
    var fromHash = '';
    var handed = '';
    try {
      var fragment = new URLSearchParams(String(window.location.hash || '').replace(/^#/, ''));
      fromHash = fragment.get('t') || '';
      handed = fragment.get('b') || '';
    } catch (e) {
      fromHash = '';
    }
    if (fromHash) {
      handover = HANDOVER_RE.test(handed) ? handed : '';
      try {
        if (handover) window.sessionStorage.setItem(HANDOVER_KEY, handover);
        else window.sessionStorage.removeItem(HANDOVER_KEY);
      } catch (e) { /* storage blocked: memory only */ }
      try { window.sessionStorage.setItem(TOKEN_KEY, fromHash); } catch (e) { /* storage blocked: memory only */ }
      try {
        window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
      } catch (e) { /* ignore */ }
      return fromHash;
    }
    try {
      handover = (match && window.sessionStorage.getItem(HANDOVER_KEY)) || '';
    } catch (e) { handover = ''; }
    try {
      return (match && window.sessionStorage.getItem(TOKEN_KEY)) || '';
    } catch (e) {
      return '';
    }
  }

  function forgetToken() {
    try {
      [TOKEN_KEY, HANDOVER_KEY, OPENED_KEY].forEach(function (key) { window.sessionStorage.removeItem(key); });
    } catch (e) { /* ignore */ }
  }

  // The cookies of this origin (the Shop session, the remembered browser) go with the reads and writes that can need them:
  // a hosted-page purchase (`rp_`) has neither.
  function cookieMode() {
    return /^(?:pp|sp|ap)_/.test(match[1]) ? 'same-origin' : 'omit';
  }

  var ui = {
    view: null,
    // The buyer tapped "Don't remember" / "Not you?" beside the card step's terms.
    forgetBrowser: false,
    waitingKind: null,
    // "Back from the secure page" (below): when the buyer was sent there from here, whether the window it was in is gone, when they
    // came back, or said they had finished there; the line that then says so; and the page they were on when this tab last held
    // this one.
    openedAt: 0,
    windowGone: false,
    backAt: 0,
    waitingLine: null,
    // "Add card again" (below): when the buyer first came back from the card page they were sent to; the press on its way.
    cardBackAt: 0,
    againBusy: false,
    againRetries: 0,
    againMessage: null,
    openedBefore: readOpened(),
    // The kind of card picked on the card step (no saved card), as in the list: 'new:<network>'.
    kindDraft: null,
    cardAgainUrl: null,
    lastScreen: null,
    popup: null,
    popupTimer: null,
    // The step the open hosted popup is for (its `action.kind`): the page closes the popup once that step is over.
    popupKind: null,
    // The URL loaded into that popup: a re-issued session (same kind, new URL) gets a window of its own (openHosted).
    popupUrl: null,
    // The card page open in it is one that takes only one kind of card: it is the buyer's until they press here (popupIsTheirs).
    popupKept: false,
    // A popup this page opened on the buyer's own Approve tap in the card choice, before the approval page exists:
    // { win, until }. The approval page is loaded into it as soon as a read carries it (no second tap), once.
    pendingPopup: null,
    // The name of the window opened last, and of the popup: by it a window is found again (bringForward). '' for one that can't be.
    freshName: '',
    popupName: '',
    // The card page's window, once its card is in (cardIsIn): the wait before it is touched, and that this wait is over.
    cardInTimer: null,
    cardInDue: false,
    // The buyer went back to their saved cards: the card of the page in that window is not in, and it is left as it always was.
    popupLeft: false,
    // This page asked for a new card, and no choice has been offered since.
    cardAsked: false,
    // What the buyer approved with the press that asked for it: { shown, total, currency }. Null when that press named no amount.
    approvedWith: null,
    // The seal of the address now DRAWN on the page (the API's `ship_to_seal`), or null: what a press was made beside.
    shipToDrawn: null,
    // The one drawn when the card list opened: the list has no address on it, and a new card can be asked for from there.
    shipToSeen: null,
    // The card's and the address's rows on the page, and the line that repeats the card in the bar at the bottom.
    payRow: null,
    shipRow: null,
    dockLine: null,
    dockWidth: null,
    addressNote: null,
    firstWaits: 0,
    image: { state: 'idle', src: null, slot: null },
    pollTimer: null,
    errors: 0,
    stopped: false,
    lastPollAt: 0,
    // When something last happened that the next step may follow in seconds ("polling", below), and when the open popup opened.
    movedAt: 0,
    popupAt: 0,
    // The read under way: { at, timer, over, abort }. And how many of the buyer's presses are (`press`): no read then.
    reading: null,
    pressing: 0,
    noticeEl: null,
    lastJson: null,
    // The address form: what the buyer typed (kept across re-renders, in memory only, never stored), field errors
    // (codes), and whether a submit is in flight.
    address: {},
    addressErrors: {},
    addressMessage: null,
    addressMessageEl: null,
    addressBusy: false,
    // "Change" beside the address (AGENPAS_DELIVERY_CHANGE_ENABLED): the form is open. { seal, before }: the address it was
    // opened beside, and what its fields held then. What is typed is in `address`, as for the form above.
    shipForm: null,
    // Shown above the terms when an address submit was sent back to them (409 consent_required).
    addressConsentNote: null,
    // Sent back to the terms: the form is not drawn again until the buyer accepts them on this page. A second send-back
    // after a fresh acceptance, a second "not requested", or any other refusal of the address closes the step.
    addressSentBack: false,
    addressSentBackCount: 0,
    addressNotRequestedCount: 0,
    // Reads that still show the form (and no terms) while sent back, and when the first one was: after
    // ADDRESS_SENT_BACK_MAX_READS over STUCK_AFTER_MS, closed.
    addressSentBackReads: 0,
    addressSentBackAt: 0,
    addressClosed: false,
    // The consent offer on screen: { step, offer, shownAt, checked, posting, accepted, error, retryAt, button }.
    consent: null,
    latestOffer: null,
    // The card choice (AGENPAS_CARD_PICKER_ENABLED): the card the buyer picked here (a handle, memory only), whether the
    // picker is open and what it has ticked, a POST in flight, its message, its automatic retries, and whether this page
    // confirmed the card (the approval screen then says "Continue to the secure page").
    cardDraft: null,
    cardPickerOpen: false,
    picking: false,
    cardPickerDraft: null,
    cardBusy: false,
    cardMessage: null,
    cardRetries: 0,
    cardConfirmed: false,
    // The radio that had the keyboard before a re-render (a handle): it gets the focus back.
    cardFocus: null,
    addressFocus: null,
    // "Use a saved card", on the step that waits for a new one: a POST in flight or waiting to be sent again, how often it was,
    // its message; that the page is on its way back to the list; and that the new card turned out to be added already.
    savedBusy: false,
    savedRetries: 0,
    savedMessage: null,
    backToCards: false,
    cardAdded: false,
    cardAddedOn: null,
    // The Shop Pay rail: the Shop window this page opened, a sign-in start in flight, its link when no window could be
    // opened, waiting for the sign-in; the review (memory only, never stored), its load, the Pay tap in flight / sent.
    shopWin: null,
    shopBusy: false,
    shopLink: null,
    shopWaiting: false,
    shopMessage: null,
    shopReview: null,
    shopReviewBusy: false,
    shopReviewFailed: false,
    shopPaying: false,
    shopPaid: false,
    shopAcceptedAt: null,
  };

  // ---- tiny DOM helpers ----------------------------------------------------------------------------------------

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function append(parent) {
    for (var i = 1; i < arguments.length; i += 1) {
      if (arguments[i]) parent.appendChild(arguments[i]);
    }
    return parent;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function spinner() {
    var s = el('span', 'spinner');
    s.setAttribute('aria-hidden', 'true');
    return s;
  }

  /** `on`: the press is on its way. The button keeps its colour and shows a spinner (app.css), never "not ready". */
  function busy(button, on) {
    if (on) button.setAttribute('aria-busy', 'true');
    return button;
  }

  var money = window.agenpazFormatMoney;

  function merchantName(view) {
    return view.merchant_domain || 'the store';
  }

  function isHttps(url) {
    try {
      return new URL(url).protocol === 'https:';
    } catch (e) {
      return false;
    }
  }

  // ---- screens -------------------------------------------------------------------------------------------------

  // The words for a store's own quote (the hosted-page rail) are only for a view that says so: `amounts.ceiling` "quote". Every
  // other value, and none, reads the words that are true of a maximum we built ourselves.
  function ceilingOf(view) {
    return (view.amounts || {}).ceiling;
  }
  function storeQuoted(view) {
    return ceilingOf(view) === 'quote';
  }

  // The dark panel: the store, ONE amount, and the item. The amount is the quoted total once the store has priced the
  // cart (the most the buyer approves), the item price before that, and the total charged once the order is placed.
  // Label / amount lines under the hero amount (which is their sum). A line with no amount is left out.
  function breakdown(lines) {
    var list = el('dl', 'hero-parts');
    lines.forEach(function (line) {
      if (!line[1]) return;
      var wrap = el('div', 'hero-part');
      append(wrap, el('dt', null, line[0]), el('dd', null, line[1]));
      list.appendChild(wrap);
    });
    return list;
  }

  var ACTION_FIRST = ['shipping_address', 'add_card', 'shop_sign_in', 'failed', 'refused', 'expired', 'outcome_unknown'];
  function summaryCard(view) {
    var a = view.amounts || {};
    var done = view.screen === 'done';
    // Open: a buyer step may still follow. A HELD purchase ("We're checking with the store") is not open, even while
    // its state is not final: its amount is drawn like a stopped one, and nothing says "you'll approve".
    var open = !done && !view.terminal && view.screen !== 'outcome_unknown';
    var qty = view.quantity || 1;
    var unit = money(a.unit_price_minor, view.currency);
    var items = typeof a.unit_price_minor === 'number' ? money(a.unit_price_minor * qty, view.currency) : null;
    // Only the itemized review on this buyer's Shop Pay screen may replace
    // the earlier quote. Keep every line and the Pay button on the same read.
    var review = view.screen === 'shop_pay_review' && ui.shopReview;
    var partsNow = review && review.promotion_breakdown;
    var quoted = partsNow ? money(partsNow.total_minor, review.currency) : money(a.quoted_total_minor, view.currency);

    // Shop Pay: the store's own total, exactly what the buyer pays (never a maximum they approve).
    // The panel leads only where the buyer decides on the amount (or reads what was charged). Where they have something
    // else to do, or the purchase stopped, that comes first: on a phone the panel is a short summary (`summary-line`).
    // So it is once they went on to a secure page (this page then only waits for it), and all through adding a card.
    var away = (view.action && ui.waitingKind === view.action.kind) || view.screen === 'add_card'
      || Boolean(view.card_choice && view.card_choice.new_card === true && !view.card_choice.confirmed);
    var card = el('section', 'card summary' + (away || (ACTION_FIRST.indexOf(view.screen) >= 0 && !(open && quoted)) ? ' summary-line' : '')
      + (view.screen === 'shipping_address' ? ' summary-compact' : ''));
    if (view.merchant_domain) append(card, el('p', 'hero-store', view.merchant_domain));
    // Done: the total charged, when it could be read (the result card says "See your email receipt" when not).
    var amount = done ? money(a.final_total_minor, view.currency) : (quoted || items);
    if (amount) {
      // The number always says what it is. Before the store prices the cart it is the item price ONLY (shipping and
      // tax are not in it yet), and it is never called a total. On a stopped or held purchase the quoted total is
      // "Quoted total" ("Maximum" for one we built, "Amount" when we can't say which): the buyer may never have approved
      // it, and nothing says it was charged.
      var stopped = storeQuoted(view) ? 'Quoted total' : ceilingOf(view) === 'allowance' ? 'Maximum' : 'Amount';
      // The most the buyer approves is said once: these words lead straight into the one big number. Shop Pay's total is
      // exact, so it never reads "up to".
      var upTo = open && quoted && view.wallet !== 'shop_pay'
        ? (view.state === 'placing' ? 'You approved up to' : "You'll approve up to") : null;
      var label = done ? 'Total charged' : quoted ? (open ? upTo : stopped) : (qty > 1 ? 'Price for ' + qty + ' items' : 'Item price');
      if (label) append(card, el('p', upTo ? 'hero-label hero-label-cap' : 'hero-label', label));
      append(card, el('p', open || done ? 'hero-amount' : 'hero-amount hero-amount-off', amount));
    }
    if (!done) {
      var cp = a.ceiling_parts;
      if (partsNow) {
        append(card, breakdown([
          ['Items', money(partsNow.items_minor, review.currency)],
          ['Item discount', partsNow.item_discount_minor && '−' + money(partsNow.item_discount_minor, review.currency)],
          [partsNow.shipping_discount_minor ? 'Shipping before discount' : 'Shipping', money(review.shipping_minor, review.currency)],
          ['Shipping discount', partsNow.shipping_discount_minor && '−' + money(partsNow.shipping_discount_minor, review.currency)],
          ['Tax', money(partsNow.tax_minor, review.currency)],
          ['Fees', partsNow.fees_minor && money(partsNow.fees_minor, review.currency)],
        ]));
      } else if (quoted && cp) {
        // A maximum we built: what it holds, one line each, adding up to it (the view keeps them only then). The
        // allowances are not the store's shipping and tax: those are in the final total, which may be lower.
        append(card, breakdown([
          [qty > 1 ? 'Items' : 'Item', money(cp.items_minor, view.currency)],
          ['Tax allowance', money(cp.tax_allowance_minor, view.currency)],
          ['Shipping allowance', money(cp.shipping_allowance_minor, view.currency)],
        ]));
      } else if (quoted) {
        // The parts as the store gave them, side by side: no sum is implied (a discount may sit between them).
        var parts = [];
        var shipping = money(a.shipping_minor, view.currency);
        var tax = money(a.tax_minor, view.currency);
        if (items && (shipping || tax)) parts.push('Items ' + items);
        if (shipping) parts.push('Shipping ' + shipping);
        if (tax) parts.push('Tax ' + tax);
        if (parts.length) append(card, el('p', 'hero-sub', parts.join(' · ')));
      } else if (open) {
        // On the approval step itself "before you approve" would be wrong: there it only says the number leaves them out.
        append(card, el('p', 'hero-sub', view.screen === 'approve'
          ? 'Shipping and tax are not included.'
          : storeQuoted(view) ? 'Shipping and tax are added before you approve.' : 'Shipping and tax are not in this price.'));
      }
    }

    var item = el('div', 'hero-item');
    var image = productImageSlot(view);
    if (image) {
      item.className = 'hero-item hero-item-with-image';
      item.appendChild(image);
    }
    var text = el('div', 'hero-item-text');
    append(text, el('p', 'hero-item-name product', view.product_name || 'Your item'));
    var meta = [];
    // "Default Title" is what Shopify calls the only variant of a product with no options: not a choice the buyer made.
    if (view.variant_title && view.variant_title !== 'Default Title') meta.push(view.variant_title);
    if (view.quantity) meta.push('Qty ' + view.quantity);
    if (qty > 1 && unit) meta.push(unit + ' each');
    if (meta.length) append(text, el('p', 'hero-item-meta', meta.join(' · ')));
    item.appendChild(text);
    card.appendChild(item);
    return card;
  }

  // ---- the product image -----------------------------------------------------------------------------------------
  //
  // Only when the view says `product_image` (the backend named an image of the exact variant bought). The page never
  // learns the store's URL: it asks /agenpas/api/p/<id>/image, which the gateway answers with the bytes it fetched
  // itself, and reads them into a data: URL (the CSP allows images from 'self' and data: only; an <img> cannot send
  // the link token header). Asked ONCE per page load; a failure, a wrong type or a size over the cap shows no image.
  // Filled IN PLACE when it arrives: never a re-render, which would reload a framed hosted page in embed mode.
  var IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
  var IMAGE_MAX_BYTES = 2 * 1024 * 1024;
  var IMAGE_DATA_URL_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

  function productImageSlot(view) {
    if (!view.product_image || ui.image.state === 'none') return null;
    var slot = el('div', 'hero-item-image');
    ui.image.slot = slot;
    if (ui.image.state === 'ready') fillImageSlot(slot, ui.image.src);
    else if (ui.image.state === 'idle') loadProductImage();
    return slot;
  }

  function fillImageSlot(slot, src) {
    var img = document.createElement('img');
    img.alt = '';  // the item's name is the text beside it
    img.decoding = 'async';
    img.onerror = function () {
      ui.image = { state: 'none', src: null, slot: null };
      removeImageSlot(slot);
    };
    img.src = src;
    slot.appendChild(img);
  }

  // The slot goes, and its item is drawn as an item without an image again.
  function removeImageSlot(slot) {
    var item = slot && slot.parentNode;
    if (!item) return;
    item.className = 'hero-item';
    item.removeChild(slot);
  }

  function dropImageSlot() {
    var slot = ui.image.slot;
    ui.image = { state: 'none', src: null, slot: null };
    removeImageSlot(slot);
  }

  function loadProductImage() {
    ui.image.state = 'loading';
    fetch('/agenpas/api/p/' + match[1] + '/image', {
      method: 'GET',
      headers: { Accept: IMAGE_TYPES.join(', '), 'X-Agenpas-Link': token },
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    }).then(function (res) {
      // The type is checked on the data: URL below (the blob's type IS the answer's Content-Type).
      if (res.status !== 200) throw new Error('no image');
      return res.blob();
    }).then(function (blob) {
      if (!blob || !blob.size || blob.size > IMAGE_MAX_BYTES) throw new Error('no image');
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onload = function () { resolve(reader.result); };
        reader.onerror = function () { reject(new Error('no image')); };
        reader.readAsDataURL(blob);
      });
    }).then(function (src) {
      if (typeof src !== 'string' || !IMAGE_DATA_URL_RE.test(src)) throw new Error('no image');
      ui.image.state = 'ready';
      ui.image.src = src;
      if (ui.image.slot) fillImageSlot(ui.image.slot, src);
    }).catch(function () {
      dropImageSlot();
    });
  }

  // The one line under a buyer step (card, address form, confirming the total, approval). Only those call it: a
  // result screen, a dead end and a "checking" card never do.
  // - Once there is an amount to approve it is the most the buyer approves: the ceiling line, in the words of what the
  //   amount is (`amounts.ceiling`); an amount we can't name says nothing.
  // - Before that the page shows the item price only, so it promises no ceiling: it says what comes first.
  // - An approval step with no quoted total says neither (there is no amount on the page to be a ceiling).
  function assurance(view, card) {
    var a = view.amounts || {};
    if (money(a.quoted_total_minor, view.currency)) {
      if (storeQuoted(view)) {
        append(card, el('p', 'assure', "The final total can't be more than the amount you approve."));
      } else if (ceilingOf(view) === 'allowance') {
        append(card, el('p', 'assure', "This is the most you're approving, including an allowance for shipping and tax. "
          + "The store's final total may be lower."));
      }
    } else if (view.screen !== 'approve' && view.screen !== 'add_card') { // the card step says one thing: where the card goes
      append(card, el('p', 'assure', storeQuoted(view)
        ? "You'll see the full total before you approve." : "You'll see the most you're approving before you approve."));
    }
    return card;
  }

  // ---- the step's one button, always in view -------------------------------------------------------------------
  //
  // On a phone the button (with the terms agreed to by pressing it) is held at the bottom of the screen, so it is on
  // the first screen whatever is above it (app.css `.dock`). The page keeps that much room at its end (`--dock`): all
  // the rest can be scrolled clear of it.
  //
  // In the bar too: why the last press failed (`says`), and the card while its row is not on the first screen (a low
  // screen). The address is not repeated there (owner, 2026-12-23): it has its own section in the page.
  function dock(node, card, says, change) {
    return node ? append(dockHead(el('div', 'dock'), card, says, change), node) : null;
  }

  // `change`: the card's own Change, beside its line, so another card is one press away on the first screen too.
  function dockHead(bar, card, says, change) {
    ui.dockLine = null;
    if (card && ui.payRow) {
      var line = el('div', 'dock-line');
      var text = el('p', 'dock-line-text');
      // The row itself is what is read aloud: this repeats it for the eye.
      text.setAttribute('aria-hidden', 'true');
      append(text, el('span', 'dock-line-name', 'Pay with'), document.createTextNode(' '), el('bdi', null, card));
      append(line, text, change);
      ui.dockLine = { line: line, row: ui.payRow, shown: false };
      bar.appendChild(line);
    }
    (says || []).forEach(function (node) { append(bar, node); });
    return bar;
  }

  // The card's line is needed only while its row does not fit on the first screen above the bar. Not measurable: shown.
  // Once shown it stays until the page is drawn again or gets another width: a phone's own bars change the height mid-scroll.
  function fitDockLine(drawn) {
    var it = ui.dockLine;
    if (!it) return;
    var width = window.innerWidth;
    var held = !window.getComputedStyle || window.getComputedStyle(drawn).position !== 'static';
    var stays = it.shown && ui.dockWidth === width;
    ui.dockWidth = width;
    it.line.hidden = !stays; // measured without it
    it.shown = held && (stays || !it.row.getBoundingClientRect
      || it.row.getBoundingClientRect().bottom + (window.scrollY || 0) > window.innerHeight - drawn.offsetHeight);
    it.line.hidden = !it.shown;
  }

  /** The buyer is asked to check another address: its row is brought clear of the bar, once, when that address is drawn. */
  function showChangedAddress() {
    var n = ui.addressNote;
    if (!n || !n.seal || n.brought || !ui.shipRow) return;
    n.brought = true;
    if (ui.shipRow.scrollIntoView) ui.shipRow.scrollIntoView({ block: 'nearest' });
  }

  function fitDock() {
    var root = document.documentElement;
    if (!root || !root.style || !root.style.setProperty) return;
    var drawn = document.querySelector ? document.querySelector('.dock') : null;
    if (drawn) fitDockLine(drawn);
    root.style.setProperty('--dock', (drawn && drawn.offsetHeight ? drawn.offsetHeight : 0) + 'px');
    if (typeof window.ResizeObserver !== 'function' || drawn === ui.dockWatched) return;
    // Its height changes with the width of the page and with an error under the button.
    if (!ui.dockWatch) ui.dockWatch = new window.ResizeObserver(fitDock);
    ui.dockWatch.disconnect();
    ui.dockWatched = drawn;
    if (drawn) ui.dockWatch.observe(drawn);
  }
  if (window.addEventListener) window.addEventListener('resize', fitDock);

  function hostedButton(view, label) {
    var action = view.action;
    if (!action || !isHttps(action.url)) return null;
    var link = el('a', 'btn btn-primary', label);
    link.href = action.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('referrerpolicy', 'no-referrer');
    link.addEventListener('click', function (ev) { openHosted(action, ev); });
    return link;
  }

  function hostedFrame(view) {
    var action = view.action;
    if (!action || !isHttps(action.url)) return null;
    var frame = el('iframe', 'hosted-frame');
    frame.src = action.url;
    frame.title = action.kind === 'card_binding' ? "Payment partner's secure card page" : "Payment partner's secure approval page";
    frame.setAttribute('referrerpolicy', 'no-referrer');
    // No top-navigation token: a framed hosted page can never navigate the buyer's AgenPas tab away.
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups');
    frame.setAttribute('allow', 'publickey-credentials-get; publickey-credentials-create');
    return frame;
  }

  // ---- back from the secure page --------------------------------------------------------------------------------
  //
  // The purchase hears of the new card or the approval a few seconds after the buyer has finished. Until then this page must
  // not look as if they had done nothing: "Waiting for your approval" reads as "it did not work", and the step's own button as
  // "do it again". So for the first moments after they come back the page says that it is CHECKING; then it waits as before.
  // On a phone the secure page often takes this page's place, and coming back loads this one afresh: it finds in the tab's own
  // storage that the buyer was sent to this very page, and waits for them instead of offering the step again.
  //
  // All this is said in the bar, above the buttons: on a phone nothing behind the bar is seen without scrolling.
  //
  // A CARD THAT IS DECLINED THERE IS NEVER HEARD OF HERE. The secure page tells the buyer; the purchase goes on hearing "not yet"
  // (staging, 2026-12-24) until that page's time is over, 15 minutes. So the approval step says what to do then, all the while the
  // secure page is open or was (`opts.help`). It has to be true for a buyer who approved as well: nobody can tell the two apart.
  var CHECKING_FOR_MS = 15 * 1000;
  // An approval may be heard of only this long after its page was opened: a Mastercard's is first asked for after 30 s.
  var APPROVAL_HEARD_MS = 40 * 1000;
  // Nobody is told to wait a few minutes when that page, or this page's own link, has less time left than this (`opts.helpLate`).
  var LATE_MS = 5 * 60 * 1000;

  function readOpened() {
    try { return (match && window.sessionStorage.getItem(OPENED_KEY)) || ''; } catch (e) { return ''; }
  }

  /** Tells one secure page from another. Not its address, which opens it. */
  function pageMark(action) {
    var n = 0;
    for (var i = 0; i < action.url.length; i += 1) n = (n * 31 + action.url.charCodeAt(i)) % 4294967291;
    return action.kind + ' ' + n;
  }

  /** The buyer is on this secure page from now on. */
  function sentTo(action) {
    ui.waitingKind = action.kind;
    ui.openedAt = Date.now();
    ui.windowGone = false;
    ui.backAt = 0;
    ui.cardBackAt = 0;
    ui.againMessage = null;
    try { window.sessionStorage.setItem(OPENED_KEY, pageMark(action) + ' ' + ui.openedAt); } catch (e) { /* storage blocked: this page's life only */ }
  }

  /**
   * The buyer is back. `how`: 'said' when they pressed "I've finished", whatever window is still open; 'closed' when the window this
   * page opened is gone; nothing when this tab is in view again. That may be from the secure page or from anywhere, so it is a check
   * each time; but not once their window is gone: they were not there. Gone while they looked at this tab, that is: a page that cuts
   * itself off (Cross-Origin-Opener-Policy) makes its window say `closed` too, and they may be in it.
   */
  function checking(how) {
    if (!ui.waitingKind || (how !== 'said' && ui.popup && !windowClosed(ui.popup)) || (!how && ui.windowGone)) return;
    if (how === 'closed' && document.visibilityState === 'visible') ui.windowGone = true;
    ui.backAt = Date.now();
    backFromCard();
    tellWaiting();
  }

  /** The first step this page draws, loaded afresh: the one the buyer was sent to from here before. */
  function backFromBefore(view) {
    if (!ui.openedBefore || !view.action) return;
    var kept = /^(\S+ \d+)(?: (\d+))?$/.exec(ui.openedBefore); // without the time: kept by the page before this one
    if (kept && view.action.open_mode !== 'embed' && isHttps(view.action.url) && pageMark(view.action) === kept[1]) {
      ui.waitingKind = view.action.kind;
      ui.openedAt = Number(kept[2] || 0);
      ui.backAt = Date.now();
      backFromCard();
    }
    ui.openedBefore = '';
  }

  function waitingBlock(text) {
    return append(el('div', 'waiting'), spinner(), el('p', 'waiting-text', text));
  }

  /** The secure page is open, or was: `opts.waiting`, or `opts.checking` while the buyer has just come back from it. And `opts.help`. */
  function secureBlock(view, opts) {
    var ends = [view.action.expires_at, view.link_expires_at].map(Date.parse).filter(isFinite);
    var late = cardIsLate(view);
    if (view.card_page_again && view.card_page_again.again === 'yes' && !late) opts = cardHelp(opts);
    var line = ui.waitingLine = { node: el('p', 'waiting-text'), help: opts.help ? el('p', 'fine waiting-help') : null, says: opts,
      until: Math.min.apply(null, ends), late: late };
    line.node.setAttribute('role', 'status');
    tellWaiting(true);
    return [append(el('div', 'waiting'), spinner(), line.node), line.help];
  }

  function tellWaiting(drawing) {
    var line = ui.waitingLine;
    if (!line) return;
    if (drawing !== true && !ui.stopped && line.late !== cardIsLate(ui.view)) { // the bar has another button from now on
      render();
      return;
    }
    var again = ui.view && ui.waitingKind === 'card_binding' ? ui.view.card_page_again : null;
    var checks = within(CHECKING_FOR_MS, ui.backAt) || (again && within(CARD_HEARD_MS, ui.cardBackAt))
      || (ui.backAt > 0 && ui.waitingKind === 'approval' && within(APPROVAL_HEARD_MS, ui.openedAt));
    setText(line.node, checks ? line.says.checking : !line.late ? line.says.waiting
      : again.again === 'no' ? "Your card hasn't come through, and you haven't been charged. Go back to the chat to start again."
        : "Your card hasn't come through yet. If it wasn't added, add it again.");
    if (line.help) setText(line.help, line.until - Date.now() < LATE_MS ? line.says.helpLate : line.says.help);
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  // While the secure page is open, what this page says of it and what the buyer can do here is in the bar like every step's button.
  function waitingBar(view, opts) {
    var says = secureBlock(view, opts);
    if (ui.againMessage) says.push(alertLine(ui.againMessage));
    if (ui.waitingLine.late && view.card_page_again.again === 'yes') return dock(cardAgainButton(), null, says);
    // After the last page there is none to open again: it is over, and the line says how to go on.
    var again = ui.waitingLine.late ? null : hostedButton(view, 'Open the secure page again');
    if (again) again.className = 'btn btn-secondary';
    if (again && says[1]) {
      // Read aloud with the button, not by itself (the whole page is a live region): most buyers have approved.
      says[1].id = 'waiting-help';
      says[1].setAttribute('aria-hidden', 'true');
      again.setAttribute('aria-describedby', 'waiting-help');
    }
    var check = el('button', 'btn btn-ghost', "I've finished — check now");
    check.type = 'button';
    check.addEventListener('click', function () { checking('said'); pollNow(); });
    return again ? append(dock(again, null, says), check) : dock(check, null, says);
  }

  // ---- "Add card again" ----------------------------------------------------------------------------------------
  //
  // THE PARTNER'S PAGE MAY SAY THAT THE CARD WAS NOT ADDED, AND NOBODY TELLS THE PURCHASE (a Visa's failed check: staging,
  // 2026-12-25, "not yet" for 28 minutes). So once the buyer is back and the card has had time to come through, the bar has one
  // button: another card page. Only while the API offers it (`view.card_page_again`); without it the bar stays as it is.
  // A card that comes through after all is used, whatever was pressed: the backend looks first.

  // The purchase hears of an added card within about 10 seconds of the buyer's last step there. Nobody who did finish is to be
  // asked to do it again.
  var CARD_HEARD_MS = 30 * 1000;

  /** The first time the buyer is back from the card page they were sent to. Looking away and coming back does not start it anew. */
  function backFromCard() {
    if (ui.waitingKind !== 'card_binding' || ui.cardBackAt) return;
    ui.cardBackAt = Date.now();
    setTimeout(tellWaiting, CARD_HEARD_MS + 50);
  }

  /** Not while they have just come back once more: they may have finished only now, and the page is checking. */
  function cardIsLate(view) {
    return Boolean(view && view.card_page_again && ui.waitingKind === 'card_binding' && ui.cardBackAt && !within(CARD_HEARD_MS, ui.cardBackAt)
      && (ui.againBusy || !within(CHECKING_FOR_MS, ui.backAt)));
  }

  /** The buyer may be looking at this page beside that one: how they get to the button. */
  function cardHelp(opts) {
    var text = "If the secure page said your card wasn't added, close it. You can try again here in a moment.";
    return { waiting: opts.waiting, checking: opts.checking, help: text, helpLate: text };
  }

  function cardAgainButton() {
    var button = el('button', 'btn btn-primary', ui.againBusy ? 'Getting the secure page ready…' : 'Add card again');
    button.type = 'button';
    button.disabled = ui.againBusy;
    button.addEventListener('click', askCardAgain);
    return button;
  }

  function askCardAgain() {
    var again = ui.view && ui.view.card_page_again;
    if (ui.againBusy || !again || again.again !== 'yes') return;
    ui.againBusy = true;
    ui.againRetries = 0;
    ui.againMessage = null;
    // The page that is over goes first: beside an open one no window is opened ahead, and only this press can open one.
    closeHostedPopup();
    preOpenHosted('card_binding', null);
    if (ui.pendingPopup) ui.pendingPopup.over = ui.view.action && ui.view.action.url;
    render();
    sendCardAgain(again.number);
  }

  function cardAgainFailed(text) {
    ui.againBusy = false;
    ui.againMessage = text;
    closePendingPopup();
    pollNow();
    render();
  }

  function sendCardAgain(number) {
    if (ui.stopped) return;
    press('/card-page', {
      method: 'POST',
      headers: writeHeaders(null),
      body: JSON.stringify({ number: number }),
      cache: 'no-store',
      credentials: cookieMode(),
    }).catch(function () { return { status: 0, body: null }; }).then(function (r) {
      if (ui.stopped) return; // a read showed the purchase had ended meanwhile
      if (r.status === 200 && r.body && typeof r.body.screen === 'string') {
        ui.againBusy = false;
        // The wait on the page before is over. The window waits for the next one, which a read brings with its address.
        ui.waitingKind = null;
        ui.backAt = 0;
        ui.cardBackAt = 0;
        ui.view = r.body;
        ui.lastJson = viewKey(r.body);
        render();
        if (r.body.terminal) { stop(); forgetToken(); return; }
        schedule(r.body.card_page_again ? POLL_MIN : r.body.poll_after_seconds);
        return;
      }
      if (r.status === 410) { showExpired(r.body && r.body.link_ttl_minutes); return; }
      var refusal = r.body && typeof r.body.error === 'string' ? r.body.error : null;
      var retry = r.status === 0 || r.status === 503 || (r.status === 409 && refusal === 'purchase_busy');
      if (retry && ui.againRetries < BUSY_WAITS_MS.length) {
        setTimeout(function () { sendCardAgain(number); }, BUSY_WAITS_MS[ui.againRetries]);
        ui.againRetries += 1;
        return;
      }
      if (r.status === 409 && refusal !== 'purchase_busy') cardAgainFailed(null); // the purchase moved on: the next read says where to
      else if (r.status === 429) cardAgainFailed('Too many tries. Wait a minute, then try again.');
      else cardAgainFailed("We couldn't do that just now. Try again.");
    });
  }

  // ---- consent -------------------------------------------------------------------------------------------------

  function externalLink(text, url) {
    if (!isHttps(url)) return el('span', null, text);
    var a = el('a', 'legal-link', text);
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.setAttribute('referrerpolicy', 'no-referrer');
    return a;
  }

  function consentReady() {
    var c = ui.consent;
    return Boolean(c && c.checked && !(c.needsPick && !c.network) && !c.posting && !c.accepted && Date.now() >= c.shownAt + c.dwellMs
      && Date.now() >= (c.retryAt || 0));
  }

  function updateConsentButton() {
    var c = ui.consent;
    if (!c || !c.button) return;
    c.button.disabled = !consentReady();
    if (c.button.disabled) c.button.setAttribute('aria-disabled', 'true');
    else c.button.setAttribute('aria-disabled', 'false');
  }

  // A re-check once the dwell (or a 429's wait) is over: the button updates in place, nothing is re-rendered.
  function scheduleConsentCheck() {
    var c = ui.consent;
    if (!c) return;
    var wait = Math.max(c.shownAt + c.dwellMs, c.retryAt || 0) - Date.now();
    if (wait > 0) setTimeout(updateConsentButton, wait + 50);
  }

  function dwellMsOf(offered) {
    var n = offered ? Number(offered.min_dwell_seconds) : NaN;
    return isFinite(n) && n >= 0 && Math.floor(n) === n ? (n + 1) * 1000 : CONSENT_DWELL_MS;
  }

  /**
   * Start again from the newest offer the page has read: the tick is cleared, the dwell restarts, and the next poll
   * re-renders (an answer that differs only in its offer would otherwise not be drawn again).
   */
  function adoptLatestOffer(c, error) {
    if (ui.latestOffer) c.offer = ui.latestOffer;
    if (ui.latestVersions) {
      c.terms_version = ui.latestVersions.terms;
      c.privacy_version = ui.latestVersions.privacy;
    }
    c.checked = false;
    c.accepted = false;
    c.waited = 0;
    c.seenAt = Date.now();
    c.shownAt = Date.now();
    c.dwellMs = ui.latestDwellMs || CONSENT_DWELL_MS;
    c.retryAt = 0;
    c.error = error || null;
    ui.lastJson = null;
    scheduleConsentCheck();
  }

  /** Keep the offer the buyer is reading; a new step (or an offer this page has held too long) starts a new one. */
  function syncConsent(view) {
    var offered = view && view.consent;
    ui.latestOffer = offered && offered.offer ? offered.offer : null;
    ui.latestDwellMs = dwellMsOf(offered);
    ui.latestVersions = offered ? { terms: offered.terms_version, privacy: offered.privacy_version } : null;
    if (!offered) {
      ui.consent = null;
      return;
    }
    var c = ui.consent;
    // New terms (a version moved on) are a new offer too: the kept one names versions the buyer is no longer shown.
    var versionsMoved = Boolean(c) && (c.terms_version !== offered.terms_version || c.privacy_version !== offered.privacy_version);
    if (!c || c.step !== offered.step || !c.offer || versionsMoved || Date.now() - c.seenAt > CONSENT_OFFER_MAX_AGE_MS) {
      var replacing = Boolean(c);
      ui.consent = {
        step: offered.step, offer: offered.offer, seenAt: Date.now(), shownAt: Date.now(), dwellMs: ui.latestDwellMs,
        terms_version: offered.terms_version, privacy_version: offered.privacy_version,
        checked: false, posting: false, accepted: false, error: null, retryAt: 0, button: null, waited: 0,
      };
      // A newer offer for the same answer shape must still be drawn (the poll skips an answer whose key is unchanged).
      if (replacing) ui.lastJson = null;
      scheduleConsentCheck();
      return;
    }
    // Recorded, yet the step is still offered after a few reads and a while: let the buyer agree again rather than wait forever.
    if (c.accepted) {
      c.waited += 1;
      if (c.waited >= 3 && !within(STUCK_AFTER_MS, c.acceptedAt)) adoptLatestOffer(c, 'Please agree once more to continue.');
    }
  }

  // `opts` (the card choice only): { label, onTap, then }. ONE tap agrees AND approves (staging run-through 11-27: a
  // separate "Agree and continue" then "Approve" was one tap too many): `label` replaces "Agree and continue", `onTap`
  // runs inside the buyer's own tap (it opens the approval popup), and `then` runs once the consent is recorded (it
  // posts the card), instead of waiting for the next read to show Approve.
  /** Beside the card step's terms: this browser keeps the buyer's card for their other assistants, unless they say no. */
  function browserNotice(view) {
    if (!view.browser_memory || (ui.consent && ui.consent.accepted)) return null;
    var known = view.browser_memory === 'known';
    var note = append(el('p', 'fine browser-note'), el('span', null, ui.forgetBrowser ? "This browser won't remember your card."
      : known ? 'This browser remembers your card. ' : 'This browser will remember your card, so it also works with your other AI assistants. '));
    note.setAttribute('role', 'status');
    if (ui.forgetBrowser) return note;
    var no = el('button', 'browser-forget', known ? 'Not you?' : "Don't remember");
    no.type = 'button';
    no.addEventListener('click', function () { ui.forgetBrowser = true; render(); });
    note.appendChild(no);
    return note;
  }

  function consentBlock(view, opts) {
    var offered = view.consent;
    var c = ui.consent;
    var says = opts && opts.says ? opts.says : [addressSays()];
    var accepted = Boolean(c && c.accepted);
    // One agreement for the card step too: it says so, and a tick given under the other wording does not count for it.
    var also = (opts && opts.also) || null;
    if (c && !accepted && !c.posting && (c.also || null) !== also) {
      c.also = also;
      c.checked = false;
    }
    // The kind of card picked on the page (`opts.kind`), sent with the card step's terms; not ready while one is still to pick.
    if (c && !c.posting) {
      c.network = (opts && opts.kind) || null;
      c.needsPick = Boolean(opts && opts.needsPick);
    }
    // Accepted: nothing to press until the next read, so no bar, unless there is something to say (the card was refused).
    var box = el('div', accepted && !says.some(Boolean) ? 'consent' : 'consent dock');
    // The card is repeated only beside a button to press.
    dockHead(box, accepted ? null : opts && opts.card, says, opts && opts.change);
    if (accepted) {
      append(box, waitingBlock(opts && opts.thanks ? opts.thanks : offered.step === 'card_binding'
        ? 'Thanks. Getting the secure card page ready…'
        : offered.step === 'wallet_sign_in'
          ? 'Thanks. Opening Shop…'
        : offered.step === 'shipping_address'
          ? 'Thanks. Getting the address form ready…'
          : "Thanks. You'll approve on our payment partner's secure page as soon as it's ready…"));
      return box;
    }
    var intro = el('p', 'consent-intro');
    // What the documents are called on the hosted-page rail: "AgenPaz's" (owner, 2026-12-18; was "Pivota's").
    var named = storeQuoted(view);
    append(intro, el('span', null, (also ? 'Before you add your card and approve, read '
      : offered.step === 'card_binding' ? 'Before you add your card, read '
      : offered.step === 'wallet_sign_in' ? 'Before you sign in to Shop, read '
      : offered.step === 'shipping_address' ? 'Before you give your shipping address, read ' : 'Before you approve, read ')
      + (named ? "AgenPaz's " : 'the ')));
    // No version labels in the sentence (owner, 2026-12-18): each link opens the exact version the acceptance records.
    append(intro, externalLink(named ? 'Terms of Service' : 'terms', offered.terms_url),
      el('span', null, named ? ' and ' : ' and the '), externalLink(named ? 'Privacy Policy' : 'privacy notice', offered.privacy_url), el('span', null, '.'));
    box.appendChild(intro);

    var label = el('label', 'consent-check');
    var input = el('input');
    input.type = 'checkbox';
    input.checked = Boolean(c && c.checked);
    input.addEventListener('change', function () {
      if (!ui.consent) return;
      ui.consent.checked = Boolean(input.checked);
      ui.consent.error = null;
      if (ui.consent.errorEl) ui.consent.errorEl.textContent = '';
      updateConsentButton();
    });
    append(label, input, el('span', null, named ? 'I agree to the Terms of Service and Privacy Policy'
      : 'I agree to the terms and the privacy notice'));
    box.appendChild(label);
    append(box, browserNotice(view));

    var buttonLabel = opts && opts.label ? opts.label : 'Agree and continue';
    // While the terms are recorded the button says what the buyer tapped for (`sending`), the same word as the step after it.
    var button = el('button', 'btn btn-primary', c && c.posting ? (opts && opts.sending) || 'One moment…' : buttonLabel);
    button.type = 'button';
    button.addEventListener('click', function () {
      if (!consentReady()) return;
      var shown = ui.shipToDrawn;
      if (opts && typeof opts.onTap === 'function') opts.onTap(shown);
      if (ui.consent) ui.consent.then = opts && typeof opts.then === 'function' ? opts.then : null;
      submitConsent(shown);
    });
    box.appendChild(busy(button, c && c.posting));
    var errorEl = el('p', 'fine consent-error', c && c.error ? c.error : '');
    errorEl.setAttribute('role', 'status');
    box.appendChild(errorEl);
    if (c) {
      c.button = button;
      c.errorEl = errorEl;
    }
    updateConsentButton();
    return box;
  }

  function consentError(text) {
    var c = ui.consent;
    if (!c) return;
    c.posting = false;
    c.error = text;
    render();
  }

  // `X-Agenpas-Shows`: what this page CAN draw. `X-Agenpas-Shown`: the address that WAS on the page when the buyer pressed
  // (`shown`, taken then: what is drawn may change before the write goes), so a write never goes on beside another, or none.
  function writeHeaders(shown) {
    var headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Agenpas-Link': token, 'X-Agenpas-Shows': 'ship-to' };
    if (shown) headers['X-Agenpas-Shown'] = shown;
    if (handover) headers['X-Agenpas-Browser'] = handover;
    return headers;
  }

  function submitConsent(shown) {
    var c = ui.consent;
    if (!c || !consentReady() || !c.offer) return;
    ui.addressNote = null;
    c.posting = true;
    c.error = null;
    render();
    press('/consent', {
      method: 'POST',
      headers: writeHeaders(shown),
      body: JSON.stringify(ui.view && ui.view.browser_memory && c.step === 'card_binding'
        ? { step: c.step, offer_id: c.offer.id, issued_at: c.offer.issued_at, remember: !ui.forgetBrowser,
          card_network: c.network || undefined }
        : c.also ? { step: c.step, offer_id: c.offer.id, issued_at: c.offer.issued_at, also: c.also }
          : { step: c.step, offer_id: c.offer.id, issued_at: c.offer.issued_at,
            card_network: (c.step === 'card_binding' && c.network) || undefined }),
      cache: 'no-store',
      credentials: ui.view && ui.view.browser_memory && c.step === 'card_binding' ? 'same-origin' : 'omit',
    }).then(function (r) {
      if (ui.consent !== c) return;
      if (r.status === 200) {
        c.posting = false;
        c.accepted = true;
        c.acceptedAt = Date.now();
        if (c.step === 'shipping_address') {
          ui.addressConsentNote = null;
          ui.addressSentBack = false;
        }
        var then = c.then;
        c.then = null;
        if (then) {
          // The card choice's one tap: the terms are recorded, so the card goes now (its own answer is the next view).
          then(shown);
          return;
        }
        render();
        pollNow();
        return;
      }
      // Not recorded: whatever the tap opened for the approval goes, and the card is not sent.
      c.then = null;
      closePendingPopup();
      closeShopWindow();
      if (r.status === 410) {
        showExpired(r.body && r.body.link_ttl_minutes);
        return;
      }
      if (r.status === 404) {
        // Only the API's own JSON answer judges the link. A 404 from a guard in front of it (a plain-text answer with
        // X-Agenpas-Guard, e.g. the consent route switched off) or with no readable body is "not available right now":
        // the link may still be good, so the token is kept.
        var guarded = Boolean(r.guard) || !r.body || typeof r.body.error !== 'string';
        if (!guarded && r.body.error === 'link_invalid') {
          stop();
          forgetToken();
          renderMessage("This link isn't valid", 'Please open the link exactly as the chat gave it to you, or ask the chat for a new one.');
          return;
        }
        if (!guarded && r.body.error === 'not_found') {
          stop();
          renderMessage("We can't find this purchase", 'Go back to the chat to check on it.');
          return;
        }
        consentError("This isn't available right now. Please try again in a little while.");
        return;
      }
      if (r.status === 409 && r.body && r.body.error === 'consent_too_soon') {
        // Nothing changed: the backend wants the offer on screen a little longer. Keep the tick; wait; press again.
        c.retryAt = Date.now() + c.dwellMs;
        scheduleConsentCheck();
        consentError('Just a moment. You can press "Agree and continue" again in a few seconds.');
        return;
      }
      if (r.status === 409 || (r.status === 400 && r.body && r.body.error === 'consent_refused')) {
        // The offer or the terms moved on (or the backend refused this offer): read them again, from the newest
        // offer, and agree again.
        var moved = Boolean(r.body && r.body.error === 'address_changed');
        var again = moved ? null : 'Something changed. Please read the terms again, then agree.';
        if (moved) addressChanged();
        adoptLatestOffer(c, again);
        consentError(again);
        pollNow();
        return;
      }
      if (r.status === 429) {
        // Keep the buyer's tick; let them try again after the wait.
        var wait = Math.min(POLL_MAX, Math.max(POLL_MIN, Number(r.retryAfter) || (r.body && Number(r.body.retry_after_seconds)) || POLL_MIN));
        c.retryAt = Date.now() + wait * 1000;
        scheduleConsentCheck();
        consentError('Too many tries just now. Please wait a moment, then try again.');
        return;
      }
      consentError("We couldn't save that just now. Please try again.");
    }).catch(function () {
      if (ui.consent === c) {
        c.then = null;
        closePendingPopup();
        closeShopWindow();
        consentError("We couldn't save that just now. Please try again.");
      }
    });
  }

  // "Visa ending 4242": the card the purchase's checkout is bound to, only when the API names it (approval and order
  // placed only; the API never sends it anywhere else).
  function cardText(view) {
    var c = view.payment_card;
    if (!c || typeof c.label !== 'string' || !/^[0-9]{4}$/.test(String(c.last4 || ''))) return null;
    return c.label + ' ending ' + c.last4;
  }

  // "Ship to": the name and address the API sends for an approval, each value in its own element (nothing is joined), as
  // text only. Null when the API sends none: the API then offers no approval (screen `address_unavailable`). The buyer's email is
  // under the name, when the API sends it. `change`: with "Change", for the two of them, while the API says they may be corrected.
  function shipToBlock(view, change) {
    var a = view.ship_to;
    if (!a) return null;
    var value = el('dd', 'ship-to');
    [['first_name', 'last_name'], ['line1'], ['line2'], ['city', 'region', 'postal_code'], ['country']].forEach(function (names) {
      var line = null;
      names.forEach(function (name) {
        if (typeof a[name] !== 'string' || !a[name]) return;
        // A space between two parts of a line, as text: what is read aloud or copied does not run them together.
        if (line) line.appendChild(document.createTextNode(' '));
        line = line || value.appendChild(el('span', 'ship-to-line'));
        line.appendChild(el('bdi', 'ship-to-part', a[name]));
      });
      // Under the name: on a phone the end of the address can be below the first screen, and the email is what goes wrong.
      if (view.ship_to_email && names[0] === 'first_name') append(value, append(el('span', 'ship-to-line'), el('bdi', 'ship-to-part', view.ship_to_email)));
    });
    var rows = el('dl', 'rows');
    var row = el('div', change && view.ship_to_change ? 'row card-row' : 'row');
    append(row, el('dt', null, 'Ship to'), value, change && view.ship_to_change ? shipChangeButton(view) : null);
    ui.shipToDrawn = sealOf(view);
    ui.shipRow = row;
    return append(rows, row);
  }

  /** Right after the address it speaks of (in the bar with the button, when there is one): never on a page that shows none. */
  function addressSays() {
    return ui.addressNote && ui.shipRow ? alertLine('Something changed. Check the shipping address, then approve again.') : null;
  }

  function alertLine(text) {
    var note = el('p', 'form-error', text);
    note.setAttribute('role', 'alert');
    return note;
  }

  function sealOf(view) {
    return view.ship_to && typeof view.ship_to_seal === 'string' ? view.ship_to_seal : null;
  }

  // A write was refused because the purchase's address is not the one that was drawn: said beside the next address, and only
  // there. `drawn`: what was on the page. `seal`: the address it is said beside, once that has been read.
  function addressChanged(drawn) {
    ui.addressNote = { screen: ui.view ? ui.view.screen : null, drawn: drawn || ui.shipToDrawn, seal: null };
    ui.cardPickerOpen = false; // the address to check is on the page behind the list
  }

  /** The note ends with its screen and with its address (or when the address is the one that was drawn after all). True: it ended. */
  function followAddressNote(view) {
    var n = ui.addressNote;
    if (!n) return false;
    var seal = sealOf(view);
    if (view.screen === n.screen) {
      if (!n.seal && seal === null) return false;
      if (!n.seal && seal !== n.drawn) {
        n.seal = seal;
        return false;
      }
      if (n.seal && seal === n.seal) return false;
    }
    ui.addressNote = null;
    return true;
  }

  function actionCard(view, opts) {
    var card = el('section', 'card step');
    append(card, el('h1', null, opts.title));
    if (opts.body) append(card, el('p', 'muted', opts.body));
    if (opts.more) append(card, el('p', 'muted', opts.more));
    if (opts.note) append(card, el('p', 'fine', opts.note));
    if (opts.showCard && cardText(view)) {
      var pay = el('dl', 'rows');
      var payRow = el('div', 'row');
      append(payRow, el('dt', null, 'Pay with'), el('dd', null, cardText(view)));
      append(card, append(pay, payRow));
      ui.payRow = payRow;
    }
    if (opts.showCard) append(card, shipToBlock(view));
    // The terms first: no hosted page button exists until a later read carries its URL. On the card step the tap that
    // agrees also opens the card popup (desktop), filled as soon as a read carries the page: no "Add card" tap.
    if (view.consent && !view.action) {
      // A browser that remembers a card may need no card page: none is opened ahead for it.
      card.appendChild(consentBlock(view, view.screen === 'add_card' && view.consent.step === 'card_binding'
        && (view.browser_memory !== 'known' || ui.forgetBrowser)
        ? firstCardTerms(view, card) : { card: opts.showCard && cardText(view) }));
      return card;
    }
    var hosted = view.action && view.action.open_mode !== 'embed' && ui.waitingKind !== view.action.kind
      ? hostedButton(view, opts.button) : null;
    // With a button to press, said in the bar beside it.
    if (!hosted) append(card, addressSays(), opts.showCard ? cardAddedLine() : null);
    if (!view.action) {
      var prep = el('div', 'waiting');
      append(prep, spinner(), el('p', 'waiting-text', 'Getting the secure page ready…'));
      card.appendChild(prep);
      return card;
    }
    if (view.action.open_mode === 'embed') {
      append(card, hostedFrame(view));
      return card;
    }
    if (ui.waitingKind === view.action.kind) {
      append(card, waitingBar(view, opts));
    } else {
      append(card, dock(hosted, opts.showCard && cardText(view), [addressSays(), opts.showCard ? cardAddedLine() : null]));
    }
    if (opts.otherBrowser && !linkExpired()) {
      var other = el('button', 'btn btn-ghost btn-link', 'Open in another browser');
      other.type = 'button';
      other.addEventListener('click', function () { openInAppSheet(true); });
      card.appendChild(other);
    }
    return card;
  }

  // ---- the card choice ------------------------------------------------------------------------------------------

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // The backend's worker looks at a purchase for a moment at a time, and a write that comes just then is refused (as stale or
  // busy): the page sends the same again after each of these waits in turn. The card and the address three times at most.
  var BUSY_WAITS_MS = [700, 1000, 1500, 2000, 2000, 2000];
  var CARD_CHOICE_RETRIES = 3;

  function cardLabel(card) {
    return card.label + (card.last4 ? ' ending ' + card.last4 : '');
  }

  function cardAdded(card) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(card.added_on || ''));
    return m ? 'Added ' + MONTHS[Number(m[2]) - 1] + ' ' + Number(m[3]) : null;
  }

  function hasCard(choice, handle) {
    return choice.cards.some(function (c) { return c.handle === handle; });
  }

  function selectedCard(choice) {
    var picked = null;
    choice.cards.forEach(function (c) { if (!choice.confirmed && ui.cardDraft && c.handle === ui.cardDraft) picked = c; });
    if (picked) return picked;
    choice.cards.forEach(function (c) { if (!picked && c.selected) picked = c; });
    return picked;
  }

  // The buyer's pick is no longer on the list (a card removed, the list changed): never fall back to another card
  // without saying so.
  // "Add a new card" in the picker: a pick of its own (never a card handle, which is 24 hex).
  var NEW_CARD = 'new';
  // Where the partner has a card page of its own for one kind (`view.card_networks`), the list has a line for each kind, picked as
  // 'new:<network>'. Without it: the one line "Add a new card". A partner whose page takes them all sends none (one line again).
  function isNewCard(pick) { return typeof pick === 'string' && (pick === NEW_CARD || pick.indexOf(NEW_CARD + ':') === 0); }
  function kindOf(pick) { return isNewCard(pick) && pick !== NEW_CARD ? pick.slice(NEW_CARD.length + 1) : null; }
  function newCardOptions(view) {
    var kinds = view.card_networks || [];
    if (!kinds.length) return [{ handle: NEW_CARD, label: 'Add a new card', last4: null, added_on: null }];
    return kinds.map(function (k) {
      return { handle: NEW_CARD + ':' + k.network, label: 'Add ' + (/^[AEIOU]/.test(k.label) ? 'an ' : 'a ') + k.label, last4: null, added_on: null };
    });
  }
  function newCardRequest(pick) { return kindOf(pick) ? { new_card: true, card_network: kindOf(pick) } : { new_card: true }; }
  /** One line of the card list. */
  function cardOption(c, picked, disabled, onPick) {
    var option = el('label', picked ? 'card-option selected' : 'card-option');
    var radio = el('input');
    radio.type = 'radio';
    radio.name = 'card';
    radio.value = c.handle;
    radio.checked = picked;
    radio.disabled = disabled;
    radio.addEventListener('change', function () { ui.cardFocus = c.handle; onPick(c.handle); render(); });
    if (ui.cardFocus === c.handle) {
      ui.cardFocus = null;
      setTimeout(function () { radio.focus(); }, 0);
    }
    var text = el('span', 'card-option-text');
    append(text, el('span', 'card-option-label', isNewCard(c.handle) ? c.label : cardLabel(c)));
    var added = isNewCard(c.handle) ? "On our payment partner's secure page" : cardAdded(c);
    if (added) append(text, el('span', 'fine', added));
    return append(option, radio, text);
  }
  /** The card step of a buyer with no saved card: the same list, of kinds only, when there is more than one to pick. */
  function firstCardTerms(view, card) {
    var opts = { onTap: function () { preOpenHosted('card_binding', null); } };
    var options = view.card_networks ? newCardOptions(view) : [];
    if (!options.length) return opts;
    var pick = options.length === 1 ? options[0].handle : options.some(function (o) { return o.handle === ui.kindDraft; }) ? ui.kindDraft : null;
    if (options.length > 1) {
      var box = el('fieldset', 'card-picker');
      box.setAttribute('aria-label', 'Choose a card');
      var asking = Boolean(ui.consent && (ui.consent.posting || ui.consent.accepted));
      options.forEach(function (o) { box.appendChild(cardOption(o, o.handle === pick, asking, function (h) { ui.kindDraft = h; })); });
      card.appendChild(box);
    }
    opts.label = 'Agree and add card';
    opts.sending = 'Adding…';
    opts.kind = kindOf(pick);
    opts.needsPick = true;
    return opts;
  }
  var CARD_PAGE_SOON = 'Getting the secure card page ready…';

  /** The terms of a new card, wherever it is asked for: when the backend takes one agreement for both steps, that one, and
   * (desktop) the card page's window opens on this tap: there is no later one of its own to open it. */
  function newCardTerms(view, opts) {
    opts.label = opts.label || 'Agree and add card';
    opts.sending = 'Adding…';
    opts.thanks = CARD_PAGE_SOON;
    var pick = opts.pick;
    opts.then = function (shown) { submitCardChoice(newCardRequest(pick), shown, opts.approves); };
    if (view.consent.also === 'card_binding') {
      opts.also = view.consent.also;
      opts.onTap = function () { if (!ui.cardBusy) preOpenHosted('card_binding', null, true); };
    }
    return consentBlock(view, opts);
  }

  function forgetVanishedPick(choice, view) {
    if (choice.confirmed) return;
    if (choice.new_card_spent) {
      if (isNewCard(ui.cardDraft)) ui.cardDraft = null;
      if (isNewCard(ui.cardPickerDraft)) ui.cardPickerDraft = null;
    }
    // A kind that is not on the list any more (or "a new card" where the kinds are listed now) is picked again.
    var listed = function (pick) { return newCardOptions(view).some(function (o) { return o.handle === pick; }); };
    if (kindOf(ui.cardDraft) && !listed(ui.cardDraft)) ui.cardDraft = null;
    if (isNewCard(ui.cardPickerDraft) && !listed(ui.cardPickerDraft)) ui.cardPickerDraft = null;
    if (ui.cardDraft && !isNewCard(ui.cardDraft) && !hasCard(choice, ui.cardDraft)) {
      ui.cardDraft = null;
      ui.cardMessage = 'Your saved cards changed. Check the card, then approve again.';
    }
    if (ui.cardPickerDraft && !isNewCard(ui.cardPickerDraft) && !hasCard(choice, ui.cardPickerDraft)) ui.cardPickerDraft = null;
  }

  function cardPicker(view, choice, current) {
    var box = el('fieldset', 'card-picker');
    box.setAttribute('aria-labelledby', 'agenpas-choose-card');
    // Null when only cards added after the buyer came back here are left: they pick one, none is ticked for them.
    var draft = ui.cardPickerDraft || (isNewCard(ui.cardDraft) ? ui.cardDraft : current ? current.handle : null);
    var options = choice.new_card_spent ? choice.cards : choice.cards.concat(newCardOptions(view));
    // Nothing is picked while a new card is being asked for. The way back is on the step that waits for it (savedCardRow).
    var asking = ui.cardBusy || Boolean(ui.consent && (ui.consent.posting || ui.consent.accepted) && choice.consent_pending);
    options.forEach(function (c) {
      box.appendChild(cardOption(c, c.handle === draft, asking, function (h) { ui.cardMessage = null; ui.cardPickerDraft = h; }));
    });
    var fine = el('p', 'fine', 'Saved with our payment partner. We keep its brand and last four digits.');
    // A new card goes straight on to the card page, from here (owner, 2026-12-23): never back to the order first. The
    // approval's terms still come before it (the backend ends a purchase that has a new card and no terms accepted).
    if (view.card_networks && (view.consent || !choice.consent_pending)) {
      // One step (owner, 2026-12-24): the card picked here, saved or new, is approved with here too.
      // Not seen on a screen before this one (a buyer with no card yet starts here): with its "Change", as on that screen.
      if (ui.shipToSeen === null) append(box, shipToBlock(view, true));
      // The amount is on the button that approves it, as on the page without a list, and nowhere else in the bar.
      var upTo = money(view.amounts && view.amounts.quoted_total_minor, view.currency);
      var amount = upTo ? ' ' + upTo : '';
      var note = [ui.cardMessage ? alertLine(ui.cardMessage) : null];
      var fresh = isNewCard(draft);
      var picked = fresh ? newCardRequest(draft) : { handle: draft };
      if (choice.consent_pending) {
        // With no saved card on the list every pick is a new card: the same terms before the pick as after it, so a tick given
        // first is kept.
        return append(box, fine, fresh || !choice.cards.length ? newCardTerms(view, { says: note, pick: draft, label: 'Agree and approve' + amount,
          needsPick: draft === null, approves: approvalOf(view) }) : consentBlock(view, {
          says: note, label: 'Agree and approve' + amount, sending: 'Approving…', needsPick: draft === null,
          onTap: function (shown) { if (!ui.cardBusy) preOpenHosted('approval', shown); },
          then: function (shown) { submitCardChoice(picked, shown); },
        }));
      }
      var go = el('button', 'btn btn-primary', ui.cardBusy ? (fresh ? 'Adding…' : 'Approving…') : 'Approve' + amount);
      go.type = 'button';
      go.disabled = ui.cardBusy || draft === null;
      go.addEventListener('click', function () {
        if (!fresh && !ui.cardBusy) preOpenHosted('approval', ui.shipToDrawn);
        submitCardChoice(picked, ui.shipToDrawn, fresh ? approvalOf(view) : null);
      });
      return append(box, dock(busy(go, ui.cardBusy), null, note), fine);
    }
    if (draft === NEW_CARD && (view.consent || !choice.consent_pending)) {
      // The list opened on a page that was loaded on the card step: no address was drawn on it before. It is, for this press.
      if (ui.shipToSeen === null) append(box, shipToBlock(view));
      var said = ui.cardMessage ? alertLine(ui.cardMessage) : null;
      if (choice.consent_pending) {
        return append(box, fine, newCardTerms(view, { says: [said] }));
      }
      var add = el('button', 'btn btn-primary', ui.cardBusy ? 'Adding…' : 'Add a new card');
      add.type = 'button';
      add.disabled = ui.cardBusy;
      add.addEventListener('click', function () { submitCardChoice({ new_card: true }, ui.shipToDrawn); });
      return append(box, dock(busy(add, ui.cardBusy), null, [said]), fine);
    }
    var use = el('button', 'btn btn-primary', draft === NEW_CARD ? 'Add a new card' : 'Use this card');
    use.type = 'button';
    use.disabled = draft === null;
    use.addEventListener('click', function () {
      ui.cardDraft = draft;
      ui.cardPickerOpen = false;
      ui.cardPickerDraft = null;
      ui.cardMessage = null;
      render();
      toFirstScreen();
    });
    // No Cancel: the card in use is already picked, so this button is the way back too (owner, 2026-12-23).
    return append(box, dock(use), fine);
  }

  /** The card list and the page it gives way to each start at their top, wherever the buyer had scrolled to. */
  function toFirstScreen() {
    if (window.scrollTo) window.scrollTo(0, 0);
  }

  function changeButton(choice, current, className) {
    var change = el('button', className, 'Change');
    change.type = 'button';
    change.setAttribute('aria-label', 'Change card');
    change.disabled = ui.cardBusy;
    change.addEventListener('click', function () {
      ui.cardPickerOpen = true;
      ui.shipToSeen = ui.shipToDrawn;
      ui.cardMessage = null;
      ui.cardPickerDraft = isNewCard(ui.cardDraft) ? ui.cardDraft : current.handle;
      ui.cardFocus = ui.cardPickerDraft;
      render();
      toFirstScreen();
    });
    return change;
  }

  function chooseCardCard(view) {
    var choice = view.card_choice;
    forgetVanishedPick(choice, view);
    // A choice still open: whatever an earlier approval on this page did, this one is not confirmed yet.
    if (!choice.confirmed) ui.cardConfirmed = false;
    var current = selectedCard(choice);
    // Nothing saved to show: the saved cards belong to another browser (or somebody else's), or the buyer has none yet. They are
    // just asked to add one.
    var withheld = (choice.withheld === true || choice.first_card === true) && !choice.confirmed;
    var addOnly = !current && !choice.cards.length && (choice.choose_another === true || withheld);
    if (addOnly && choice.new_card_spent) {
      return noticeCard('No card can be used here', "You haven't been charged. Go back to the chat to start again.");
    }
    // Only cards the buyer has not chosen yet: the list, with none of them ticked.
    if (!current && !addOnly && !choice.confirmed && !isNewCard(ui.cardDraft)) ui.cardPickerOpen = true;
    // No saved card left and more than one kind to add: the list, of the kinds.
    if (addOnly && view.card_networks) ui.cardPickerOpen = true;
    else if (addOnly) {
      ui.cardPickerOpen = false;
      ui.cardDraft = NEW_CARD;
    }
    var quoted = money(view.amounts && view.amounts.quoted_total_minor, view.currency);
    // The buyer picked "Add a new card" here (or already asked for it): the card row says so, and Approve adds it.
    var wantsNew = !choice.confirmed && ui.cardDraft === NEW_CARD;
    var card = el('section', 'card step');
    if (ui.cardPickerOpen && !choice.confirmed && choice.new_card !== true) {
      // Changing the card: the cards, and nothing else, on the first screen. The order is back when one is picked.
      // Approved from here: the order and its total stay on the screen, above the cards.
      ui.picking = !view.card_networks;
      ui.shipToDrawn = ui.shipToSeen;
      var title = el('h1', null, 'Choose a card');
      title.id = 'agenpas-choose-card';
      append(card, title, choice.choose_another ? el('p', 'form-error', 'That card is unavailable. Choose another card to continue.') : null,
        cardPicker(view, choice, current));
      return card;
    }
    if (choice.new_card === true && !choice.confirmed && ui.cardAdded) return progressCard('Your new card was added', 'This page updates on its own.');
    if (choice.new_card === true && !choice.confirmed) {
      // A new card is asked for: this is the card step already, a moment before its page is ready.
      append(card, el('h1', null, 'Add a card'), el('p', 'muted', CARD_WHERE),
        append(el('div', 'waiting'), spinner(), el('p', 'waiting-text', CARD_PAGE_SOON)));
      return card;
    }
    append(card, el('h1', null, withheld ? 'Add a card' : 'Approve your purchase'));
    if (withheld) {
      append(card, el('p', 'muted', CARD_WHERE));
    }
    var gone = !withheld && choice.choose_another ? el('p', 'form-error', addOnly
      ? 'That card is unavailable. Add another card to continue.'
      : 'That card is unavailable. Choose another card to continue.') : null;
    // With a button to press these are said in the bar beside it; without one, here in the page.
    var pressable = !choice.confirmed;
    if (!pressable) append(card, gone);
    // Before the tap nothing is explained: the card row and the button say it (owner, 2026-12-23).
    if (choice.confirmed) {
      append(card, el('p', 'muted', "Next, confirm with Face ID or fingerprint on our payment partner's secure page."), cardAddedLine());
    }
    var rows = el('dl', 'rows');
    var row = el('div', 'row card-row');
    var value = el('dd');
    var named = wantsNew ? 'A new card' : current ? cardLabel(current) : 'Your saved card';
    append(value, el('span', 'card-row-label', named));
    var added = wantsNew ? "You'll add it on the secure page" : !choice.confirmed && current && cardAdded(current);
    if (added) append(value, el('span', 'fine card-row-added', added));
    append(row, el('dt', null, 'Pay with'), value);
    // Change: with more than one card, or to add a new one (never once the new card is asked for).
    var changeable = !addOnly && !choice.confirmed;
    if (changeable) row.appendChild(changeButton(choice, current, 'btn-change'));
    var barChange = changeable ? changeButton(choice, current, 'dock-change') : null;
    if (!withheld) {
      append(card, append(rows, row));
      ui.payRow = row;
    }
    append(card, shipToBlock(view, true));
    if (!pressable) append(card, addressSays());
    if (choice.confirmed) {
      var prep = el('div', 'waiting');
      append(prep, spinner(), el('p', 'waiting-text', 'Getting the secure page ready…'));
      card.appendChild(prep);
      return card;
    }
    var says = [gone, addressSays(), ui.cardMessage ? alertLine(ui.cardMessage) : null];
    // The approval terms first: the card is part of what the buyer approves. Approve appears once they are accepted.
    if (choice.consent_pending) {
      // ONE tap: the terms, the card and (for a saved card) the approval popup, together.
      if (view.consent && wantsNew) {
        // A new card is only added here; its approval, with the amount, is a later step.
        // The buyer's first card: the purchase is approved with it, for the amount on the button.
        card.appendChild(newCardTerms(view, { card: named, change: barChange, says: says,
          label: choice.first_card ? 'Agree and approve' + (quoted ? ' ' + quoted : '') : null,
          approves: choice.first_card ? approvalOf(view) : null }));
      } else if (view.consent) {
        card.appendChild(consentBlock(view, {
          card: named,
          change: barChange,
          says: says,
          label: 'Agree and approve' + (quoted ? ' ' + quoted : ''),
          sending: 'Approving…',
          onTap: function (shown) { if (!ui.cardBusy) preOpenHosted('approval', shown); },
          then: function (shown) { submitCardChoice({ handle: current.handle }, shown); },
        }));
      } else {
        says.forEach(function (node) { append(card, node); });
      }
      return card;
    }
    var approve = el('button', 'btn btn-primary', ui.cardBusy ? (wantsNew ? 'Adding…' : 'Approving…')
      : wantsNew && !choice.first_card ? 'Add card' : 'Approve' + (quoted ? ' ' + quoted : ''));
    approve.type = 'button';
    approve.disabled = ui.cardBusy;
    approve.addEventListener('click', function () {
      // Inside the buyer's own tap (a popup opened later, without one, is blocked): a saved card's approval page is
      // the next step, so its popup is opened now and filled when the page exists.
      var shown = ui.shipToDrawn;
      if (!wantsNew && !ui.cardBusy) preOpenHosted('approval', shown);
      submitCardChoice(wantsNew ? { new_card: true } : { handle: current.handle }, shown, wantsNew && choice.first_card ? approvalOf(view) : null);
    });
    card.appendChild(dock(busy(approve, ui.cardBusy), named, says, barChange));
    return card;
  }

  /** What a press on "Agree and approve $X" approves: null when no amount could be named on it. */
  function approvalOf(view) {
    var total = view.amounts && view.amounts.quoted_total_minor;
    return Number.isSafeInteger(total) && view.currency ? { total: total, currency: view.currency } : null;
  }

  // `choice` is exactly what is sent: {handle} or {new_card: true}; a stale retry sends the same again. `approves`: the amount that
  // was on the button beside a new card (approvalOf), else nothing.
  function submitCardChoice(choice, shown, approves) {
    if (ui.cardBusy) return;
    ui.cardBusy = true;
    ui.cardMessage = null;
    ui.addressNote = null;
    render();
    press('/card-choice', {
      method: 'POST',
      headers: writeHeaders(shown),
      body: JSON.stringify(choice),
      cache: 'no-store',
      credentials: cookieMode(),
    }).then(function (r) {
      ui.cardBusy = false;
      if (r.status === 200 && r.body && typeof r.body.screen === 'string') {
        ui.cardConfirmed = true;
        ui.cardAsked = choice.new_card === true;
        ui.approvedWith = ui.cardAsked && approves ? { shown: shown || null, total: approves.total, currency: approves.currency } : null;
        ui.cardRetries = 0;
        ui.cardPickerOpen = false;
        ui.view = r.body;
        ui.lastJson = viewKey(r.body);
        render();
        if (choice.new_card === true) toFirstScreen();
        if (r.body.terminal) { stop(); forgetToken(); return; }
        schedule(r.body.poll_after_seconds);
        return;
      }
      var refusal = r.status === 409 && r.body && typeof r.body.error === 'string' ? r.body.error : null;
      if (refusal === 'consent_required') {
        // The terms are not on record (yet, or any more): read again, and the page offers them first.
        ui.cardRetries = 0;
        ui.cardMessage = null;
        pollNow();
        render();
        return;
      }
      if (refusal === 'card_choice_stale' && ui.cardRetries < CARD_CHOICE_RETRIES) {
        // Most often the worker is looking at the purchase this very moment: the same card again, shortly.
        ui.cardBusy = true;
        render();
        setTimeout(function () {
          if (ui.stopped) return; // a read showed that the purchase, or its link, ended meanwhile
          ui.cardBusy = false;
          submitCardChoice(choice, shown, approves);
        }, BUSY_WAITS_MS[ui.cardRetries]);
        ui.cardRetries += 1;
        return;
      }
      ui.cardRetries = 0;
      // The card was not taken: no approval page follows, so the popup opened for it goes.
      closePendingPopup();
      if (refusal === 'card_choice_stale' || refusal === 'card_choice_not_offered') {
        ui.cardDraft = null;
        ui.cardMessage = choice && choice.new_card === true
          ? "We couldn't start adding a new card. Check the card, then try again."
          : 'Your saved cards changed. Check the card, then approve again.';
        pollNow();
      } else if (refusal === 'address_changed') {
        addressChanged();
        pollNow();
      } else if (refusal === 'card_choice_closed') {
        ui.cardMessage = null;
        pollNow();
      } else if (r.status === 429) {
        ui.cardMessage = 'Too many tries. Wait a minute, then try again.';
      } else if (r.status === 410) {
        showExpired(r.body && r.body.link_ttl_minutes);
        return;
      } else {
        ui.cardMessage = cardNotTaken(choice);
      }
      render();
    }).catch(function () {
      ui.cardBusy = false;
      closePendingPopup();
      ui.cardMessage = cardNotTaken(choice);
      render();
    });
  }

  // ---- back from "Add a new card" to the saved cards --------------------------------------------------------------
  //
  // One small text link, only on the step that waits for the new card and only while the API says the buyer may go back. The
  // purchase stays the same one: its price is confirmed again, then the list opens. While the backend's worker holds the
  // purchase (a few seconds) the same request goes again. When the new card was added first, the page says
  // so and goes on to its approval.
  var SAVED_CARD_RETRIES = BUSY_WAITS_MS.length;

  /** The last line of the step that waits for the new card, below its button; null on every other step. */
  function savedCardRow(view) {
    if (view.screen !== 'add_card' && !(view.screen === 'choose_card' && view.card_choice && view.card_choice.new_card === true)) return null;
    var gone = ui.backToCards && view.screen === 'add_card'; // back again: no saved card was left to offer
    if (ui.cardAdded || !(view.can_use_saved_card === true || ui.savedBusy || ui.savedMessage || gone)) return null;
    var row = el('div', 'saved-card-row');
    if (ui.savedMessage) append(row, alertLine(ui.savedMessage));
    if (gone && !view.can_use_saved_card) append(row, alertLine("Your saved cards can't be used here. Add a card to continue."));
    if (view.can_use_saved_card !== true && !ui.savedBusy) return row;
    var use = el('button', 'saved-card-open', ui.savedBusy ? 'Getting your saved cards…' : 'Use a saved card');
    use.type = 'button';
    use.disabled = ui.savedBusy;
    use.addEventListener('click', submitSavedCard);
    return append(row, use);
  }

  function cardAddedLine() {
    if (!ui.cardAdded) return null;
    var line = el('p', 'fine card-added', 'Your new card was added.');
    line.setAttribute('role', 'status');
    return line;
  }

  var cardPageOf = function (view) { return (view.action && view.action.url) || null; };

  /** What this page remembers of the way back ends with the step it is about. */
  function followSavedCard(view) {
    var choosing = view.screen === 'choose_card' && view.card_choice && !view.card_choice.confirmed && !view.card_choice.new_card;
    var onTheWay = view.screen === 'add_card' || view.screen === 'confirming_total';
    if (choosing || !(onTheWay || view.screen === 'choose_card' || view.screen === 'approve')
      || (view.screen === 'add_card' && cardPageOf(view) !== ui.cardAddedOn)) ui.cardAdded = false;
    // The new card this page asked for is in: said beside the approval, whose page needs a press of its own (or follows by itself:
    // keepForApproval).
    if (choosing || view.terminal) {
      ui.cardAsked = false;
      ui.approvedWith = null;
    }
    if (ui.cardAsked && view.screen === 'approve') ui.cardAdded = true;
    if (!onTheWay || view.can_use_saved_card === true) ui.backToCards = false;
    if (choosing || view.screen === 'approve' || view.terminal) ui.savedMessage = null;
  }

  function submitSavedCard() {
    if (ui.savedBusy) return;
    ui.savedBusy = true;
    ui.savedRetries = 0;
    ui.savedMessage = null;
    render();
    sendSavedCard();
  }

  function savedCardFailed(text) {
    ui.savedBusy = false;
    ui.savedMessage = text;
    pollNow();
    render();
  }

  function sendSavedCard() {
    if (ui.stopped) return;
    press('/card-choice', {
      method: 'POST',
      headers: writeHeaders(null),
      body: JSON.stringify({ saved_card: true }),
      cache: 'no-store',
      credentials: cookieMode(),
    }).catch(function () { return { status: 0, body: null }; }).then(function (r) {
      if (ui.stopped) return; // a read showed the purchase had ended meanwhile
      if (r.status === 200 && r.body && typeof r.body.screen === 'string') {
        ui.savedBusy = false;
        // The list, with nothing left over from the pick before, and no window waiting for a card page that is not coming. One
        // that shows it is closed as the step is over; not one that takes only one kind of card (popupIsTheirs).
        ui.cardAsked = false;
        ui.approvedWith = null;
        ui.popupLeft = Boolean(ui.popup);
        ui.cardDraft = null;
        ui.cardPickerDraft = null;
        ui.cardPickerOpen = true;
        ui.backToCards = true;
        closePendingPopup();
        ui.view = r.body;
        ui.lastJson = viewKey(r.body);
        render();
        toFirstScreen();
        if (r.body.terminal) { stop(); forgetToken(); return; }
        schedule(r.body.poll_after_seconds);
        return;
      }
      if (r.status === 410) { showExpired(r.body && r.body.link_ttl_minutes); return; }
      var refusal = r.body && typeof r.body.error === 'string' ? r.body.error : null;
      var again = r.status === 0 || r.status === 503 || (r.status === 409 && refusal === 'purchase_busy');
      if (again && ui.savedRetries < SAVED_CARD_RETRIES) {
        setTimeout(sendSavedCard, BUSY_WAITS_MS[ui.savedRetries]);
        ui.savedRetries += 1;
        return;
      }
      if (r.status === 409 && refusal === 'new_card_added') {
        // Said until the order is being placed. The step that waited for it is over: it is not drawn again.
        ui.cardAdded = true;
        ui.cardAddedOn = cardPageOf(ui.view);
        savedCardFailed(null);
      } else if (r.status === 409 && refusal !== 'purchase_busy') savedCardFailed(null); // the purchase moved on: the next read says where to
      else if (r.status === 429) savedCardFailed('Too many tries. Wait a minute, then try again.');
      else savedCardFailed("We couldn't do that just now. Try again.");
    });
  }

  function cardNotTaken(choice) {
    return choice.new_card === true ? "We couldn't start adding a new card. Please try again in a moment."
      : "We couldn't approve that just now. Please try again in a moment.";
  }

  function progressCard(title, body) {
    var card = el('section', 'card step');
    var head = el('div', 'progress-head');
    append(head, spinner(), el('h1', null, title));
    append(card, head, el('p', 'muted', body));
    return card;
  }

  function noticeCard(title, body) {
    var card = el('section', 'card step');
    append(card, el('h1', null, title), el('p', 'muted', body));
    return card;
  }

  /** This approval can't be started any more. One started in time still counts, so the purchase goes on waiting until it ends. */
  function approvalClosed(view) {
    // The backend ends the purchase up to a minute after its time, and only then can the chat start it again: the next full minute
    // after that one, because the seconds are not shown.
    var ends = Math.ceil((Date.parse(view.approval_closed.ends_at) + 60 * 1000) / (60 * 1000)) * 60 * 1000;
    var at = '';
    try { at = isFinite(ends) ? new Date(ends).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''; } catch (e) { /* no time, then */ }
    // Nobody tells this page who approved, who is still at it and who was declined: a line for each.
    return append(noticeCard("It's too late to start this approval", 'Already approved? Stay here: this page updates on its own.'),
      el('p', 'muted', 'Still approving on the secure page? Finish there.'),
      el('p', 'muted', 'Not approved, or was your card declined? Go back to the chat ' + (at ? 'after ' + at : 'in a few minutes')
        + ' and ask to buy it again. Nothing has been charged.'));
  }

  function resultCard(kind, title, body, extra) {
    var card = el('section', 'card step result result-' + kind);
    var icon = el('span', 'result-icon icon-' + kind);
    icon.setAttribute('aria-hidden', 'true');
    append(card, icon, el('h1', null, title), el('p', 'muted', body));
    if (extra) card.appendChild(extra);
    return card;
  }

  function doneCard(view) {
    var order = view.order || {};
    var list = el('dl', 'rows');
    function row(label, value, className) {
      if (!value) return;
      var wrap = el('div', className || 'row');
      append(wrap, el('dt', null, label), el('dd', null, value));
      list.appendChild(wrap);
    }
    var checkoutReference = order.reference && !order.reference_withheld && order.reference_kind === 'checkout';
    if (order.reference_withheld && order.status_url) {
      row('Order number', 'Check the store’s order page or confirmation email.');
    } else {
      row(checkoutReference ? 'Checkout reference' : 'Order number',
        order.reference_withheld ? "Your order number is in the store's confirmation email." : order.reference);
    }
    // The store's own shipping and tax on a purchase whose maximum we built (the A2A rail): the backend keeps them only
    // when they add up to the total charged. A store's quote (the hosted-page rail) is not split here: its parts may not add up to it.
    var am = view.amounts || {};
    if (!order.total_unparsed && am.ceiling === 'allowance' && typeof am.final_total_minor === 'number'
      && typeof am.shipping_minor === 'number'
      && typeof am.tax_minor === 'number' && am.final_total_minor - am.shipping_minor - am.tax_minor >= 0) {
      row('Items', money(am.final_total_minor - am.shipping_minor - am.tax_minor, view.currency));
      row('Shipping', money(am.shipping_minor, view.currency));
      row('Tax', money(am.tax_minor, view.currency));
    }
    row('Total charged', order.total_unparsed
      ? 'See your email receipt'
      : money(view.amounts && view.amounts.final_total_minor, view.currency), 'row row-total');
    row('Paid with', cardText(view));
    row('Store', view.merchant_domain);
    var extra = el('div');
    extra.appendChild(list);
    if (checkoutReference) {
      extra.appendChild(el('p', 'fine', 'The store’s order number may be different. Check your confirmation email.'));
    }
    if (order.status_url && isHttps(order.status_url)) {
      var link = el('a', 'btn btn-secondary', 'View your order at ' + merchantName(view));
      link.href = order.status_url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      extra.appendChild(link);
    }
    extra.appendChild(el('p', 'fine', 'You can go back to the chat now.'));
    return resultCard('done', 'Your order is placed', 'Your order at ' + merchantName(view) + ' is confirmed.', extra);
  }

  function outcomeCard(view) {
    var outcome = view.outcome || {};
    var kind = view.screen === 'outcome_unknown' ? 'checking' : view.screen === 'expired' ? 'ended' : 'stopped';
    var extra = null;
    // Never a retry for an outcome-unknown purchase: the order may already exist.
    // The hint line only when the message does not already say it.
    if (outcome.retry_hint && !outcome.outcome_unknown && !/start again|try again/i.test(outcome.message || '')) {
      extra = el('p', 'back-hint', 'You can go back to the chat to try again.');
    }
    if (view.token_note === true) {
      var note = el('p', 'fine token-note', 'If a one-time payment for this purchase was already set up, it was not cancelled and expires on its own.');
      extra = extra ? append(el('div'), extra, note) : note;
    }
    return resultCard(kind, outcome.title || "This purchase didn't go through", outcome.message || 'Go back to the chat to check what happened.', extra);
  }

  // ---- the shipping address (AGENPAS_COLLECT_SHIPPING) ----------------------------------------------------------
  //
  // A plain form of the fields the purchase is missing. There is NO card field: the card is only ever typed on the
  // payment partner's page. The address goes only to this page's own API (same origin) and is never stored.

  var ADDRESS_FIELDS = {
    email: { label: 'Email', type: 'email', autocomplete: 'email', inputmode: 'email' },
    firstName: { label: 'First name', autocomplete: 'shipping given-name' },
    lastName: { label: 'Last name', autocomplete: 'shipping family-name' },
    phone: { label: 'Phone', type: 'tel', autocomplete: 'shipping tel', inputmode: 'tel' },
    addressLine1: { label: 'Address', autocomplete: 'shipping address-line1' },
    addressLine2: { label: 'Apartment, suite, etc. (optional)', autocomplete: 'shipping address-line2', optional: true },
    city: { label: 'City', autocomplete: 'shipping address-level2' },
    region: { label: 'State', autocomplete: 'shipping address-level1' },
    postalCode: { label: 'ZIP code', autocomplete: 'shipping postal-code' },
    country: { label: 'Country', autocomplete: 'shipping country', options: [['US', 'United States']] },
  };
  // The one country the purchase ships to comes from the backend (`address_request.country`: the purchase's own
  // market); unknown or absent reads as the US, as before. Per country: its name, the region and postcode labels, and
  // the fewest digits a phone number has (a quick check only; the gateway and the backend read it again).
  var MARKETS = {
    US: { name: 'United States', region: 'State', postal: 'ZIP code', phoneDigits: 10 },
    CA: { name: 'Canada', region: 'Province', postal: 'Postal code', phoneDigits: 10 },
    AU: { name: 'Australia', region: 'State / territory', postal: 'Postcode', phoneDigits: 9 },
    NZ: { name: 'New Zealand', region: 'Region', postal: 'Postcode', phoneDigits: 8 },
    SG: { name: 'Singapore', region: 'Region', postal: 'Postal code', phoneDigits: 8 },
    JP: { name: 'Japan', region: 'Prefecture', postal: 'Postal code', phoneDigits: 10 },
    KR: { name: 'South Korea', region: 'Province / city', postal: 'Postal code', phoneDigits: 9 },
    TW: { name: 'Taiwan', region: 'County / city', postal: 'Postal code', phoneDigits: 9 },
    HK: { name: 'Hong Kong', region: 'Area', postal: 'Postal code', phoneDigits: 8 },
  };

  function marketOf(view) {
    var code = view && view.address_request && view.address_request.country;
    return MARKETS[code] ? code : 'US';
  }

  /** A field's label and options for the purchase's country: the region and postcode labels, and the one country. */
  function fieldMeta(field, country) {
    var meta = ADDRESS_FIELDS[field];
    var market = MARKETS[country] || MARKETS.US;
    if (field === 'region') return Object.assign({}, meta, { label: market.region });
    if (field === 'postalCode') return Object.assign({}, meta, { label: market.postal });
    if (field === 'country') return Object.assign({}, meta, { options: [[country, market.name]] });
    return meta;
  }
  // The backend's caps for these two (a2a_shipping_address.MAX_LENGTH); every other field: 200.
  var FIELD_MAX_CHARS = { region: 100, postalCode: 32 };
  var ADDRESS_ORDER = ['email', 'firstName', 'lastName', 'phone', 'addressLine1', 'addressLine2', 'city', 'region', 'postalCode', 'country'];
  var ERROR_TEXT = {
    required: 'This is required.',
    invalid_email: 'Enter a valid email address.',
    invalid_phone: 'Enter a valid phone number.',
    unsupported_country: 'This order can only ship to the country shown.',
    too_long: 'This is too long.',
    invalid_characters: 'Remove the special characters.',
  };

  // Offered beside a whole address (one whose first line is asked for) when the backend does NOT list them: the store's
  // own checkout asks for a state or ZIP if it needs one. Only such an added field is optional; a field the backend
  // lists stays required, whatever it is.
  var ADDRESS_OPTIONAL_COMPANIONS = ['region', 'postalCode'];

  function listedFieldsOf(view) {
    var req = view.address_request || {};
    return Array.isArray(req.fields_missing) ? req.fields_missing : [];
  }

  /** The companions this form adds as optional: not listed by the backend, beside a listed `addressLine1`. */
  function addedOptionalOf(view) {
    var listed = listedFieldsOf(view);
    if (listed.indexOf('addressLine1') < 0) return [];
    return ADDRESS_OPTIONAL_COMPANIONS.filter(function (f) { return listed.indexOf(f) < 0; });
  }

  function addressFieldsOf(view) {
    var shown = listedFieldsOf(view).concat(addedOptionalOf(view));
    return ADDRESS_ORDER.filter(function (f) { return shown.indexOf(f) >= 0; });
  }

  function fieldOptional(field, added) {
    return Boolean(ADDRESS_FIELDS[field].optional) || added.indexOf(field) >= 0;
  }

  /** Client-side checks for a quick answer; the gateway and the backend check again. Returns {field: code}. */
  function checkAddress(fields, values, added, country) {
    var errors = {};
    var code = MARKETS[country] ? country : 'US';
    fields.forEach(function (f) {
      var v = String(values[f] || '').trim();
      if (!v) {
        if (!fieldOptional(f, added || [])) errors[f] = 'required';
        return;
      }
      if (v.length > (FIELD_MAX_CHARS[f] || 200)) errors[f] = 'too_long';
      else if (f === 'email' && !/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(v)) errors[f] = 'invalid_email';
      else if (f === 'phone' && (!/^[0-9+\s\-().]+$/.test(v) || v.replace(/[^0-9]/g, '').length < MARKETS[code].phoneDigits)) errors[f] = 'invalid_phone';
      else if (f === 'country' && v.toUpperCase() !== code) errors[f] = 'unsupported_country';
    });
    return errors;
  }

  function addressInput(field, added, country) {
    var meta = fieldMeta(field, country || 'US');
    var optional = fieldOptional(field, added || []);
    var addedLabel = added && added.indexOf(field) >= 0;
    var id = 'agenpas-' + field;
    // One box per field, its label inside; `field-<name>` sets how wide it sits in a row.
    var wrap = el('div', 'field field-' + field + (ui.addressErrors[field] ? ' field-bad' : ''));
    // The phone is never shown on this page: left empty, the one the store has already stays.
    var name = ui.shipForm && field === 'phone' ? 'New phone' : meta.label;
    var label = el('label', 'field-label', addedLabel ? name + ' (optional)' : name);
    label.setAttribute('for', id);
    var input;
    if (meta.options) {
      input = el('select', 'field-input');
      if (meta.options.length > 1) {
        var blank = el('option', null, 'Choose…');
        blank.value = '';
        input.appendChild(blank);
      }
      meta.options.forEach(function (o) {
        var opt = el('option', null, o[1]);
        opt.value = o[0];
        input.appendChild(opt);
      });
    } else {
      input = el('input', 'field-input');
      input.type = meta.type || 'text';
      if (meta.inputmode) input.setAttribute('inputmode', meta.inputmode);
      input.setAttribute('maxlength', '200');
    }
    input.id = id;
    input.name = field;
    input.setAttribute('autocomplete', meta.autocomplete);
    if (!optional) input.setAttribute('aria-required', 'true');
    input.value = ui.address[field] || (meta.options && meta.options.length === 1 ? meta.options[0][0] : '');
    if (meta.options && meta.options.length === 1) ui.address[field] = input.value;
    var err = null;
    function keep() {
      ui.address[field] = input.value;
      // Corrected: its error goes at once, and with the last one the line in the bar.
      if (!err || checkAddress([field], ui.address, added, country)[field]) return;
      delete ui.addressErrors[field];
      wrap.className = 'field field-' + field;
      wrap.removeChild(err);
      err = null;
      input.removeAttribute('aria-invalid');
      input.removeAttribute('aria-describedby');
      if (Object.keys(ui.addressErrors).length || !ui.addressMessage) return;
      ui.addressMessage = null;
      if (ui.addressMessageEl) ui.addressMessageEl.parentNode.removeChild(ui.addressMessageEl);
      ui.addressMessageEl = null;
    }
    input.addEventListener('input', keep);
    input.addEventListener('change', keep);
    append(wrap, label, input);
    if (ui.addressFocus === field) {
      ui.addressFocus = null;
      setTimeout(function () { input.focus(); }, 0);
    }
    var code = ui.addressErrors[field];
    if (code) {
      var errId = id + '-error';
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', errId);
      err = el('p', 'field-error', ERROR_TEXT[code] || 'Check this field.');
      err.id = errId;
      wrap.appendChild(err);
    }
    return wrap;
  }

  /** The fields and their button. `note`: said above it. */
  function addressForm(fields, added, country, label, note, send) {
    var form = el('form', 'address-form');
    form.setAttribute('novalidate', 'novalidate');
    fields.forEach(function (f) { form.appendChild(addressInput(f, added, country)); });
    append(form, note);
    var submit = el('button', 'btn btn-primary', ui.addressBusy ? 'Saving…' : label);
    submit.type = 'submit';
    if (ui.addressBusy) submit.setAttribute('disabled', 'disabled');
    var msg = ui.addressMessage ? alertLine(ui.addressMessage) : null;
    if (msg) msg.className = 'field-error form-error';
    ui.addressMessageEl = msg;
    form.appendChild(dock(busy(submit, ui.addressBusy), null, [msg]));
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      send();
    });
    return form;
  }

  function addressCard(view) {
    if (ui.addressClosed) {
      return noticeCard("We can't take your address here any more", 'Go back to the chat.');
    }
    // The address step is consent-gated: the terms first, and the form only from a later read (the API then sends
    // `address_request`). Whatever the buyer already typed is kept in memory for it.
    if (view.consent && !view.address_request) {
      var gate = el('section', 'card step');
      append(gate, el('h1', null, 'Where should we send it?'),
        el('p', 'muted', 'Your address goes to ' + merchantName(view) + ' so they can ship your order.'));
      if (ui.addressConsentNote) {
        var note = el('p', 'fine', ui.addressConsentNote);
        note.setAttribute('role', 'status');
        gate.appendChild(note);
      }
      gate.appendChild(consentBlock(view));
      return assurance(view, gate);
    }
    // Sent back to the terms and not accepted again yet: never the form without them (no resend loop).
    if (ui.addressSentBack) {
      return progressCard('Checking the terms…', 'This page updates on its own. What you typed is kept.');
    }
    var fields = addressFieldsOf(view);
    var added = addedOptionalOf(view);
    var prefill = (view.address_request && view.address_request.prefill) || {};
    Object.keys(prefill).forEach(function (k) {
      if (ui.address[k] === undefined && typeof prefill[k] === 'string') ui.address[k] = prefill[k];
    });
    var card = el('section', 'card step');
    append(card, el('h1', null, 'Where should we send it?'),
      el('p', 'muted', 'Your address goes to ' + merchantName(view) + ' so they can ship your order.'));
    // Sent back to the terms (409 consent_required): said here too until the next read shows them.
    var sentBack = ui.addressConsentNote ? el('p', 'fine', ui.addressConsentNote) : null;
    if (sentBack) sentBack.setAttribute('role', 'status');
    card.appendChild(addressForm(fields, added, marketOf(view), 'Continue', sentBack, function () { submitAddress(view, fields, added); }));
    return assurance(view, card);
  }

  /** The button is always in view, the field to correct may not be: the next draw goes to the first one. */
  function focusFirstError(fields) {
    ui.addressFocus = fields.filter(function (f) { return ui.addressErrors[f]; })[0] || null;
  }

  /** What the form sends, or null when a field is wrong (it is then drawn with what to correct). */
  function filledIn(fields, added, country) {
    var errors = checkAddress(fields, ui.address, added, country);
    ui.addressErrors = errors;
    ui.addressMessage = Object.keys(errors).length ? 'Please check the highlighted fields.' : null;
    if (Object.keys(errors).length) {
      focusFirstError(fields);
      render();
      return null;
    }
    var body = {};
    fields.forEach(function (f) {
      var v = String(ui.address[f] || '').trim();
      if (v) body[f] = v;
    });
    return body;
  }

  function submitAddress(view, fields, added) {
    if (ui.addressBusy) return;
    var body = filledIn(fields, added, marketOf(view));
    if (!body) return;
    ui.addressBusy = true;
    render();
    press('/shipping-address', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Agenpas-Link': token, 'X-Agenpas-Shows': 'ship-to' },
      body: JSON.stringify(body),
      cache: 'no-store',
      credentials: 'omit',
    }).then(function (r) {
      ui.addressBusy = false;
      if (r.status === 200 && r.body && typeof r.body.screen === 'string') {
        ui.address = {};
        ui.addressErrors = {};
        ui.addressMessage = null;
        ui.addressConsentNote = null;
        ui.view = r.body;
        ui.lastJson = JSON.stringify(r.body);
        render();
        if (r.body.terminal) { stop(); forgetToken(); return; }
        schedule(r.body.poll_after_seconds);
        return;
      }
      var refusal = r.status === 409 && r.body && typeof r.body.error === 'string' ? r.body.error : null;
      if (refusal === 'consent_required') {
        // The terms for this step are not accepted (yet, or any more): back to them, never the form without them.
        // What the buyer typed stays in memory and fills the form again once they agree; the page says so. Sent back
        // again after a fresh acceptance: the step closes (no loop).
        ui.addressMessage = null;
        ui.addressErrors = {};
        ui.addressSentBackCount += 1;
        if (ui.addressSentBackCount >= 2) {
          ui.addressClosed = true;
        } else {
          ui.addressSentBack = true;
          ui.addressConsentNote = 'Please accept the terms first. What you typed is kept, and the form comes back after you agree.';
        }
        if (ui.consent && ui.consent.step === 'shipping_address') ui.consent = null;
        ui.lastJson = null;
        render();
        pollNow();
        return;
      }
      if (refusal === 'address_not_taken' || (refusal === 'address_not_requested' && ui.addressNotRequestedCount >= 1)) {
        // The address can't be taken here any more (collection turned off, ...), or the step is still not asked for
        // after a fresh read: closed, never a retry loop and never a generic error. Read the purchase again.
        ui.addressMessage = null;
        ui.addressErrors = {};
        ui.addressClosed = true;
        ui.lastJson = null;
        render();
        pollNow();
        return;
      }
      if (refusal === 'address_not_requested') {
        // The purchase is past the address step (or not at it): the next read shows where it is.
        ui.addressNotRequestedCount += 1;
        ui.addressMessage = null;
        ui.addressErrors = {};
        ui.lastJson = null;
        render();
        pollNow();
        return;
      }
      if (r.status === 422) {
        ui.addressErrors = (r.body && r.body.field_errors) || {};
        ui.addressMessage = 'Please check the highlighted fields.';
        focusFirstError(fields);
      } else if (r.status === 409) {
        ui.addressMessage = null;
        ui.addressErrors = {};
        setNotice('We already have your address.');
        pollNow();
      } else if (r.status === 429) {
        ui.addressMessage = 'Too many tries. Wait a minute, then try again.';
      } else if (r.status === 410) {
        showExpired(r.body && r.body.link_ttl_minutes);
        return;
      } else {
        ui.addressMessage = "We couldn't save your address just now. Please try again in a moment.";
      }
      render();
    }).catch(function () {
      ui.addressBusy = false;
      ui.addressMessage = "We couldn't save your address just now. Please try again in a moment.";
      render();
    });
  }

  // ---- "Change" beside the address, before the approval (AGENPAS_DELIVERY_CHANGE_ENABLED) --------------------------
  //
  // The same fields, holding what the page shows, and one button. Nothing was typed over: that button is the way back, and
  // nothing is sent; the link at the top is the way back that keeps the address as it was. The change goes with the seal of the
  // address the form was opened beside, so it never replaces one the buyer has not seen.
  var SHIP_FORM_FIELDS = { email: 'email', first_name: 'firstName', last_name: 'lastName', line1: 'addressLine1', line2: 'addressLine2',
    city: 'city', region: 'region', postal_code: 'postalCode' };
  var SHIP_FORM_OPTIONAL = ['phone', 'region', 'postalCode'];
  var SHIP_FORM_RETRIES = 3;

  function shipChangeButton(view) {
    var change = el('button', 'btn-change', 'Change');
    change.type = 'button';
    change.setAttribute('aria-label', 'Change address and email');
    change.disabled = ui.cardBusy || Boolean(ui.consent && ui.consent.posting);
    change.addEventListener('click', function () {
      var shown = Object.assign({ email: view.ship_to_email }, view.ship_to);
      var before = {};
      Object.keys(SHIP_FORM_FIELDS).forEach(function (k) {
        // One with a letter the page could not draw is typed again, never sent back as the sign that stands for it.
        if (typeof shown[k] === 'string' && shown[k].indexOf('\uFFFD') < 0) before[SHIP_FORM_FIELDS[k]] = shown[k];
      });
      ui.shipForm = { seal: ui.shipToDrawn, before: before };
      ui.address = Object.assign({}, before);
      ui.addressErrors = {};
      ui.addressMessage = null;
      ui.addressNote = null;
      ui.cardMessage = null;
      render();
      toFirstScreen();
    });
    return change;
  }

  function closeShipForm() {
    ui.shipForm = null;
    ui.address = {};
    ui.addressErrors = {};
    ui.addressMessage = null;
    ui.addressBusy = false;
  }

  function shipFormCard(view) {
    var card = el('section', 'card step');
    var back = el('button', 'saved-card-open', 'Back to your order');
    back.type = 'button';
    back.disabled = ui.addressBusy;
    back.addEventListener('click', function () { closeShipForm(); render(); toFirstScreen(); });
    append(card, back, el('h1', null, 'Where should we send it?'));
    card.appendChild(addressForm(ADDRESS_ORDER, SHIP_FORM_OPTIONAL, view.ship_to_change.country, 'Save', null, function () { submitShipForm(view); }));
    return card;
  }

  function submitShipForm(view) {
    if (ui.addressBusy) return;
    var form = ui.shipForm;
    var body = filledIn(ADDRESS_ORDER, SHIP_FORM_OPTIONAL, view.ship_to_change.country);
    if (!body) return;
    if (ADDRESS_ORDER.every(function (f) { return f === 'country' || (body[f] || '') === (form.before[f] || ''); })) {
      closeShipForm();
      render();
      toFirstScreen();
      return;
    }
    ui.addressBusy = true;
    render();
    sendShipForm(form, body, 0);
  }

  function sendShipForm(form, body, retries) {
    if (ui.stopped || ui.shipForm !== form) return; // a read showed that the purchase went on meanwhile
    press('/ship-to', {
      method: 'POST',
      headers: writeHeaders(form.seal),
      body: JSON.stringify(body),
      cache: 'no-store',
      credentials: cookieMode(),
    }).catch(function () { return { status: 0, body: null }; }).then(function (r) {
      if (ui.stopped || ui.shipForm !== form) return;
      if (r.status === 200 && r.body && typeof r.body.screen === 'string') {
        closeShipForm();
        ui.view = r.body;
        ui.lastJson = viewKey(r.body);
        render();
        toFirstScreen();
        if (r.body.terminal) { stop(); forgetToken(); return; }
        schedule(r.body.poll_after_seconds);
        return;
      }
      if (r.status === 410) { showExpired(r.body && r.body.link_ttl_minutes); return; }
      var refusal = r.status === 409 && r.body ? r.body.error : null;
      if (refusal === 'purchase_busy' && retries < SHIP_FORM_RETRIES) {
        // The worker is looking at the purchase this very moment: the same again, shortly.
        setTimeout(function () { sendShipForm(form, body, retries + 1); }, BUSY_WAITS_MS[retries]);
        return;
      }
      ui.addressBusy = false;
      if (refusal === 'address_changed') {
        // Changed in another tab: that one is drawn, for the buyer to check.
        closeShipForm();
        addressChanged(form.seal);
        pollNow();
      } else if (r.status === 409 && refusal !== 'purchase_busy') {
        closeShipForm(); // the purchase moved on: the next read says where to
        pollNow();
      } else if (r.status === 422) {
        ui.addressErrors = (r.body && r.body.field_errors) || {};
        ui.addressMessage = Object.keys(ui.addressErrors).length ? 'Please check the highlighted fields.' : 'Check your address, then try again.';
        focusFirstError(ADDRESS_ORDER);
      } else {
        ui.addressMessage = r.status === 429 ? 'Too many tries. Wait a minute, then try again.'
          : "We couldn't save that just now. Please try again in a moment.";
      }
      render();
    });
  }

  // ---- the Shop Pay rail (pivota-backend ADR-036): sign in to Shop, then review the store's total and Pay -------------

  function isShopAuthorizeUrl(url) {
    if (!isHttps(url)) return false;
    try {
      return new URL(url).hostname === 'accounts.shop.app';
    } catch (e) {
      return false;
    }
  }

  // Opened inside the buyer's own tap (a window opened later, without one, is blocked), filled when the start answers.
  function openShopWindow() {
    var w = null;
    try {
      // A name of its own each time (L6): never another tab's or an earlier sign-in's window, which a page of another
      // origin may have named.
      w = window.open('', 'agenpas_shop_' + Date.now().toString(36) + Math.random().toString(36).slice(2), 'popup=yes,width=480,height=760');
    } catch (e) {
      w = null;
    }
    if (!w) return;
    try { w.opener = null; } catch (e) { /* ignore */ }
    try {
      w.document.title = 'Shop';
      w.document.body.textContent = 'Opening Shop…';
    } catch (e) { /* a window of another origin under that name: it is replaced when the start answers */ }
    ui.shopWin = w;
  }

  function closeShopWindow() {
    var w = ui.shopWin;
    ui.shopWin = null;
    if (w && !windowClosed(w)) {
      try { w.close(); } catch (e) { /* ignore */ }
    }
  }

  function readJson(res) {
    return res.json().catch(function () { return null; }).then(function (b) { return { status: res.status, body: b }; });
  }

  function startShopLogin() {
    if (ui.shopBusy) return;
    ui.shopBusy = true;
    ui.shopMessage = null;
    ui.shopLink = null;
    render();
    fetch('/agenpas/api/p/' + match[1] + '/shop-login', {
      method: 'POST',
      headers: writeHeaders(null),
      body: '{}',
      cache: 'no-store',
      // The answer sets this browser's sign-in cookie (the callback page sends it back): never omitted here.
      credentials: 'same-origin',
      referrerPolicy: 'no-referrer',
    }).then(readJson).then(function (r) {
      ui.shopBusy = false;
      if (r.status === 200 && r.body && isShopAuthorizeUrl(r.body.authorize_url)) {
        var w = ui.shopWin;
        if (w && !windowClosed(w)) {
          try {
            w.location.replace(r.body.authorize_url);
          } catch (e) {
            w.location.href = r.body.authorize_url;
          }
          try { w.focus(); } catch (e) { /* ignore */ }
          ui.shopWaiting = true;
        } else {
          // No window (blocked): the buyer's next tap opens Shop.
          ui.shopLink = r.body.authorize_url;
        }
        render();
        schedule(POLL_MIN);
        return;
      }
      closeShopWindow();
      if (r.status === 410) {
        showExpired(r.body && r.body.link_ttl_minutes);
        return;
      }
      if (r.status === 409 && r.body && r.body.error === 'consent_required') {
        // The terms are not on record (yet, or any more): read again, and the page offers them first.
        pollNow();
        render();
        return;
      }
      ui.shopMessage = r.status === 409
        ? 'This step has moved on. This page updates on its own.'
        : "We couldn't open Shop just now. Please try again in a moment.";
      render();
      if (r.status === 409) pollNow();
    }).catch(function () {
      ui.shopBusy = false;
      closeShopWindow();
      ui.shopMessage = "We couldn't open Shop just now. Please try again in a moment.";
      render();
    });
  }

  function shopSignInCard(view) {
    var card = el('section', 'card step');
    append(card, el('h1', null, 'Pay with Shop Pay'));
    append(card, el('p', 'muted', 'Sign in to Shop to pay with the card and address in your Shop Pay wallet. You see the total before you pay.'));
    if (view.consent && view.shop_step && view.shop_step.consent_pending) {
      card.appendChild(consentBlock(view, {
        label: 'Agree and sign in to Shop',
        sending: 'Opening Shop…',
        onTap: function () { openShopWindow(); },
        then: function () { startShopLogin(); },
      }));
      return card;
    }
    var said = ui.shopMessage ? alertLine(ui.shopMessage) : null;
    if (ui.shopLink) {
      var a = el('a', 'btn btn-primary', 'Continue to Shop');
      a.href = ui.shopLink;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.setAttribute('referrerpolicy', 'no-referrer');
      a.addEventListener('click', function () {
        ui.shopLink = null;
        ui.shopWaiting = true;
        schedule(POLL_MIN);
        setTimeout(render, 0);
      });
      card.appendChild(dock(a, null, [said]));
    } else if (ui.shopWaiting) {
      var box = el('div', 'waiting');
      append(box, spinner(), el('p', 'waiting-text', 'Waiting for your Shop sign-in…'));
      var again = el('button', 'btn btn-secondary', 'Open Shop again');
      again.type = 'button';
      again.addEventListener('click', function () {
        ui.shopWaiting = false;
        openShopWindow();
        startShopLogin();
      });
      append(card, box, dock(again, null, [said]));
    } else {
      var button = el('button', 'btn btn-primary', ui.shopBusy ? 'Opening Shop…' : 'Sign in to Shop');
      button.type = 'button';
      button.disabled = ui.shopBusy;
      button.addEventListener('click', function () {
        openShopWindow();
        startShopLogin();
      });
      card.appendChild(dock(busy(button, ui.shopBusy), null, [said]));
    }
    return card;
  }

  // The review and Pay work only in the browser where the buyer signed in to Shop (its session cookie).
  var SHOP_OTHER_BROWSER = 'For your security, finish paying in the browser where you signed in to Shop.';
  function loadShopReview(note) {
    if (ui.shopReviewBusy) return;
    ui.shopReviewBusy = true;
    ui.shopReview = null;
    ui.shopMessage = note || null;
    fetch('/agenpas/api/p/' + match[1] + '/shop-review', {
      method: 'GET',
      headers: { Accept: 'application/json', 'X-Agenpas-Link': token },
      cache: 'no-store',
      // The buyer's session cookie (set by Shop's sign-in in this browser) goes with it: the link alone is refused.
      credentials: 'same-origin',
      referrerPolicy: 'no-referrer',
    }).then(readJson).then(function (r) {
      ui.shopReviewBusy = false;
      if (r.status === 200 && r.body && Number.isSafeInteger(r.body.total_minor) && typeof r.body.currency === 'string' &&
          (!r.body.promotion_breakdown || (typeof r.body.pay_by === 'string' && Date.parse(r.body.pay_by) > Date.now()))) {
        ui.shopReview = r.body;
      } else if (r.status === 410) {
        showExpired(r.body && r.body.link_ttl_minutes);
        return;
      } else if (r.status === 403 && r.body && r.body.error === 'buyer_session_required') {
        ui.shopReviewFailed = true;
        ui.shopMessage = SHOP_OTHER_BROWSER;
      } else if (r.status === 409 && r.body && r.body.error === 'checkout_changed') {
        ui.shopReviewFailed = true;
        ui.shopMessage = 'The store changed your checkout. Go back to the chat to start again.';
      } else if (r.status === 409) {
        ui.shopReviewFailed = true;
        pollNow();
      } else {
        ui.shopReviewFailed = true;
        ui.shopMessage = "We couldn't get your total from the store just now.";
      }
      render();
    }).catch(function () {
      ui.shopReviewBusy = false;
      ui.shopReviewFailed = true;
      ui.shopMessage = "We couldn't get your total from the store just now.";
      render();
    });
  }

  function submitShopPay(review) {
    if (ui.shopPaying || ui.shopPaid || ui.shopReview !== review) return;
    if (review.promotion_breakdown && !(Date.parse(review.pay_by) > Date.now())) {
      loadShopReview('The offer expired. Review the updated total before paying.');
      render();
      return;
    }
    ui.shopPaying = true;
    ui.shopMessage = null;
    render();
    fetch('/agenpas/api/p/' + match[1] + '/shop-pay', {
      method: 'POST',
      headers: writeHeaders(null),
      body: JSON.stringify({
        total_minor: review.total_minor, currency: review.currency, instrument_label: review.pay_with,
        checkout_fingerprint: review.checkout_fingerprint, terms_version: review.terms_version,
      }),
      cache: 'no-store',
      credentials: 'same-origin',
      referrerPolicy: 'no-referrer',
    }).then(readJson).then(function (r) {
      ui.shopPaying = false;
      if (r.status === 202) {
        ui.shopPaid = true;
        ui.shopAcceptedAt = Date.now();
        render();
        pollNow();
        return;
      }
      if (r.status === 410) {
        showExpired(r.body && r.body.link_ttl_minutes);
        return;
      }
      if (r.status === 403 && r.body && r.body.error === 'buyer_session_required') {
        ui.shopMessage = SHOP_OTHER_BROWSER;
        render();
        return;
      }
      if (r.status === 409 && r.body && r.body.error === 'review_changed') {
        loadShopReview('Something changed. Check your total, then pay again.');
        render();
        return;
      }
      if (r.status === 409) {
        pollNow();
        render();
        return;
      }
      ui.shopMessage = r.status === 429
        ? 'Too many tries just now. Please wait a moment, then try again.'
        : "We couldn't send your payment just now. Nothing was charged. Please try again.";
      render();
    }).catch(function () {
      ui.shopPaying = false;
      // The tap may or may not have been recorded: the next read says which.
      ui.shopMessage = "We couldn't confirm your tap just now. This page updates on its own.";
      render();
      pollNow();
    });
  }

  function shipToLines(shipTo) {
    var s = shipTo || {};
    var name = [s.first_name, s.last_name].filter(Boolean).join(' ');
    var city = [s.address_locality, s.address_region, s.postal_code].filter(Boolean).join(', ');
    return [name, s.street_address, s.extended_address, city, s.address_country].filter(Boolean);
  }

  function shopReviewCard(view) {
    var card = el('section', 'card step');
    append(card, el('h1', null, 'Review and pay'));
    var review = ui.shopReview;
    if (ui.shopPaid) {
      var sent = el('div', 'waiting');
      append(sent, spinner(), el('p', 'waiting-text', 'Placing your order with Shop Pay…'));
      card.appendChild(sent);
      return card;
    }
    if (!review) {
      if (!ui.shopReviewBusy && !ui.shopReviewFailed) loadShopReview();
      if (ui.shopReviewFailed) {
        if (ui.shopMessage) append(card, el('p', 'muted', ui.shopMessage));
        var retry = el('button', 'btn btn-primary', 'Check again');
        retry.type = 'button';
        retry.addEventListener('click', function () { ui.shopReviewFailed = false; loadShopReview(); render(); });
        card.appendChild(dock(retry));
      } else {
        var wait = el('div', 'waiting');
        append(wait, spinner(), el('p', 'waiting-text', 'Getting your total from ' + merchantName(view) + '…'));
        card.appendChild(wait);
      }
      return card;
    }
    // The item and the store's breakdown are in the panel above: here only what the tap pays, where to and with what,
    // all from the store's checkout read just now.
    var total = money(review.total_minor, review.currency);
    var rows = el('dl', 'rows');
    var totalRow = el('div', 'row');
    append(totalRow, el('dt', null, 'Total'), el('dd', null, total));
    rows.appendChild(totalRow);
    var lines = shipToLines(review.ship_to);
    if (lines.length) {
      var shipRow = el('div', 'row');
      var dd = el('dd', 'ship-to');
      lines.forEach(function (line) { append(dd, append(el('span', 'ship-to-line'), el('bdi', 'ship-to-part', line))); });
      append(shipRow, el('dt', null, 'Ship to'), dd);
      rows.appendChild(shipRow);
    }
    var payRow = el('div', 'row');
    append(payRow, el('dt', null, 'Pay with'), el('dd', null, review.pay_with));
    rows.appendChild(payRow);
    card.appendChild(rows);
    ui.payRow = payRow;
    // What the buyer must know before the tap is in the bar with the button, never behind it.
    var says = [ui.shopMessage ? alertLine(ui.shopMessage) : null];
    var shownBefore = view.amounts && view.amounts.quoted_total_minor;
    if (typeof shownBefore === 'number' && view.currency === review.currency && shownBefore !== review.total_minor) {
      says.push(el('p', 'fine', "The store's total is now " + total + ". That's what you pay."));
    }
    var button = el('button', 'btn btn-primary', ui.shopPaying ? 'Paying…' : 'Pay ' + total);
    button.type = 'button';
    button.disabled = ui.shopPaying;
    button.addEventListener('click', function () { submitShopPay(review); });
    card.appendChild(append(dock(busy(button, ui.shopPaying), review.pay_with, says),
      el('p', 'fine', 'Tapping Pay places your order at ' + merchantName(view) + ' with Shop Pay for exactly this total. Your card details stay with Shop.')));
    return card;
  }

  /** The card list alone; a read may close it (the card confirmed elsewhere, or gone), then the step is whole again. */
  function pickingCard(view) {
    if (ui.shipForm) {
      ui.picking = true; // the form, and nothing else, as for the card list
      return assurance(view, shipFormCard(view));
    }
    var card = chooseCardCard(view);
    return ui.picking ? card : assurance(view, card);
  }

  function stepCard(view) {
    var m = merchantName(view);
    var quoted = money(view.amounts && view.amounts.quoted_total_minor, view.currency);
    switch (view.screen) {
      case 'preparing':
        // The A2A rail asks no store here: its price is our own record's. The hosted-page rail (`storeQuoted`) keeps its words.
        return progressCard('Getting your order ready', storeQuoted(view)
          ? 'Checking the price and availability at ' + m + '…' : 'This page updates on its own.');
      case 'add_card':
        if (ui.cardAdded) return progressCard('Your new card was added', 'This page updates on its own.');
        // Where the card number is entered is said once, in the page's footer.
        if (view.card_again) {
          return assurance(view, actionCard(view, {
            title: 'Add your Mastercard once more',
            body: 'Mastercard needs a one-time setup to pay online here. Enter your card again on the secure page.',
            note: "You haven't been charged.",
            button: 'Set up my Mastercard',
            waiting: 'Waiting for your card…',
            checking: 'Checking your card…',
          }));
        }
        if (view.card_retry) {
          return assurance(view, actionCard(view, {
            title: "Your card wasn't added",
            // The partner answers the same for every cause, so the page goes by what the buyer saw. Asked for a passkey and not
            // done with it: the same card works on the next try. Never asked: the card does not support passkeys, or its
            // passkey in this browser belongs to the buyer another assistant brought. The same card would fail again here, unless
            // they link the passkey that is on the device: the partner's page can offer that, not seen on every card page.
            body: "Try again and create a passkey when you're asked, or press \"Link passkey\" if you see it. If you weren't asked, use a different card.",
            note: "You haven't been charged.",
            button: 'Add card',
            otherBrowser: true,
            waiting: 'Waiting for your card…',
            checking: 'Checking your card…',
          }));
        }
        if (view.browser_memory === 'known' && !ui.forgetBrowser) {
          return assurance(view, actionCard(view, {
            title: 'Pay with your saved card',
            body: "We'll look for the card you added in this browser. If it isn't there, you can add one.",
            button: 'Add card',
            waiting: 'Waiting for your card…',
            checking: 'Checking your card…',
          }));
        }
        if (view.card_page_network && view.action) {
          // The partner's own page does not say it (owner's test, 2026-12-24).
          return assurance(view, actionCard(view, {
            title: 'Add your ' + view.card_page_network.label,
            body: 'The next page takes only a ' + view.card_page_network.label + '.',
            button: 'Add card',
            waiting: 'Waiting for your card…',
            checking: 'Checking your card…',
          }));
        }
        return assurance(view, actionCard(view, {
          title: view.consent && view.card_networks && view.card_networks.length > 1 ? 'Choose a card' : 'Add a card',
          body: view.consent && view.card_networks && view.card_networks.length > 1 ? null : CARD_WHERE,
          button: 'Add card',
          waiting: 'Waiting for your card…',
          checking: 'Checking your card…',
        }));
      case 'choose_card':
        return pickingCard(view);
      case 'shop_sign_in':
        return shopSignInCard(view);
      case 'shop_pay_review':
        return shopReviewCard(view);
      case 'confirming_total': {
        // The same: on the A2A rail no store total is asked for, the maximum is ours.
        var confirming = ui.backToCards ? progressCard('Getting your saved cards', 'This page updates on its own.') : storeQuoted(view)
          ? progressCard('Confirming your total', 'Getting the final total from ' + m + ', including shipping and tax…')
          : progressCard('Getting your approval ready', 'This page updates on its own.');
        append(confirming, cardAddedLine());
        // The approval's terms may be accepted while the total is confirmed.
        append(confirming, shipToBlock(view));
        if (view.consent) confirming.appendChild(consentBlock(view));
        return assurance(view, confirming);
      }
      case 'unavailable':
        return noticeCard("This step isn't available right now", 'Please go back to the chat and try again in a little while. This page updates on its own.');
      case 'address_unavailable':
        return noticeCard("We can't show your shipping address right now", 'Go back to the chat. This page updates on its own.');
      case 'details_needed':
        return noticeCard((view.outcome && view.outcome.title) || 'Some details are needed',
          (view.outcome && view.outcome.message) || 'Go back to the chat to continue.');
      case 'approve':
        if (view.approval_closed && !view.action && !view.consent) return approvalClosed(view);
        return assurance(view, actionCard(view, {
          title: 'Approve your purchase',
          body: "With Face ID or fingerprint, on our payment partner's secure page.",
          // The card was confirmed on this page with "Approve": this button only opens the secure page.
          button: ui.cardConfirmed ? 'Continue to the secure page' : quoted ? 'Approve ' + quoted : 'Approve',
          waiting: 'Waiting for your approval…',
          checking: 'Checking your approval…',
          help: 'If the secure page said your card was declined, wait a few minutes, then open it again.',
          helpLate: 'If the secure page said your card was declined, open it again to try once more.',
          showCard: true,
        }));
      case 'authenticate':
        return actionCard(view, {
          title: 'Confirm with your bank',
          body: 'Your bank wants to confirm this purchase on its own secure page.',
          button: 'Continue to your bank',
          waiting: 'Waiting for your bank…',
          checking: 'Checking with your bank…',
        });
      case 'shipping_address':
        return addressCard(view);
      case 'shipping_address_elsewhere':
        return progressCard('We need your shipping address', 'Go back to the chat to add your address. This page updates on its own.');
      case 'parked':
        return progressCard('Getting things ready…', 'This is taking a little longer than usual. This page updates on its own.');
      case 'placing':
        return progressCard('Placing your order at ' + m + '…', 'This usually takes a minute or two. You can keep this page open, or go back to the chat.');
      case 'done':
        return doneCard(view);
      case 'failed':
      case 'refused':
      case 'expired':
      case 'outcome_unknown':
        return outcomeCard(view);
      default:
        return progressCard('Checking on your purchase…', "We're getting the latest from " + m + '. This page updates on its own.');
    }
  }

  function setCheckoutAssistant(name) {
    var suffix = document.getElementById('checkout-assistant');
    var label = document.getElementById('checkout-assistant-name');
    if (!suffix || !label) return; // An older cached shell has no context line.
    label.textContent = name || '';
    suffix.hidden = !name;
  }

  /** Draws the page. A fault while it is drawn never leaves the last screen there for good: the next read draws again, whatever it says. */
  function render() {
    try {
      draw();
    } catch (e) {
      ui.lastJson = null;
      if (window.console && window.console.error) window.console.error(e);
    }
  }

  function draw() {
    var view = ui.view;
    if (!view) return;
    if (view.screen !== ui.lastScreen) {
      moved();
      ui.waitingKind = null;
      ui.backAt = 0;
      ui.lastScreen = view.screen;
      // Forget the previous step, keeping the accepted tap time across placing
      // until a newer review is actually offered.
      ui.shopLink = null;
      ui.shopWaiting = false;
      ui.shopMessage = null;
      ui.shopReview = null;
      ui.shopReviewFailed = false;
      ui.shopPaid = false;
    }
    // Approved, or over, meanwhile: nothing to change here any more.
    if (ui.shipForm && !view.ship_to_change) closeShipForm();
    cardAskedAgain(view);
    backFromBefore(view);
    followSavedCard(view);
    settleWindows(view);
    setCheckoutAssistant(view.agent_display_name);
    clear(app);
    ui.waitingLine = null;
    ui.shipToDrawn = null;
    ui.payRow = null;
    ui.shipRow = null;
    ui.picking = false;
    var summary = summaryCard(view);
    var step = stepCard(view);
    if (ui.picking && summary) summary.className += ' summary-picking';
    append(step, savedCardRow(view));
    append(app, summary, step, noticeEl(), inAppRow(view));
    footFor(view, step);
    fitDock();
    showChangedAddress();
  }

  // ---- in an agent's app: "Open in your browser" (a fallback) ---------------------------------------------------

  var IN_APP = (function () {
    try { return new URLSearchParams(String(window.location.search || '')).get('in_app') === '1'; } catch (e) { return false; }
  })();
  // The steps where a card, passkey or Shop sign-in screen appears: where an embedded view can fail. Not Shop Pay's
  // review (that session belongs to the browser that signed in), and never once the purchase is final.
  var IN_APP_SCREENS = { add_card: true, choose_card: true, approve: true, authenticate: true, shop_sign_in: true };

  function inAppRow(view) {
    if (!IN_APP || !token || !match || view.terminal || !IN_APP_SCREENS[view.screen] || linkExpired()) return null;
    if (view.screen === 'add_card' && view.card_retry) return null; // that step has its own offer
    if (view.approval_closed) return null; // nothing to open there
    if (!ui.inAppRow) {
      ui.inAppRow = el('p', 'in-app-row');
      var open = el('button', 'in-app-open', 'Open in your browser');
      open.type = 'button';
      open.addEventListener('click', function () { openInAppSheet(false); });
      append(ui.inAppRow, el('span', null, 'Trouble paying in this app? '), open);
    }
    return ui.inAppRow;
  }

  // This page's own link, as another browser needs it: the path it was opened on and the token, and (from a remembered
  // browser) the hand-over that shows the buyer's saved cards there for this purchase. Nothing else.
  function browserLink() {
    var given = (ui.view && ui.view.browser_handover) || handover;
    return window.location.origin + window.location.pathname.replace(/\/$/, '') + '#t=' + token + (given ? '&b=' + given : '');
  }

  function linkUntil() {
    var exp = ui.view && ui.view.link_expires_at ? new Date(ui.view.link_expires_at) : null;
    if (!exp || !isFinite(exp.getTime())) return 'for a short time';
    try { return 'until ' + exp.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch (e) { return 'for a short time'; }
  }

  function inAppSheet() {
    if (ui.inAppSheet) return ui.inAppSheet;
    var d = el('dialog', 'in-app-sheet');
    d.setAttribute('aria-labelledby', 'inAppTitle');
    var title = el('h2', null, 'Open in your browser');
    title.id = 'inAppTitle';
    var row = el('div', 'copy-row');
    var input = el('input');
    input.type = 'text';
    input.readOnly = true;
    input.setAttribute('aria-label', 'Link to this purchase');
    input.setAttribute('spellcheck', 'false');
    var copy = el('button', 'btn-change copy', 'Copy');
    copy.type = 'button';
    // The sheet opens on Copy, so the link field shows its start (the host) rather than the token's end.
    copy.autofocus = true;
    append(row, input, copy);
    var status = el('p', 'fine in-app-status');
    status.setAttribute('role', 'status');
    var go = el('a', 'btn btn-primary', 'Open in browser');
    go.target = '_blank';
    go.rel = 'noreferrer';
    var fine = el('p', 'fine');
    var close = el('button', 'btn btn-ghost', 'Not now');
    close.type = 'button';
    var body = el('p', 'muted');
    append(d, title, body,
      row, status, go, fine, close);
    copy.addEventListener('click', function () { copyLink(input, copy, status); });
    close.addEventListener('click', function () { closeSheet(d); });
    d.addEventListener('close', function () {
      // The link leaves the page with the sheet.
      input.value = '';
      go.removeAttribute('href');
      status.textContent = '';
      copy.textContent = 'Copy';
    });
    ui.inAppSheet = { dialog: d, title: title, body: body, input: input, copy: copy, status: status, go: go, fine: fine };
    document.body.appendChild(d);
    return ui.inAppSheet;
  }

  /** `other`: for another browser than this one, so the link is only copied (a tab opened from here is this browser). */
  function openInAppSheet(other) {
    if (!token || linkExpired()) return;
    var sheet = inAppSheet();
    var link = browserLink();
    ui.sheetForOther = other === true;
    sheet.title.textContent = ui.sheetForOther ? 'Open in another browser' : 'Open in your browser';
    sheet.body.textContent = ui.sheetForOther
      ? 'Copy this link and paste it into a browser you haven’t added this card in. You can finish this purchase there.'
      : 'Some apps can’t show card or passkey screens. Open this page in Safari or Chrome to finish there.';
    sheet.input.value = link;
    sheet.go.hidden = ui.sheetForOther;
    if (!ui.sheetForOther) sheet.go.href = link;
    sheet.status.textContent = '';
    sheet.copy.textContent = 'Copy';
    sheet.fine.textContent = 'This link works ' + linkUntil() + ', for this purchase only. Don’t share it.';
    if (typeof sheet.dialog.showModal === 'function') sheet.dialog.showModal();
    else sheet.dialog.setAttribute('open', '');
  }

  function closeSheet(d) {
    if (typeof d.close === 'function') d.close();
    else { d.removeAttribute('open'); d.dispatchEvent(new Event('close')); }
  }

  function copyLink(input, button, status) {
    var link = input.value;
    if (!link) return;
    function copied() {
      if (input.value !== link) return;
      button.textContent = 'Copied';
      status.textContent = ui.sheetForOther ? 'Link copied. Paste it into another browser.' : 'Link copied. Paste it into Safari or Chrome.';
    }
    function fallback() {
      // Embedded views often have no clipboard API: select the text and try the older command.
      var ok = false;
      try { input.focus(); input.select(); ok = document.execCommand('copy'); } catch (e) { ok = false; }
      if (ok) copied();
      else if (input.value === link) status.textContent = 'Press and hold the link to copy it.';
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(link).then(copied, fallback);
        return;
      }
    } catch (e) { /* the older command below */ }
    fallback();
  }

  // The page's card note, as true of the rail: on Shop Pay no card is entered anywhere, the wallet's is used. None on a result
  // or a message: nothing is entered there any more.
  var FOOT_SHOP_PAY = 'You pay with the card saved in your Shop Pay wallet. We never see or keep your card number.';
  // Where the card number is entered is said once on a screen: by the step, or else by the page's footer.
  var CARD_WHERE = "You'll enter it on our payment partner's secure page.";

  function footFor(view, step) {
    var foot = document.querySelector ? document.querySelector('.foot') : null;
    if (!foot) return;
    if (ui.footDefault === undefined) ui.footDefault = foot.textContent;
    var said = step && step.textContent.indexOf(CARD_WHERE) >= 0;
    var text = !view || said || view.terminal || view.screen === 'outcome_unknown' ? ''
      : view.wallet === 'shop_pay' ? FOOT_SHOP_PAY : ui.footDefault;
    if (foot.textContent !== text) foot.textContent = text;
  }

  // ONE notice element for the page's life, updated IN PLACE: showing or clearing "Reconnecting…" never rebuilds the
  // cards (which would reload a framed hosted page in embed mode).
  function noticeEl() {
    if (!ui.noticeEl) {
      ui.noticeEl = el('p', 'notice');
      ui.noticeEl.setAttribute('role', 'status');
    }
    return ui.noticeEl;
  }

  function setNotice(text) {
    var node = noticeEl();
    node.textContent = text || '';
    if (ui.view && node.parentNode !== app) app.appendChild(node);
  }

  function renderMessage(title, body) {
    setCheckoutAssistant(null);
    clear(app);
    var card = el('section', 'card');
    append(card, el('h1', null, title), el('p', 'muted', body));
    app.appendChild(card);
    footFor(null);
  }

  // ---- hosted pages --------------------------------------------------------------------------------------------

  function isDesktop() {
    try {
      return window.matchMedia('(pointer: fine)').matches && window.innerWidth >= 720;
    } catch (e) {
      return false;
    }
  }

  function watchPopup() {
    if (ui.popupTimer) clearInterval(ui.popupTimer);
    ui.popupTimer = setInterval(function () {
      var closed = true;
      try {
        closed = !ui.popup || ui.popup.closed;
      } catch (e) {
        closed = true;
      }
      if (closed) {
        clearInterval(ui.popupTimer);
        ui.popupTimer = null;
        ui.popup = null;
        ui.popupUrl = null;
        checking('closed');
        pollNow();
      }
    }, 500);
  }

  // ---- popups this page opened --------------------------------------------------------------------------------------
  //
  // THE APPROVAL AFTER THE CARD CHOICE (staging run-through 11-27: a second tap on "Continue to the secure page" right after
  // Approve felt redundant). On desktop the card choice's Approve opens the popup inside that tap, showing "Getting the
  // secure page ready…", and the approval page is loaded into it as soon as a read carries it. Only from the buyer's
  // own tap on THIS page (memory only: a reload, another tab or a later visit has none), consumed once, given up after
  // PENDING_POPUP_MS or as soon as the purchase goes anywhere but towards its approval. Mobile and webviews keep the one
  // tap on the secure page button (a background tab may be paused, and a webview may refuse a window it did not ask for).
  //
  // CLOSING. A hosted popup this page opened is closed once its step is over (the partner's page may stay on "safe to
  // close now"): the approval once the order is being placed (or ended), the card page once the card is in. Never on a
  // screen that does not say the step moved on ("not available right now", a read error): the buyer may still be there.
  //
  // THE CARD PAGE AFTER ITS TERMS (Peng 12-07: after "Agree and continue" on "Add a card", open the partner's card page
  // directly). The same, for the card step: the tap that agrees opens the popup, and the card page is loaded into it as
  // soon as a read carries it, with no "Add card" tap. Given up the same way.
  var PENDING_POPUP_MS = 180000;
  // Per kind: the screens the popup may wait through, and the one whose page fills it.
  var PENDING_POPUP_SCREENS = {
    approval: { choose_card: true, confirming_total: true, approve: true },
    card_binding: { add_card: true },
  };
  // Opened before the card step is there (`ahead`, from the card choice): the screens on the way to it.
  var PENDING_POPUP_AHEAD = { choose_card: true, confirming_total: true };
  var PENDING_POPUP_FILLS = { approval: 'approve', card_binding: 'add_card' };
  var STEP_OVER = {
    approval: { placing: true, authenticate: true, done: true, failed: true, refused: true, expired: true, outcome_unknown: true },
    card_binding: { choose_card: true, confirming_total: true, approve: true, placing: true, done: true, failed: true, refused: true,
      expired: true, outcome_unknown: true },
    authenticate: { done: true, failed: true, refused: true, expired: true, outcome_unknown: true },
  };

  function windowClosed(w) {
    try {
      return !w || w.closed;
    } catch (e) {
      return true;
    }
  }

  /**
   * `kind`: the step whose page will fill it ('approval' or 'card_binding'). `shown`: the address on the page at this
   * press. The passkey page is loaded only beside that same one (reconcilePopups). `ahead`: the step itself is still to come.
   */
  function preOpenHosted(kind, shown, ahead) {
    if (!isDesktop()) return;
    // A partner page is open in our window already (the terms shown again over a live card page): no second one beside it, and a
    // refusal must not close the buyer's page. Leave it; the step's button stays the way.
    // Not the kept window of a card page: this press, for the approval, says that they are done with it.
    if (ui.popup && !windowClosed(ui.popup)) {
      if (kind !== 'approval' || !ui.popupKept) return;
      closeHostedPopup();
    }
    closePendingPopup();
    var w = freshWindow();
    // Blocked: the approve screen's button stays the way there, exactly as before.
    if (!w) return;
    try {
      w.document.title = 'Secure page';
      w.document.body.textContent = 'Getting the secure page ready…';
    } catch (e) { /* a window of another origin under that name: it is replaced when the page is ready */ }
    ui.pendingPopup = { kind: kind, win: w, until: Date.now() + PENDING_POPUP_MS, shown: shown || null, ahead: ahead === true };
  }

  function closePendingPopup() {
    var p = ui.pendingPopup;
    ui.pendingPopup = null;
    if (p && !windowClosed(p.win)) {
      try { p.win.close(); } catch (e) { /* ignore */ }
    }
  }

  /**
   * An empty, hidden frame of this page. The partner's windows are opened FROM IT, so that it is their `opener`, not this page:
   * - the page in such a window can't move or close this tab, nor load anything into the frame (Chrome and Safari's engine refuse it);
   * - this page can bring the window forward, load into it and close it. With the opener cut it can neither bring it
   *   forward nor close it.
   * All measured 2026-12-24; not in Firefox.
   * It stays for as long as the page does: without its opener no window is found again.
   */
  var openerFrame = null;

  function addOpenerFrame() {
    try {
      openerFrame = el('iframe');
      openerFrame.hidden = true;
      openerFrame.setAttribute('aria-hidden', 'true');
      openerFrame.tabIndex = -1;
      document.body.appendChild(openerFrame);
    } catch (e) {
      openerFrame = null; // freshWindow does without it
    }
  }

  /**
   * A new window, or null when the browser refuses. EVERY PARTNER PAGE GETS ONE OF ITS OWN, but for the approval that follows a
   * card page (keepForApproval), and that one only in a window opened from our frame: into another the browser lets us load nothing
   * more. It opens with a small page of ours that says to wait, not empty: filled later, a window
   * opened empty is cut off from this page by Safari's engine, says `closed` while the buyer is in it, and the button then loads
   * their card page a second time (measured 2026-12-24; router.js, OPENING_HTML). A name nobody can guess or meet again: by the name
   * of an earlier window (before this page was loaded afresh) a browser could hand that one back.
   */
  function freshWindow() {
    var name = 'agenpas_hosted_' + Date.now().toString(36) + Math.random().toString(36).slice(2);
    var features = 'popup=yes,width=480,height=760';
    var w = null;
    ui.freshName = '';
    try { w = openerFrame.contentWindow.open(window.location.origin + '/agenpaz/opening', name, features); } catch (e) { /* no frame: below */ }
    if (w) {
      ui.freshName = name;
      return w;
    }
    // From this page itself, its opener cut: the partner's page must never be able to steer this tab. Such a window is not found again.
    try {
      w = window.open('', name, features);
      if (w) w.opener = null;
    } catch (e) { /* no window, or one with its opener: the page in it is our partner's */ }
    return w;
  }

  /**
   * On a press here: the partner's window comes in front of this page again. Chrome does that only when the window's opener asks for
   * it by its name; `focus()` is for the browsers that listen to it. Nothing is loaded.
   */
  function bringForward() {
    var w = null;
    if (ui.popupName) {
      try { w = openerFrame.contentWindow.open('', ui.popupName); } catch (e) { /* only asked, below */ }
      // The name found nothing, and the browser opened an empty window: it goes again. Never one with a page in it or on its way.
      if (w && w !== ui.popup && stillEmpty(w) && !stillEmpty(ui.popup)) {
        try { w.close(); } catch (e) { /* ignore */ }
      }
    }
    try { ui.popup.focus(); } catch (e) { /* ignore */ }
  }

  /** Loads the step's page into a fresh window. False when the browser refuses: that window goes, and the step has its button. */
  function showInPopup(w, action) {
    try {
      w.location.replace(action.url);
    } catch (e) {
      try { w.close(); } catch (e2) { /* ignore */ }
      return false;
    }
    ui.popup = w;
    ui.popupLeft = false;
    forgetCardIn();
    ui.popupName = ui.freshName;
    ui.popupAt = Date.now();
    ui.popupKind = action.kind;
    ui.popupUrl = action.url;
    ui.popupKept = action.kind === 'card_binding' && Boolean(ui.view && ui.view.card_page_network);
    try { w.focus(); } catch (e) { /* ignore */ }
    watchPopup();
    return true;
  }

  /**
   * The card page the buyer finished is followed by ANOTHER one (`card_again`: their Mastercard, once more;
   * `card_retry`: the card was not added). That first page is over: its window is closed and the wait on it ends, so the
   * page is seen, says why, and offers the new one by its button. Once per address: the wait on the new page, once
   * opened, is left alone.
   */
  function cardAskedAgain(view) {
    if (!(view.card_again || view.card_retry) || !view.action || ui.cardAgainUrl === view.action.url) return;
    ui.cardAgainUrl = view.action.url;
    if (ui.waitingKind === 'card_binding') ui.waitingKind = null;
    if (ui.popup && ui.popupKind === 'card_binding' && ui.popupUrl !== view.action.url) closeHostedPopup();
  }

  function closeHostedPopup() {
    var w = forgetHostedPopup();
    if (!windowClosed(w)) {
      try { w.close(); } catch (e) { /* ignore */ }
    }
  }

  function forgetHostedPopup() {
    var w = ui.popup;
    ui.popup = null;
    ui.popupLeft = false;
    forgetCardIn();
    ui.popupName = '';
    ui.popupKind = null;
    ui.popupUrl = null;
    ui.popupKept = false;
    if (ui.popupTimer) clearInterval(ui.popupTimer);
    ui.popupTimer = null;
    return w;
  }

  // ---- one window for the card and its approval (AGENPAS_ONE_WINDOW_ENABLED: `view.one_window`) ---------------------------
  //
  // THE CARD IS IN: the partner counts it as added, which is after its code and its passkey (two real Mastercards, 2026-12-25; a
  // skipped passkey fails the card instead). The buyer is still looking at that page's last words, over this page. So:
  // - approved already, with the press that asked for this card: the same window takes the approval page, with no press here;
  // - else that approval is still to be given, here: the window goes, and this page is in front with its button.
  // A page that also sets up the card's passkey (popupKept) is left alone for CARD_IN_MS more. Nothing here touches a window
  // before the purchase has moved on from the card step, and no card page is ever loaded again.
  var CARD_IN_MS = 3000;

  function forgetCardIn() {
    if (ui.cardInTimer) clearTimeout(ui.cardInTimer);
    ui.cardInTimer = null;
    ui.cardInDue = false;
  }

  function cardIsIn(view) {
    if (ui.popupKept && PENDING_POPUP_SCREENS.approval[view.screen] && !ui.cardInDue) {
      if (!ui.cardInTimer) ui.cardInTimer = setTimeout(cardWindowIsDue, CARD_IN_MS);
      return;
    }
    if (!keepForApproval(view)) closeHostedPopup();
  }

  function cardWindowIsDue() {
    ui.cardInTimer = null;
    ui.cardInDue = true;
    if (ui.stopped || !ui.view) return;
    var waiting = ui.waitingKind;
    settleWindows(ui.view);
    // Drawn again only when the approval page went into the window: the buyer may be at the terms here.
    if (ui.waitingKind !== waiting) render();
  }

  /** Nothing the buyer has not approved with that press: the address they saw, at most the amount on the button, no terms left. */
  function stillApproved(view, by) {
    var choice = view.card_choice;
    var total = view.amounts && view.amounts.quoted_total_minor;
    if (!by || view.consent || (choice && !choice.confirmed && !choice.new_card)) return false;
    if (view.ship_to && view.ship_to_seal !== by.shown) return false;
    if (view.screen !== 'approve') return true;
    return view.currency === by.currency && Number.isSafeInteger(total) && total <= by.total && (Boolean(view.ship_to) || !by.shown);
  }

  function keepForApproval(view) {
    var by = ui.approvedWith;
    if (!ui.popupName || !PENDING_POPUP_SCREENS.approval[view.screen] || windowClosed(ui.popup) || !stillApproved(view, by)) return false;
    try {
      ui.popup.location.replace(window.location.origin + '/agenpaz/opening/approval');
    } catch (e) {
      return false;
    }
    ui.freshName = ui.popupName;
    ui.pendingPopup = { kind: 'approval', win: forgetHostedPopup(), until: Date.now() + PENDING_POPUP_MS, shown: by.shown, ahead: false, by: by };
    return true;
  }

  /**
   * The partner's page for ONE kind of card also sets up the card's passkey, in that window. The purchase goes on as soon as the
   * card counts as added, and nobody has shown yet that this is never before the buyer has finished there. So that window is
   * not closed while the purchase goes on: the next step waits for a press here, as after any card page.
   */
  function popupIsTheirs(view) {
    return ui.popupKept && ui.popupKind === 'card_binding' && Boolean(PENDING_POPUP_SCREENS.approval[view.screen]);
  }

  function settleWindows(view) {
    try {
      reconcilePopups(view);
    } catch (e) {
      // The windows are a comfort: without them every step has its button. They are forgotten, and the page is drawn.
      ui.pendingPopup = ui.popup = ui.popupKind = ui.popupUrl = null;
      if (window.console && window.console.error) window.console.error(e);
    }
  }

  function reconcilePopups(view) {
    if (ui.popupKind === 'card_binding' && view.card_page_network) ui.popupKept = true; // said by any read while it is open
    var over = ui.popupKind && STEP_OVER[ui.popupKind];
    if (view.one_window && ui.popup && ui.popupKind === 'card_binding' && !ui.popupLeft) {
      if (over[view.screen]) cardIsIn(view);
      else if (view.screen === 'add_card') forgetCardIn(); // a read from before said otherwise: the card is not in
    }
    var p = ui.pendingPopup;
    if (p) {
      var a = view.action;
      if (view.screen === PENDING_POPUP_FILLS[p.kind]) p.ahead = false;
      if (windowClosed(p.win)) {
        ui.pendingPopup = null;
      } else if (Date.now() > p.until || (p.by && !stillApproved(view, p.by))) {
        // Given up: a page that comes later is offered by its button, never loaded on its own.
        closePendingPopup();
      } else if (p.kind === 'approval' && (view.ship_to ? p.shown !== view.ship_to_seal : p.shown && view.screen === 'approve')) {
        // An address the buyer had not seen when they pressed: it is drawn now, with its own button. Or none any more, where
        // there was one: a button the buyer presses, not a page that opens by itself.
        closePendingPopup();
      } else if (a && a.url === p.over) {
        // Still the page that the buyer asked to replace ("Add card again"): the window waits for the next one.
      } else if (view.screen === PENDING_POPUP_FILLS[p.kind] && a && a.kind === p.kind && a.open_mode !== 'embed' && isHttps(a.url)) {
        ui.pendingPopup = null;
        if (showInPopup(p.win, a)) {
          sentTo(a);
          schedule(POLL_MIN);
        }
      } else if (!(PENDING_POPUP_SCREENS[p.kind][view.screen] || (p.ahead && PENDING_POPUP_AHEAD[view.screen])) || (a && a.open_mode === 'embed') || view.terminal) {
        closePendingPopup();
      }
    }
    over = ui.popupKind && STEP_OVER[ui.popupKind];
    if (ui.popup && over && over[view.screen] && !popupIsTheirs(view)) closeHostedPopup();
  }

  // A press this soon after the window opened is the second half of a double press.
  var JUST_OPENED_MS = 2 * 1000;
  // And while the partner's page is still on its way into it (a slow line), opening another would start the load from zero.
  var ON_ITS_WAY_MS = 10 * 1000;

  /** Nothing of the partner's has arrived in it: it is still empty, or shows our own words. */
  function stillEmpty(w) {
    try { return Boolean(w.document); } catch (e) { return false; }
  }

  function openHosted(action, ev) {
    if (!isHttps(action.url)) {
      ev.preventDefault();
      return;
    }
    if (isDesktop()) {
      ev.preventDefault();
      // The partner's page for this step is already open. A CARD page is brought forward and never loaded again: its session is
      // single-use (sandbox proof 12-07: a second load answers "session already used" and the buyer is stuck). An APPROVAL page is
      // opened again, as the button says, in a window of its own: the open one may say that the card was declined, and the same page
      // loaded anew can be approved (staging, 2026-12-24). Nobody approves twice that way: once approved, the link is spent (the
      // partner's documentation). A session re-issued with a new URL (an expired one), and the page of another step, get a window of
      // their own below.
      var stays = action.kind !== 'approval' || within(JUST_OPENED_MS, ui.popupAt)
        || (within(ON_ITS_WAY_MS, ui.popupAt) && stillEmpty(ui.popup));
      if (stays && ui.popup && !windowClosed(ui.popup) && ui.popupKind === action.kind && ui.popupUrl === action.url) {
        bringForward();
        sentTo(action);
        render();
        schedule(POLL_MIN);
        return;
      }
      if (ui.popup) closeHostedPopup();
      // The one opened ahead for this step is still empty: this press fills it.
      var waiting = ui.pendingPopup && !windowClosed(ui.pendingPopup.win) ? ui.pendingPopup.win : null;
      ui.pendingPopup = null;
      var w = waiting || freshWindow();
      if (!w || !showInPopup(w, action)) {
        // Popup blocked: go there in this tab. Coming back loads this page afresh, or shows it as it was left.
        sentTo(action);
        render();
        window.location.assign(action.url);
        return;
      }
    }
    // Mobile / webview: the link's own target=_blank (or an in-place navigation where a webview ignores it).
    sentTo(action);
    render();
    schedule(POLL_MIN);
  }

  // ---- polling -------------------------------------------------------------------------------------------------
  //
  // HOW SOON THE PAGE READS AGAIN. Each answer carries the server's pace (5 s while we work on the purchase, 15 s on a step
  // that is the buyer's), and a buyer who is looking waits out every one of those seconds. So, on a page that is in view:
  //   every second     for the first moments after something happened that the next step may follow in seconds: the page was
  //                    opened or come back to, the buyer pressed something, the purchase moved to another step (`moved`);
  //   every 2 s        for the minutes after, and for as long as a secure page that this page opened may be in use;
  //   then             at the server's pace, as a tab that nobody sees always does.
  // Every wait counts from the answer before it, and is never shorter than the server lets two reads be (router.js,
  // READ_CACHE_MS). A failed read has its own wait, longer each time.
  var SOON = 1;
  var SOON_FOR_MS = 20 * 1000;
  var QUICK_FOR_MS = 3 * 60 * 1000;
  var POPUP_QUICK_FOR_MS = 10 * 60 * 1000;
  // A read that got no answer in this time is given up and asked again (a phone that changed networks); one that was under
  // way when the buyer left, sooner: the browser may have put it to sleep with the page.
  var READ_GIVE_UP_MS = 10 * 1000;
  var READ_LEFT_MS = 3 * 1000;
  // A press of the buyer's (`press`), later than our server answers at its slowest.
  var PRESS_GIVE_UP_MS = 20 * 1000;
  // Reads that keep contradicting what the buyer did here: for this long it may be an answer from before it, then it is not.
  var STUCK_AFTER_MS = 15 * 1000;

  function moved() {
    ui.movedAt = Date.now();
  }

  /** Less than `ms` ago. A clock that was set back meanwhile (a phone's) is no "just now". */
  function within(ms, since) {
    var age = Date.now() - since;
    return age >= 0 && age < ms;
  }

  /** The seconds an answer named, within bounds; 0 when it named none. */
  function named(seconds) {
    return Number(seconds) ? Math.min(POLL_MAX, Math.max(POLL_MIN, Number(seconds))) : 0;
  }

  /** Seconds to the next read after an answer that named the server's own pace. */
  function pace(served) {
    var given = named(served) || POLL_MIN;
    // The buyer is in a window this page opened, or waits in it for the secure page: this page may be hidden behind it.
    var popup = (ui.popup && within(POPUP_QUICK_FOR_MS, ui.popupAt)) || (ui.pendingPopup && Date.now() < ui.pendingPopup.until);
    if (document.visibilityState === 'hidden' && !popup) return given;
    if (within(SOON_FOR_MS, ui.movedAt)) return SOON;
    return popup || within(QUICK_FOR_MS, ui.movedAt) ? POLL_MIN : given;
  }

  function linkExpired() {
    var exp = ui.view && ui.view.link_expires_at ? Date.parse(ui.view.link_expires_at) : NaN;
    return isFinite(exp) && Date.now() >= exp;
  }

  function stop() {
    ui.stopped = true;
    if (ui.pollTimer) clearTimeout(ui.pollTimer);
    ui.pollTimer = null;
    if (ui.reading) giveUp(ui.reading);
    closePendingPopup(); // no page comes for it any more
  }

  function pollAfter(seconds) {
    if (ui.stopped) return;
    if (ui.pollTimer) clearTimeout(ui.pollTimer);
    ui.pollTimer = setTimeout(poll, seconds * 1000);
  }

  function schedule(served) {
    pollAfter(pace(served));
  }

  /** The buyer is back, or the network. What failed meanwhile says nothing about now. */
  function cameBack() {
    if (ui.errors > 1) setNotice('');
    ui.errors = 0;
    pollNow();
  }

  /** Something happened: the next read is now, or as soon as one may follow the last. */
  function pollNow() {
    if (ui.stopped) return;
    moved();
    if (ui.reading && !within(READ_LEFT_MS, ui.reading.at)) giveUp(ui.reading);
    if (within(SOON * 1000, ui.lastPollAt)) pollAfter(SOON - (Date.now() - ui.lastPollAt) / 1000);
    else poll();
  }

  function giveUp(read) {
    clearTimeout(read.timer);
    read.over = true; // whatever it still brings is not listened to
    ui.reading = null;
    if (read.abort) read.abort.abort();
  }

  /**
   * Sends one press of the buyer's to the purchase: { status, body, retryAfter, guard }, or a rejection when no answer came.
   *
   * NO READ OVERLAPS IT. A read that was under way may have seen the purchase from before the press: drawn after the press's own
   * answer, it would undo it on the page ("Approve" again, or the address form, empty). So that read is given up, and the next
   * one waits until the press is answered. A press that gets no answer is given up too: the reads go on, and show if it counted.
   */
  function press(path, init) {
    if (ui.reading) giveUp(ui.reading);
    ui.pressing += 1;
    pollAfter(SOON); // whatever becomes of the press, the page goes on reading
    var abort = typeof AbortController === 'function' ? new AbortController() : null;
    if (abort) init.signal = abort.signal;
    init.referrerPolicy = 'no-referrer';
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { end(reject); if (abort) abort.abort(); }, PRESS_GIVE_UP_MS);
      function end(how, answer) {
        if (timer === null) return;
        clearTimeout(timer);
        timer = null;
        ui.pressing -= 1;
        how(answer);
      }
      fetch('/agenpas/api/p/' + match[1] + path, init).then(function (res) {
        var header = function (name) { return res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null; };
        return res.json().catch(function () { return null; }).then(function (body) {
          end(resolve, { status: res.status, body: body, retryAfter: header('Retry-After'), guard: header('X-Agenpas-Guard') });
        });
      }).catch(function () { end(reject); });
    });
  }

  function showExpired(ttlMinutes) {
    stop();
    forgetToken();
    var minutes = Number(ttlMinutes) || (ui.view && Number(ui.view.link_ttl_minutes)) || 0;
    var lasting = minutes >= 1 ? 'only work for ' + Math.floor(minutes) + (Math.floor(minutes) === 1 ? ' minute' : ' minutes') : 'only work for a short time';
    renderMessage('This link has expired', 'For your security, AgenPaz links ' + lasting + '. Go back to the chat and ask for a new link to see your purchase.');
  }

  function onError() {
    ui.errors += 1;
    var backoff = Math.min(POLL_MAX, POLL_MIN * Math.pow(2, ui.errors - 1));
    // One lost read is not worth a word: the next one, 2 s later, mostly answers.
    if (ui.errors > 1) {
      if (ui.view) setNotice('Reconnecting…');
      else renderMessage("We can't load your purchase right now", "We'll keep trying. You can leave this page open.");
    }
    pollAfter(backoff);
  }

  // The address step across reads. Sent back to the terms but the reads keep showing the form (the backend's read and
  // write disagree): after a few such reads and a while the step closes ("Go back to the chat") rather than wait forever. A read
  // that shows a NEW form (after one without it) starts the "not requested" count again.
  var ADDRESS_SENT_BACK_MAX_READS = 3;
  function trackAddressStep(body) {
    var hasForm = Boolean(body.address_request);
    var hadForm = Boolean(ui.view && ui.view.address_request);
    if (hasForm && !hadForm) ui.addressNotRequestedCount = 0;
    if (ui.addressSentBack && hasForm && !body.consent) {
      if (!ui.addressSentBackReads) ui.addressSentBackAt = Date.now();
      ui.addressSentBackReads += 1;
      if (ui.addressSentBackReads >= ADDRESS_SENT_BACK_MAX_READS && !within(STUCK_AFTER_MS, ui.addressSentBackAt) && !ui.addressClosed) {
        ui.addressClosed = true;
        ui.lastJson = null;
      }
    } else if (!ui.addressSentBack) {
      ui.addressSentBackReads = 0;
    }
  }

  // What decides a re-render: the answer, except the consent offer's id and time (they change on every read, and a
  // re-render would drop the buyer's focus on the checkbox). Without a consent member: the answer itself, as before.
  function viewKey(body) {
    if (!body.consent || typeof body.consent !== 'object') return JSON.stringify(body);
    var copy = {};
    for (var k in body) if (Object.prototype.hasOwnProperty.call(body, k)) copy[k] = body[k];
    copy.consent = {
      step: body.consent.step, terms_url: body.consent.terms_url, privacy_url: body.consent.privacy_url,
      terms_version: body.consent.terms_version, privacy_version: body.consent.privacy_version,
    };
    return JSON.stringify(copy);
  }

  function poll() {
    if (ui.stopped || ui.reading) return;
    if (linkExpired()) {
      showExpired();
      return;
    }
    if (ui.pressing) {
      pollAfter(SOON);
      return;
    }
    ui.lastPollAt = Date.now();
    var startedAt = ui.lastPollAt;
    var acceptedAt = ui.shopAcceptedAt;
    var read = { at: startedAt, over: false, abort: typeof AbortController === 'function' ? new AbortController() : null };
    read.timer = setTimeout(function () { giveUp(read); onError(); }, READ_GIVE_UP_MS);
    ui.reading = read;
    fetch('/agenpas/api/p/' + match[1], {
      method: 'GET',
      headers: Object.assign({ Accept: 'application/json', 'X-Agenpas-Link': token, 'X-Agenpas-Shows': 'ship-to' },
        handover ? { 'X-Agenpas-Browser': handover } : {}),
      cache: 'no-store',
      credentials: cookieMode(),
      referrerPolicy: 'no-referrer',
      signal: read.abort ? read.abort.signal : undefined,
    }).then(function (res) {
      var after = res.headers && typeof res.headers.get === 'function' ? res.headers.get('Retry-After') : null;
      var sharedAge = res.headers && typeof res.headers.get === 'function' ? res.headers.get('X-Agenpas-Review-Age-Ms') : null;
      return res.json().catch(function () { return null; }).then(function (body) { return { status: res.status, body: body, retryAfter: after, sharedAge: sharedAge }; });
    }).then(function (r) {
      if (read.over) return;
      clearTimeout(read.timer);
      ui.reading = null;
      if (ui.stopped) return; // read before the purchase ended here: older than what the page shows
      ui.lastPollAt = Date.now(); // a wait counts from the answer: the server then never sees two reads closer than that
      if (r.status === 200 && r.body && typeof r.body.screen === 'string') {
        if (ui.shopAcceptedAt !== null && r.body.screen === 'shop_pay_review') {
          // Ignore a poll already in flight on Pay, or a read another instance
          // started before Pay. Compare elapsed times only, never server clocks.
          if (acceptedAt !== ui.shopAcceptedAt || (r.sharedAge != null && !(startedAt - acceptedAt > Number(r.sharedAge)))) {
            schedule(r.body.poll_after_seconds);
            return;
          }
          ui.shopAcceptedAt = null;
        }
        syncConsent(r.body);
        trackAddressStep(r.body);
        var json = viewKey(r.body);
        // An unchanged answer is not re-rendered: a re-render would reload a framed hosted page (embed mode) and
        // drop a focused button.
        var changed = followAddressNote(r.body) || json !== ui.lastJson;
        // A changed, unsent checkout can return to review between polls. Only a fresh
        // owner read after the accepted tap can offer it again. Never repeat a POST.
        if (ui.shopPaid && r.body.screen === 'shop_pay_review') {
          ui.shopPaid = false;
          ui.shopReviewFailed = false;
          loadShopReview('The store updated your checkout. Review it before paying.');
          changed = true;
        }
        ui.errors = 0;
        ui.view = r.body;
        ui.lastJson = json;
        if (changed) render();
        else {
          tellWaiting();
          if (ui.pendingPopup && Date.now() > ui.pendingPopup.until) closePendingPopup();
        }
        setNotice('');
        if (r.body.terminal) {
          // Final: nothing more to fetch, and nothing left for the token to open.
          stop();
          forgetToken();
          return;
        }
        schedule(r.body.poll_after_seconds);
        return;
      }
      if (r.status === 410) {
        showExpired(r.body && r.body.link_ttl_minutes);
        return;
      }
      if (r.status === 404) {
        stop();
        if (!(r.body && r.body.error === 'not_found')) forgetToken();
        if (r.body && r.body.error === 'not_found') {
          renderMessage("We can't find this purchase", 'Go back to the chat to check on it.');
        } else {
          renderMessage("This link isn't valid", 'Please open the link exactly as the chat gave it to you, or ask the chat for a new one.');
        }
        return;
      }
      if (r.status === 429 && !ui.view && ui.firstWaits < FIRST_WAITS_QUIET) {
        // Other pages of this link asked a moment ago: still loading, and the next ask is when the answer says. Not for ever:
        // after a few of these the buyer is told that the purchase can't be loaded.
        ui.firstWaits += 1;
        pollAfter(named(r.retryAfter) || named(r.body && r.body.retry_after_seconds) || POLL_MIN);
        return;
      }
      onError();
    }).catch(function () {
      if (read.over) return;
      clearTimeout(read.timer);
      if (ui.reading === read) ui.reading = null;
      if (ui.stopped) return;
      ui.lastPollAt = Date.now();
      onError();
    });
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    checking();
    cameBack();
  });
  window.addEventListener('pageshow', function (ev) {
    if (!ev.persisted) return;
    checking();
    cameBack();
  });
  // The phone has a network again: not at the end of the longest wait.
  window.addEventListener('online', cameBack);
  // Any press here, whatever it does: its answer may be a read away.
  document.addEventListener('click', moved, true);
  // An iPhone draws a button's pressed state (`:active`, app.css) only on a page that listens for touches.
  document.addEventListener('touchstart', function () {}, { passive: true });

  if (!app) return;
  if (!match || !token) {
    renderMessage("This link isn't valid", 'Please open the link exactly as the chat gave it to you, or ask the chat for a new one.');
    return;
  }
  addOpenerFrame();
  moved();
  poll();
}());
