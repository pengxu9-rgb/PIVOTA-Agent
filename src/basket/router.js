'use strict';

/*
 * The basket page on the AgenPaz host (ADR-035 D7, phase B1): several products from up to 5 stores, every line's
 * option chosen on one page, each store checked, ONE approval with a limit per store. Nothing is placed or charged
 * here: placing each store is phase B2.
 *
 *   GET  /agenpaz/b/:basketId          the page (a static shell; assets/basket.js reads the token from the fragment)
 *   GET  /agenpas/assets/basket.js|css its script and style (the AgenPas CSP: 'self' only, nothing inline)
 *   POST /agenpaz/api/b/:basketId      JSON {action, ...}. Exact Origin, Sec-Fetch-Site same-origin when sent, JSON.
 *     open          {token}                          the launch token from the fragment -> a session token
 *     read          {}                               the current view
 *     draft         {version, picks}                 the buyer's picks, {"<line_no>": [value|null, ...]}, saved
 *     edit          {version}                        back from the approval screen to choosing, picks kept
 *     check         {version}                        every store not yet checked: its lines re-read from the store,
 *                                                    the backend's check, exact agreement per line -> `approve`
 *     remove_store  {version, store_no}              that store leaves the basket (never the last one)
 *     cancel        {version}                        closed
 *     presence      {version, confirmed: true}       "Confirm with passkey": every line re-read, exact agreement
 *                                                    with its check, then the backend starts the buyer's passkey
 *                                                    for EXACTLY the approval screen's terms -> the view plus
 *                                                    `presence: {presence_ref, kind, step}`
 *     approve       {version, confirmed: true, presence_ref}
 *                                                    the same re-read and agreement, then the backend's approve
 *                                                    under that passkey -> `placing`
 *     transfer      {}                               "Open in your browser": a 5-minute launch link
 *     store_presence {store_no, store_version, confirmed: true}
 *                                                    a paused store (its checkout asked more than its limit, M4):
 *                                                    the buyer's own passkey for exactly what it asked
 *     reapprove_store {store_no, store_version, confirmed: true, presence_ref}
 *                                                    the buyer approves exactly what it asked, for that store alone,
 *                                                    under that passkey
 *     skip_store    {store_no, store_version}        a paused store leaves the basket, uncharged
 *     photo         {line_no, variant_id | "product"} that line's (or option's) photo, fetched server-side through
 *                                                    the AgenPas image fetcher (public hosts only, sniffed JPEG/PNG/
 *                                                    WebP, <= 2 MiB) from the store's own CDN URL the last view read.
 *                                                    The bytes, never a URL: the page shows them as a data: image
 *                                                    (CSP img-src 'self' data:). Only while the basket is open, for
 *                                                    the buyer it belongs to; limited per basket.
 *   After the approval the view is `placing` (each store's state, read again by the page every few seconds) and,
 *   once every store ended and the authorization was released, `done`.
 *   Every action but `open` carries `X-Basket-Session` (no cookie). Every answer renews it, never past the basket's
 *   own horizon, and never on a closed or expired one.
 *
 * THE BUYER IS PRESENT AT THE MONEY STEP (ADR-035 D7.1). The link is a bearer link the agent also holds, and an
 *   Origin header proves nothing to a server-to-server caller. So approve and reapprove_store carry a presence_ref
 *   the backend's own verifier must confirm (the buyer's passkey, or a wallet sign-in, for exactly those terms); the
 *   backend refuses anything else (buyer_presence_required) and writes nothing. This page only starts the step and
 *   carries its reference back; it never decides that the buyer was present.
 *
 * EXPIRY. Before the approval: past the basket's expires_at the view is `expired` (nothing was approved, so nothing
 *   was placed) and no session is renewed. After it, reads and the paused-store actions go on until the basket's
 *   own horizon (its last approval window plus AFTER_APPROVAL_SECONDS), so a buyer watching their orders is never
 *   told an order was not placed when it may have been. A token past its own expiry is 401 link_invalid.
 * STATE. None here but a 30 s cache of each line's store read. The basket is the backend's.
 * RATES. Store reads per merchant host are limited here (HOST_READ_LIMIT) and separately by the product picker
 *   (src/selection/router.js, the same numbers): a host read by both pages at once can see twice the one page's rate.
 *   Each limiter still caps a page at a read every 2 s per host after its burst.
 * BINDING. A token names one basket, its agent and the buyer's gateway ref; the backend read is scoped by the agent
 *   and the basket's own `gateway_user_ref` must equal the token's. Anything else is the same 404.
 * DARK. Unless src/basket/config.available() (read per request) and the request is on the AgenPas public origin,
 *   every request goes to next().
 * LOGS. Event, action, outcome, reason code. Never a token, a basket id, a URL or a body.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const config = require('./config');
const { BASKET_ID_RE, KIND, TRANSFER_SECONDS, mintBasketToken, verifyBasketToken } = require('./token');
const { SelectionUnavailable, StoreUnavailable, shopifyOptions } = require('../selection/productOptions');
const { createTokenBucketLimiter } = require('../services/publicReadRateLimit');
const { promotionNotice } = require('../services/agenpazPromotion');

// A store read that never got an answer: our timeout, or the network (DNS, a refused or reset connection, TLS).
// Undici wraps the cause ("fetch failed" -> cause.code), so the chain is walked a few links deep.
const NETWORK_NAMES = new Set(['AbortError', 'TimeoutError']);
const NETWORK_CODE_RE = new RegExp('^(E(CONNRESET|CONNREFUSED|CONNABORTED|TIMEDOUT|NOTFOUND|AI_AGAIN|PIPE|HOSTUNREACH|NETUNREACH)'
  + '|UND_ERR_[A-Z_]+|ERR_TLS_[A-Z_]+|ERR_SSL_[A-Z_]+|CERT_[A-Z_]+|UNABLE_TO_[A-Z_]+|DEPTH_ZERO_SELF_SIGNED_CERT'
  + '|SELF_SIGNED_CERT_IN_CHAIN)$');
function networkFailure(err) {
  for (let e = err, i = 0; e && typeof e === 'object' && i < 4; e = e.cause, i += 1) {
    if (NETWORK_NAMES.has(e.name) || NETWORK_CODE_RE.test(String(e.code || ''))) return true;
  }
  return false;
}

const API_PATH_RE = /^\/agenpaz\/api\/b\/(bsk_[0-9a-f]{24})$/;
const PAGE_PATH_RE = /^\/agenpaz\/b\/(bsk_[0-9a-f]{24})$/;
const ASSET_DIR = path.join(__dirname, 'assets');
const ASSETS = Object.freeze({
  'basket.js': 'text/javascript; charset=utf-8',
  'basket.css': 'text/css; charset=utf-8',
});
const ASSET_PATHS = Object.freeze(Object.keys(ASSETS).map((name) => `/agenpas/assets/${name}`));
const SESSION_HEADER = 'x-basket-session';
const STORE_CACHE_MS = 30 * 1000;
// What the approve button and line say, versioned: its hash (with every store's limit and lines) is the display_hash.
const APPROVAL_COPY = 'agenpaz-basket-approve-v1: One approval. Each store charges your card separately, and never more than its limit.';
// Store reads per basket (up to 20 lines, each re-read on check and approve), and per merchant host across baskets.
const READS_PER_WINDOW = 200;
const READ_WINDOW_MS = 10 * 60 * 1000;
const HOST_READ_LIMIT = Object.freeze({ capacity: 60, refillPerSecond: 1 / 2 });
const READS_MAX_KEYS = 5000;
const OPEN_PHASES = new Set(['choosing', 'ready']);
// Photos, per basket: up to 20 lines and the options the buyer looks at, a few lanes at a time. A burst of 60, then
// one a second, only ever stops a script. Each is a server-side fetch from the store's CDN.
const PHOTO_LIMIT = Object.freeze({ capacity: 60, refillPerSecond: 1 });
const PHOTO_KEEP_MS = 15 * 60 * 1000;
// How long a photo entry is trusted before the basket's phase is read again: a basket closed elsewhere (another tab,
// the agent) stops serving photos within this.
const PHOTO_RECHECK_MS = 30 * 1000;
// After the approval, how long past the last approval window the buyer can still watch the orders on this page.
const AFTER_APPROVAL_SECONDS = 2 * 3600;
const APPROVAL_WINDOW_SECONDS = 30 * 60; // db/agent_product_baskets.APPROVAL_SECONDS
const PHOTO_ID_RE = /^(?:product|[1-9][0-9]{0,19})$/;
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
// The backend's proof reference shape (db/agent_product_baskets._PRESENCE_REF) and the kinds it admits.
const PRESENCE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,63}$/;
const PRESENCE_KINDS = new Set(['card_passkey', 'wallet_sign_in']);

/** An opaque key for a photo URL: the page groups options that share a picture, and never sees the URL. */
function photoKey(url) {
  return typeof url === 'string' ? crypto.createHash('sha256').update(url).digest('hex').slice(0, 16) : null;
}

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const keysAre = (body, keys) => Object.keys(body).sort().join(',') === [...keys].sort().join(',');

class Refusal extends Error {
  constructor(status, error, extra) {
    super(error);
    this.status = status;
    this.error = error;
    this.extra = extra || {};
  }
}

/** The page: a static shell. No ids, no token, nothing from the request is written into it. */
const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>Your basket · AgenPaz</title>
<link rel="icon" type="image/svg+xml" href="/agenpas/assets/agenpaz-mark-light.svg">
<link rel="stylesheet" href="/agenpas/assets/basket.css">
<script src="/agenpas/assets/basket.js" defer></script>
</head>
<body>
<main>
  <p id="loading" role="status">Opening your basket…</p>
  <div id="screen" hidden>
    <h1 id="title">Your basket</h1>
    <p id="lede"></p>
    <div id="stores"></div>
    <p id="notice" hidden role="alert"></p>
    <section id="bar" aria-live="polite">
      <div class="barline"><span id="status"></span><span id="amount"></span></div>
      <p id="detail"></p>
      <button class="action" id="primary" disabled>Choose every option</button>
      <button class="aux change" id="change" hidden>Change an option</button>
      <p class="trust">No charge now.</p>
    </section>
    <div class="aux-row">
      <button id="toBrowser" class="aux" hidden>Open in your browser</button>
      <button id="cancel" class="aux">Cancel basket</button>
    </div>
  </div>
  <section id="placing" hidden aria-live="polite">
    <h1 id="placingTitle"></h1>
    <p id="placingLede"></p>
    <div id="placingStores"></div>
    <p class="fine" id="placingNote"></p>
  </section>
  <section id="finish" tabindex="-1" role="status" hidden>
    <h2></h2>
    <p></p>
    <div id="finishStores"></div>
  </section>
</main>
<noscript><p>Turn on JavaScript to see your basket.</p></noscript>
<dialog id="transfer" aria-labelledby="transferTitle">
  <h2 id="transferTitle">Open in your browser</h2>
  <p>Some apps can’t show card or passkey screens. Open this page in Safari or Chrome to finish there.</p>
  <p id="transferStatus" role="status"></p>
  <div class="copy-row" id="copyRow" hidden>
    <input id="transferUrl" type="text" readonly aria-label="Link to this basket" spellcheck="false">
    <button id="copy" class="copy">Copy</button>
  </div>
  <a id="openBrowser" class="action" target="_blank" rel="noreferrer" hidden>Open in browser</a>
  <p class="fine">This link works for 5 minutes, for this basket only. Don’t share it.</p>
  <button id="notNow" class="aux">Not now</button>
</dialog>
<dialog id="confirmCancel" aria-labelledby="cancelTitle">
  <h2 id="cancelTitle">Cancel this basket?</h2>
  <p>This will close the link. No order will be placed.</p>
  <button id="keep" class="action">Keep my basket</button>
  <button id="close" class="aux">Cancel basket</button>
</dialog>
</body>
</html>
`;

const PAGE_CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "connect-src 'self'",
  "font-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  "frame-src 'none'",
].join('; ');

/** The hash of the approval screen as the buyer saw it: the copy, each store's lines and limit, the total. */
function displayHash({ stores, totalMinor, currency }) {
  const shown = stores.map((s) => [s.merchant, s.limit_minor, s.lines.map((l) => [l.name, l.option, l.quantity, l.unit_minor])]);
  return crypto.createHash('sha256').update(JSON.stringify([APPROVAL_COPY, shown, totalMinor, currency])).digest('hex');
}

/** The variant a full pick names, or null. */
function variantOf(model, picks) {
  if (!Array.isArray(picks) || picks.length !== model.axes.length || picks.includes(null)) return null;
  const row = model.rows.find((r) => r.values.every((v, i) => v === picks[i]));
  return row ? row.id : null;
}

/** The picks a line starts with: the saved ones when they still fit, else the suggested variant, else nothing. */
function startingPicks(product, saved, suggested) {
  const { model } = product;
  const available = (id) => product.choices.some((c) => c.id === id && c.available);
  if (Array.isArray(saved) && saved.length === model.axes.length
      && model.rows.some((r) => saved.every((v, i) => v === null || v === r.values[i]) && available(r.id))) {
    return saved;
  }
  const preset = suggested && model.rows.find((r) => r.id === suggested && available(r.id));
  if (preset) return preset.values.slice();
  const only = model.rows.filter((r) => available(r.id));
  if (only.length === 1 && model.rows.length === 1) return only[0].values.slice();
  return model.axes.map(() => null);
}

/**
 * @param {{
 *   backend: ReturnType<import('./backend').createBasketBackend>,
 *   fetchStore?: Function, env?: object, now?: () => number, logger?: object, limits?: object,
 *   imageFetcher?: {get: (url) => Promise<{ok, type?, body?}>},  // src/agenpas/productImage.js (shared instance)
 * }} deps
 */
function createBasketRouter(deps = {}) {
  const envOf = () => deps.env || process.env;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const backend = deps.backend;
  const logger = deps.logger && typeof deps.logger.warn === 'function' ? deps.logger : null;
  const cache = new Map(); // `${basket id} ${product url}` -> {at, product}
  const reads = new Map(); // basket id -> {start, count}
  const limits = isPlainObject(deps.limits) ? deps.limits : {};
  const hostReads = createTokenBucketLimiter({ ...HOST_READ_LIMIT, ...(limits.hostRead || {}), now });
  const photoBuckets = createTokenBucketLimiter({ ...PHOTO_LIMIT, ...(limits.photo || {}), now });
  const photoUrls = new Map(); // basket id -> {at, agentId, userRef, expiresAt, lines: {line_no: photos}}: what `photo` may fetch
  const imageFetcher = deps.imageFetcher && typeof deps.imageFetcher.get === 'function' ? deps.imageFetcher : null;
  const readsPerWindow = Number.isSafeInteger(limits.readsPerWindow) ? limits.readsPerWindow : READS_PER_WINDOW;
  let assets = null;

  function log(fields) {
    if (!logger) return;
    try {
      logger.warn({ event: 'basket_page', ...fields }, 'basket page');
    } catch {
      // never changes the answer
    }
  }

  const origin = (env) => config.publicBaseUrl(env);
  const seconds = () => Math.floor(now() / 1000);

  function admitRead(id, host) {
    const t = now();
    const r = reads.get(id);
    if (!r || t - r.start > READ_WINDOW_MS) {
      if (!r && reads.size >= READS_MAX_KEYS) {
        for (const [key, v] of reads) if (t - v.start > READ_WINDOW_MS) reads.delete(key);
        while (reads.size >= READS_MAX_KEYS) reads.delete(reads.keys().next().value);
      }
      reads.delete(id);
      reads.set(id, { start: t, count: 1 });
    } else {
      r.count += 1;
      if (r.count > readsPerWindow) return false;
    }
    return hostReads.allow(`h:${String(host || '').toLowerCase()}`);
  }

  /**
   * One line's product, from the store. A page the store will not serve is that line's reason, not an outage of the
   * basket. A read the store did not answer is an outage of THAT read only: a wall or failure status
   * (401/403/408/429/5xx, productOptions' StoreUnavailable), a timeout, or a network failure (DNS, refused or reset
   * connection, TLS). Each line is read on its own, so every line whose read failed says `store_unavailable`; nothing
   * is cached and the next read tries again; the other lines and stores stand. Anything else (our own SSRF, size or
   * redirect refusals, a bug) is still the basket's 503.
   */
  async function storeRead(basketId, line, { fresh = false } = {}) {
    const key = `${basketId} ${line.product_url}`;
    const hit = cache.get(key);
    if (!fresh && hit && now() - hit.at < STORE_CACHE_MS) return hit.product;
    const reader = shopifyOptions({
      hosts: [line.merchant_domain], fetchStore: deps.fetchStore,
      beforeRead: async (host) => admitRead(basketId, host || line.merchant_domain),
    });
    let product;
    try {
      product = await reader({ product_url: line.product_url });
    } catch (err) {
      if (err instanceof SelectionUnavailable) return { unreadable: err.reason || 'product_unreadable' };
      if (err instanceof StoreUnavailable || networkFailure(err)) return { unreadable: 'store_unavailable' };
      throw new Refusal(503, 'unavailable');
    }
    cache.set(key, { at: now(), product });
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
    return product;
  }

  async function loadBasket(id, claims) {
    const answer = await backend.read(id, claims.agentId);
    if (answer.kind === 'refused') throw new Refusal(404, 'not_found');
    if (answer.kind !== 'ok') throw new Refusal(503, 'unavailable');
    const b = answer.body;
    if (b.basket_id !== id || b.agent_id !== claims.agentId || b.gateway_user_ref !== claims.userRef
        || !Array.isArray(b.stores) || !Array.isArray(b.lines)) {
      throw new Refusal(404, 'not_found');
    }
    return b;
  }

  /** The last second this basket's page is served: its expiry while open; after the approval, its last approval
   *  window plus AFTER_APPROVAL_SECONDS (each paused store re-approved restarts its own window). */
  function horizon(b) {
    if (!Number.isSafeInteger(b.expires_at)) return 0;
    if (OPEN_PHASES.has(b.phase) || b.phase === 'closed') return b.expires_at;
    let last = isPlainObject(b.approval) && Number.isSafeInteger(b.approval.approval_expires_at) ? b.approval.approval_expires_at : 0;
    for (const s of b.stores) {
      if (Number.isSafeInteger(s.limit_approved_at)) last = Math.max(last, s.limit_approved_at + APPROVAL_WINDOW_SECONDS);
    }
    return Math.max(b.expires_at, last + AFTER_APPROVAL_SECONDS);
  }

  /** Whether the basket still takes this page's actions. Open past expiry: no (the view says `expired`). */
  const expiredOpen = (b) => OPEN_PHASES.has(b.phase) && (!Number.isSafeInteger(b.expires_at) || seconds() >= b.expires_at);

  function live(b) {
    if (seconds() >= horizon(b)) throw new Refusal(401, 'link_invalid', { reason: 'expired' });
    return b;
  }

  const savedPicks = (b) => (isPlainObject(b.page) && isPlainObject(b.page.picks) ? b.page.picks : {});
  const checkOf = (b, storeNo) => (isPlainObject(b.checks) && isPlainObject(b.checks[String(storeNo)]) ? b.checks[String(storeNo)] : null);

  /** Every open line with its product and current picks, by store. Reads each line's store page (cached). */
  async function linesByStore(b, { fresh = false } = {}) {
    const picks = savedPicks(b);
    const stores = [];
    for (const s of b.stores) {
      const own = b.lines.filter((l) => l.store_no === s.store_no);
      const lines = [];
      for (const line of own) {
        const product = s.state === 'skipped' ? null : await storeRead(b.basket_id, line, { fresh });
        lines.push({ line, product: product && !product.unreadable ? product : null, unreadable: product && product.unreadable });
      }
      stores.push({ store: s, lines });
    }
    return stores.map(({ store, lines }) => ({
      store,
      lines: lines.map((x) => ({
        ...x, picks: x.product ? startingPicks(x.product, picks[String(x.line.line_no)], x.line.suggested_variant_id) : null,
      })),
    }));
  }

  /** What `photo` may fetch for this basket: each open line's photo URLs, as the view just read them. */
  function rememberPhotos(b, grouped) {
    photoUrls.delete(b.basket_id);
    if (!imageFetcher) return;
    const lines = {};
    for (const { store, lines: own } of grouped) {
      if (store.state === 'skipped') continue;
      for (const x of own) {
        const photos = x.product && isPlainObject(x.product.photos) ? x.product.photos : {};
        if (Object.keys(photos).length) lines[String(x.line.line_no)] = photos;
      }
    }
    if (!Object.keys(lines).length) return;
    photoUrls.set(b.basket_id, { at: now(), checkedAt: now(), agentId: b.agent_id, userRef: b.gateway_user_ref, expiresAt: b.expires_at, lines });
    if (photoUrls.size > 5000) photoUrls.delete(photoUrls.keys().next().value);
  }

  function lineView(x, check) {
    const base = { line_no: x.line.line_no, quantity: x.line.quantity };
    if (!x.product) return { ...base, unreadable: x.unreadable || null };
    const priced = check && Array.isArray(check.lines) ? check.lines.find((c) => c.line_no === x.line.line_no) : null;
    const variant = variantOf(x.product.model, x.picks);
    const choice = variant && x.product.choices.find((c) => c.id === variant);
    const photos = imageFetcher && isPlainObject(x.product.photos) ? x.product.photos : {};
    return {
      ...base, name: x.product.name, model: x.product.model, picks: x.picks,
      ...(photos.product ? { product_photo: photoKey(photos.product) } : {}),
      choices: x.product.choices.map(({ id, title, available, amount }) => ({
        id, title, available, ...(x.product.currency === 'USD' ? { listed_minor: amount } : {}),
        ...(photos[id] ? { photo: photoKey(photos[id]) } : {}),
      })),
      variant_id: variant, option: choice ? choice.title : null,
      ...(priced && priced.variant_id === variant ? { unit_minor: priced.unit_minor } : {}),
      ...(priced && priced.variant_id === variant && priced.quantity === x.line.quantity
        && choice?.available && choice.amount === priced.unit_minor && check.checked_until > seconds()
        ? promotionNotice(priced.promotion, check.currency, check.parts?.items_minor) : {}),
    };
  }

  async function view(b, opts = {}) {
    // Photos first: nothing pickable (closed, approved or later, expired) serves none, whatever the answer below.
    if (!OPEN_PHASES.has(b.phase) || expiredOpen(b)) photoUrls.delete(b.basket_id);
    if (b.phase === 'closed') return { state: 'closed' };
    const stores = b.stores.map((s) => ({
      store_no: s.store_no, merchant: s.merchant_domain, state: s.state,
      ...(s.reason ? { reason: s.reason } : {}),
      ...(Number.isSafeInteger(s.limit_minor) ? { limit_minor: s.limit_minor } : {}),
    }));
    if (!OPEN_PHASES.has(b.phase)) {
      const placing = b.stores.map((s) => ({
        store_no: s.store_no, merchant: s.merchant_domain, state: s.state, version: s.version,
        ...(s.reason ? { reason: s.reason } : {}),
        ...(Number.isSafeInteger(s.limit_minor) ? { limit_minor: s.limit_minor } : {}),
        ...(s.state === 'paused' && Number.isSafeInteger(s.asked_minor) ? { asked_minor: s.asked_minor } : {}),
      }));
      return {
        state: b.phase === 'finished' ? 'done' : 'placing', version: b.version, stores: placing,
        total_limit_minor: b.approval ? b.approval.total_limit_minor : null,
      };
    }
    if (expiredOpen(b)) return { state: 'expired' };
    const grouped = await linesByStore(b, opts);
    rememberPhotos(b, grouped);
    const terms = isPlainObject(b.terms) && !b.terms.expired ? b.terms : null;
    const out = grouped.map(({ store, lines }) => {
      const check = store.state === 'skipped' ? null : checkOf(b, store.store_no);
      const shown = stores.find((s) => s.store_no === store.store_no);
      return {
        ...shown,
        lines: lines.map((x) => lineView(x, check)),
        // The limit the backend enforces and the approval's display hash covers: the terms', never the check's own.
        ...(check && terms && Number.isSafeInteger(terms.limits[String(store.store_no)])
          ? { limit_minor: terms.limits[String(store.store_no)],
            parts: check.limit_minor === terms.limits[String(store.store_no)] ? (check.parts || null) : null }
          : {}),
      };
    });
    const ready = b.phase === 'ready' && terms;
    return {
      state: ready ? 'approve' : 'choose', version: b.version, expires_at: b.expires_at, stores: out,
      ...(ready ? { total_limit_minor: terms.total_limit_minor, currency: 'USD' } : {}),
    };
  }

  async function writeState(b, claims, body) {
    const answer = await backend.state(b.basket_id, claims.agentId, body);
    if (answer.kind === 'ok') return answer.body;
    if (answer.kind === 'refused' && answer.status === 409) throw new Refusal(409, 'stale');
    if (answer.kind === 'refused') throw new Refusal(400, 'invalid');
    throw new Refusal(503, 'unavailable');
  }

  /** Picks for every open line, checked against what the store shows: each a partial or full pick of an available row. */
  async function draft(b, claims, picks) {
    if (!isPlainObject(picks)) throw new Refusal(400, 'invalid');
    const grouped = await linesByStore(b);
    const open = grouped.flatMap(({ store, lines }) => (store.state === 'skipped' ? [] : lines));
    const allowed = new Set(open.map((x) => String(x.line.line_no)));
    if (Object.keys(picks).some((k) => !allowed.has(k))) throw new Refusal(400, 'invalid');
    for (const x of open) {
      const p = picks[String(x.line.line_no)];
      if (p === undefined) continue;
      const model = x.product && x.product.model;
      if (!model || !Array.isArray(p) || p.length !== model.axes.length
          || !model.rows.some((r) => p.every((v, i) => v === null || v === r.values[i])
            && x.product.choices.some((c) => c.id === r.id && c.available))) throw new Refusal(400, 'invalid');
    }
    const merged = { ...savedPicks(b), ...picks };
    return writeState(b, claims, { version: b.version, action: 'draft', data: { picks: merged } });
  }

  /** Every store not yet checked: its lines re-read, the backend's check, then exact agreement line by line. */
  async function check(b, claims) {
    if (!OPEN_PHASES.has(b.phase)) throw new Refusal(409, 'stale');
    const grouped = await linesByStore(b, { fresh: true });
    let current = b;
    for (const { store, lines } of grouped) {
      if (store.state !== 'pending') continue;
      const variants = {};
      for (const x of lines) {
        const variant = x.product && variantOf(x.product.model, x.picks);
        const choice = variant && x.product.choices.find((c) => c.id === variant);
        if (!choice || !choice.available) {
          return { ...(await view(current)), refused: { line_no: x.line.line_no, reason: x.product ? 'choose_option' : (x.unreadable || 'product_unreadable') } };
        }
        variants[String(x.line.line_no)] = variant;
      }
      // A store whose current check priced exactly these picks is not checked again.
      const existing = checkOf(current, store.store_no);
      if (existing && existing.checked_until > seconds() && Array.isArray(existing.lines)
          && lines.every((x) => (existing.lines.find((p) => p.line_no === x.line.line_no) || {}).variant_id === variants[String(x.line.line_no)])) {
        continue;
      }
      const answer = await backend.check(current.basket_id, claims.agentId, { version: current.version, store_no: store.store_no, variants });
      if (answer.kind === 'refused') {
        if (answer.code === 'basket_stale') throw new Refusal(409, 'stale');
        log({ action: 'check', outcome: 'refused', code: answer.code });
        const now_ = await loadBasket(current.basket_id, claims);
        return { ...(await view(now_)), refused: { store_no: store.store_no, line_no: answer.line_no || null, reason: answer.code } };
      }
      if (answer.kind !== 'ok') throw new Refusal(503, 'unavailable');
      current = answer.body;
      // Exact agreement between what the store shows and what the check priced, or the buyer looks again.
      const priced = checkOf(current, store.store_no);
      const mismatch = lines.find((x) => {
        const c = priced && Array.isArray(priced.lines) ? priced.lines.find((p) => p.line_no === x.line.line_no) : null;
        const choice = x.product.choices.find((ch) => ch.id === variants[String(x.line.line_no)]);
        // The backend's check priced it in USD at the store's checkout (the picker's rule): a store's .js rarely names
        // its currency, so the agreement is with that check, never with the page's own reading of the currency.
        return !c || priced.currency !== 'USD' || c.unit_minor !== choice.amount;
      });
      if (mismatch) {
        const reset = await writeState(current, claims, { version: current.version, action: 'draft', data: { picks: savedPicks(current) } });
        return { ...(await view(reset)), refused: { store_no: store.store_no, line_no: mismatch.line.line_no, reason: 'price_mismatch' } };
      }
    }
    return view(current);
  }

  /**
   * The approval screen as the buyer sees it now: every line re-read from its store and in exact agreement with its
   * check. {body} (the terms and the display hash, what the passkey and the approval are both bound to), or
   * {answer} when something changed (the basket was reset to choosing).
   */
  async function approvalTerms(b, claims) {
    const terms = isPlainObject(b.terms) ? b.terms : null;
    if (b.phase !== 'ready' || !terms || terms.expired) throw new Refusal(409, 'stale');
    const grouped = await linesByStore(b, { fresh: true });
    const shown = [];
    for (const { store, lines } of grouped) {
      if (store.state === 'skipped') continue;
      const c = checkOf(b, store.store_no);
      const out = [];
      for (const x of lines) {
        if (x.unreadable === 'store_unavailable') {
          // The store did not answer: nothing is known to have changed. The basket stays ready with every check (no
          // draft: that would drop them all and waste a passkey the buyer already passed); the buyer tries again.
          log({ action: 'approval_terms', outcome: 'refused', code: 'store_unavailable' });
          return { answer: { ...(await view(b)), refused: { store_no: store.store_no, line_no: x.line.line_no, reason: 'store_unavailable' } } };
        }
        const priced = c && c.lines.find((p) => p.line_no === x.line.line_no);
        const choice = x.product && priced && x.product.choices.find((ch) => ch.id === priced.variant_id);
        if (!choice || !choice.available || choice.amount !== priced.unit_minor || c.currency !== 'USD') {
          const reset = await writeState(b, claims, { version: b.version, action: 'draft', data: { picks: savedPicks(b) } });
          return { answer: { ...(await view(reset)), changed: true, refused: { store_no: store.store_no, line_no: x.line.line_no, reason: 'store_changed' } } };
        }
        out.push({ name: x.product.name, option: choice.title, quantity: x.line.quantity, unit_minor: priced.unit_minor });
      }
      shown.push({ merchant: store.merchant_domain, limit_minor: terms.limits[String(store.store_no)], lines: out });
    }
    return {
      body: {
        version: b.version, limits: terms.limits, line_set_digest: terms.line_set_digest,
        display_hash: displayHash({ stores: shown, totalMinor: terms.total_limit_minor, currency: 'USD' }),
        consent_version: terms.consent_version,
      },
    };
  }

  /** The presence start's answer for the page: the view plus the step, or the view with why it cannot start. */
  async function presenceAnswer(answer, b, claims, extra = {}) {
    if (answer.kind === 'ok' && PRESENCE_REF_RE.test(String(answer.body.presence_ref || ''))
        && PRESENCE_KINDS.has(answer.body.kind) && isPlainObject(answer.body.step)) {
      log({ action: 'presence', outcome: 'started' });
      return { ...(await view(b)), presence: { ...extra, presence_ref: answer.body.presence_ref, kind: answer.body.kind, step: answer.body.step } };
    }
    if (answer.kind === 'refused' && (answer.code === 'basket_stale' || answer.code === 'basket_changed')) throw new Refusal(409, 'stale');
    const reason = answer.kind === 'refused' && answer.code === 'buyer_presence_refused' ? 'buyer_presence_refused' : 'buyer_presence_unavailable';
    log({ action: 'presence', outcome: 'refused', code: reason });
    return { ...(await view(await loadBasket(b.basket_id, claims))), refused: { ...extra, reason } };
  }

  async function startPresence(b, claims) {
    if (!OPEN_PHASES.has(b.phase)) return view(b);
    const terms = await approvalTerms(b, claims);
    if (terms.answer) return terms.answer;
    return presenceAnswer(await backend.presence(b.basket_id, claims.agentId, terms.body), b, claims);
  }

  async function approve(b, claims, presenceRef) {
    if (!OPEN_PHASES.has(b.phase)) return view(b);
    const terms = await approvalTerms(b, claims);
    if (terms.answer) return terms.answer;
    const answer = await backend.approve(b.basket_id, claims.agentId, { ...terms.body, presence_ref: presenceRef });
    if (answer.kind === 'ok') {
      log({ action: 'approve', outcome: 'approved' });
      return view(answer.body);
    }
    if (answer.kind === 'refused') {
      log({ action: 'approve', outcome: 'refused', code: answer.code });
      return { ...(await view(await loadBasket(b.basket_id, claims))), refused: { reason: answer.code } };
    }
    throw new Refusal(503, 'unavailable');
  }

  function sessionFor(claims, env, b) {
    return mintBasketToken({
      kind: KIND.session, basketId: claims.basketId, agentId: claims.agentId, userRef: claims.userRef,
      aud: origin(env), secret: config.linkSecret(env), notAfter: horizon(b), now: now(),
    });
  }

  /** A paused store named by the body, at the version the page showed, with a well-formed ask above its limit. */
  function pausedStore(b, body) {
    const store = b.stores.find((s) => s.store_no === body.store_no);
    if (!store || store.state !== 'paused' || store.version !== body.store_version
        || !Number.isSafeInteger(store.asked_minor) || !Number.isSafeInteger(store.limit_minor)
        || store.asked_minor <= store.limit_minor) throw new Refusal(409, 'stale');
    return store;
  }

  async function act(req, id, env) {
    const body = req.body;
    if (!isPlainObject(body) || typeof body.action !== 'string') throw new Refusal(400, 'invalid');
    const secret = config.linkSecret(env);
    const aud = origin(env);
    let verified;
    if (body.action === 'open') {
      if (!keysAre(body, ['action', 'token'])) throw new Refusal(400, 'invalid');
      verified = verifyBasketToken(body.token, { kind: KIND.launch, basketId: id, aud, secret, now: now() });
    } else {
      verified = verifyBasketToken(String(req.headers[SESSION_HEADER] || ''), { kind: KIND.session, basketId: id, aud, secret, now: now() });
    }
    if (!verified.ok) throw new Refusal(401, 'link_invalid', { reason: verified.reason === 'expired' ? 'expired' : 'invalid' });
    const claims = verified.claims;
    if (body.action === 'photo') return photo(id, claims, body);
    const b = live(await loadBasket(id, claims));
    const versioned = (keys) => keysAre(body, keys) && Number.isSafeInteger(body.version) && body.version === b.version;
    let result;
    // Open past its expiry: only reads, and they say `expired`. Nothing is renewed.
    if (expiredOpen(b) && body.action !== 'open' && body.action !== 'read') return { state: 'expired' };
    switch (body.action) {
      case 'open':
      case 'read':
        if (body.action === 'read' && !keysAre(body, ['action'])) throw new Refusal(400, 'invalid');
        result = await view(b);
        break;
      case 'draft':
        if (!versioned(['action', 'version', 'picks']) || !OPEN_PHASES.has(b.phase)) throw new Refusal(409, 'stale');
        result = await view(await draft(b, claims, body.picks));
        break;
      case 'edit':
        // "Change" on the approval screen (Peng 12-15: changes happen before the approval, on our page).
        if (!versioned(['action', 'version']) || b.phase !== 'ready') throw new Refusal(409, 'stale');
        result = await view(await writeState(b, claims, { version: b.version, action: 'draft', data: { picks: savedPicks(b) } }));
        break;
      case 'check':
        if (!versioned(['action', 'version'])) throw new Refusal(409, 'stale');
        result = await check(b, claims);
        break;
      case 'remove_store':
        if (!versioned(['action', 'version', 'store_no']) || !Number.isSafeInteger(body.store_no)) throw new Refusal(409, 'stale');
        result = await view(await writeState(b, claims, { version: b.version, action: 'remove_store', store_no: body.store_no }));
        break;
      case 'cancel':
        if (!versioned(['action', 'version'])) throw new Refusal(409, 'stale');
        result = await view(await writeState(b, claims, { version: b.version, action: 'cancel' }));
        break;
      case 'presence':
        if (!versioned(['action', 'version', 'confirmed']) || body.confirmed !== true) throw new Refusal(409, 'stale');
        result = await startPresence(b, claims);
        break;
      case 'approve':
        if (!versioned(['action', 'version', 'confirmed', 'presence_ref']) || body.confirmed !== true
            || !PRESENCE_REF_RE.test(String(body.presence_ref))) throw new Refusal(409, 'stale');
        result = await approve(b, claims, body.presence_ref);
        break;
      case 'store_presence': {
        if (!keysAre(body, ['action', 'store_no', 'store_version', 'confirmed']) || body.confirmed !== true
            || !Number.isSafeInteger(body.store_no) || !Number.isSafeInteger(body.store_version)) throw new Refusal(400, 'invalid');
        const store = pausedStore(b, body);
        const answer = await backend.storePresence(id, claims.agentId, store.store_no, { store_version: store.version, limit_minor: store.asked_minor });
        result = await presenceAnswer(answer, b, claims, { store_no: store.store_no });
        break;
      }
      case 'reapprove_store':
      case 'skip_store': {
        const reapprove = body.action === 'reapprove_store';
        if (!keysAre(body, reapprove ? ['action', 'store_no', 'store_version', 'confirmed', 'presence_ref'] : ['action', 'store_no', 'store_version'])
            || !Number.isSafeInteger(body.store_no) || !Number.isSafeInteger(body.store_version)
            || (reapprove && (body.confirmed !== true || !PRESENCE_REF_RE.test(String(body.presence_ref))))) throw new Refusal(400, 'invalid');
        const store = pausedStore(b, body);
        const answer = !reapprove
          ? await backend.skipStore(id, claims.agentId, store.store_no, { store_version: store.version })
          // Exactly what the page showed: the store's own ask, read now from the backend, never a number from the page;
          // the passkey's reference is the backend's to confirm.
          : await backend.reapproveStore(id, claims.agentId, store.store_no, { store_version: store.version, limit_minor: store.asked_minor, presence_ref: body.presence_ref });
        if (answer.kind === 'ok') {
          log({ action: body.action, outcome: 'ok' });
          result = await view(answer.body);
        } else if (answer.kind === 'refused') {
          result = { ...(await view(await loadBasket(id, claims))), refused: { store_no: store.store_no, reason: answer.code } };
        } else {
          throw new Refusal(503, 'unavailable');
        }
        break;
      }
      case 'transfer': {
        if (!keysAre(body, ['action'])) throw new Refusal(400, 'invalid');
        const token = mintBasketToken({
          kind: KIND.launch, basketId: id, agentId: claims.agentId, userRef: claims.userRef, aud, secret,
          ttlSeconds: TRANSFER_SECONDS, notAfter: b.expires_at, now: now(),
        });
        result = { state: 'transfer', url: `${aud}/agenpaz/b/${id}#b=${token}` };
        break;
      }
      default:
        throw new Refusal(400, 'invalid');
    }
    // A closed or expired basket renews nothing: its page has nothing left to do.
    if (result && (result.state === 'closed' || result.state === 'expired')) return result;
    return { ...result, session: sessionFor(claims, env, b) };
  }

  /** A photo the last view of THIS basket, for THIS buyer, named; fetched server-side. Never a browser URL. */
  async function photo(id, claims, body) {
    if (!keysAre(body, ['action', 'line_no', 'variant_id']) || !Number.isSafeInteger(body.line_no)
        || !PHOTO_ID_RE.test(String(body.variant_id))) throw new Refusal(400, 'invalid');
    if (!photoBuckets.allow(`b:${id}`)) throw new Refusal(429, 'rate_limited');
    let entry = photoUrls.get(id);
    if (!entry || now() - entry.checkedAt > PHOTO_RECHECK_MS) {
      // The basket's phase, read again: only an open, unexpired basket serves photos (closed elsewhere included).
      const b = live(await loadBasket(id, claims));
      if (!OPEN_PHASES.has(b.phase) || expiredOpen(b)) {
        photoUrls.delete(id);
        throw new Refusal(404, 'not_found');
      }
      if (!entry || now() - entry.at > PHOTO_KEEP_MS) {
        await view(b);
        entry = photoUrls.get(id);
      } else {
        entry.checkedAt = now();
      }
    }
    if (entry && seconds() >= entry.expiresAt) {
      photoUrls.delete(id);
      throw new Refusal(401, 'link_invalid', { reason: 'expired' });
    }
    if (!entry || entry.agentId !== claims.agentId || entry.userRef !== claims.userRef || !imageFetcher) {
      throw new Refusal(404, 'not_found');
    }
    const photos = entry.lines[String(body.line_no)];
    const url = photos && (photos[String(body.variant_id)] || photos.product);
    if (!url) throw new Refusal(404, 'not_found');
    const image = await imageFetcher.get(url);
    if (!image || !image.ok || !PHOTO_TYPES.has(image.type) || !Buffer.isBuffer(image.body)) throw new Refusal(404, 'not_found');
    return { image };
  }

  const router = express.Router({ strict: true, caseSensitive: true });

  function served(req, env) {
    const aud = origin(env);
    return Boolean(config.available(env) && aud && backend && String(req.headers.host || '').toLowerCase() === new URL(aud).host);
  }

  router.get(PAGE_PATH_RE, (req, res, next) => {
    const env = envOf();
    if (!served(req, env)) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Content-Security-Policy', PAGE_CSP);
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), publickey-credentials-get=(), publickey-credentials-create=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.type('html');
    return res.status(200).send(PAGE_HTML);
  });

  router.get(/^\/agenpas\/assets\/(basket\.(?:js|css))$/, (req, res, next) => {
    const env = envOf();
    if (!served(req, env)) return next();
    const name = req.params[0];
    if (!assets) assets = Object.fromEntries(Object.keys(ASSETS).map((n) => [n, fs.readFileSync(path.join(ASSET_DIR, n))]));
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Type', ASSETS[name]);
    return res.status(200).send(assets[name]);
  });

  router.post(API_PATH_RE, async (req, res, next) => {
    const env = envOf();
    const aud = origin(env);
    if (!served(req, env)) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    const site = req.headers['sec-fetch-site'];
    if (req.headers.origin !== aud || (site !== undefined && site !== 'same-origin')) {
      return res.status(403).json({ error: 'forbidden' });
    }
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
      return res.status(415).json({ error: 'unsupported_media_type' });
    }
    const id = req.params[0];
    if (!BASKET_ID_RE.test(id)) return res.status(404).json({ error: 'not_found' });
    try {
      const answer = await act(req, id, env);
      if (answer && answer.image) {
        res.setHeader('Content-Type', answer.image.type);
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        return res.status(200).send(answer.image.body);
      }
      return res.json(answer);
    } catch (err) {
      if (err instanceof Refusal) {
        log({ action: String(req.body && req.body.action || '').slice(0, 16), outcome: 'refused', code: err.error });
        return res.status(err.status).json({ error: err.error, ...err.extra });
      }
      log({ outcome: 'error', code: err && err.name ? String(err.name).slice(0, 32) : 'error' });
      return res.status(503).json({ error: 'unavailable' });
    }
  });
  return router;
}

module.exports = { API_PATH_RE, ASSET_PATHS, PAGE_PATH_RE, APPROVAL_COPY, SESSION_HEADER, createBasketRouter, displayHash, startingPicks, variantOf };
