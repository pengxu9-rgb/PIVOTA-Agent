'use strict';

/*
 * The picker on the AgenPas host (Chance fix plan steps 5a and 5b).
 *
 *   GET  /agenpaz/s/:selectionId       the page (a static shell; assets/select.js reads the token from the fragment)
 *   GET  /agenpas/assets/select.js|css its script and style (the AgenPas CSP: 'self' only, nothing inline)
 *   POST /agenpaz/api/s/:selectionId   JSON {action, ...}. Exact Origin (the AgenPas public origin), Sec-Fetch-Site
 *                                      same-origin when sent, JSON only (the host guard reads it, at most 4 KB).
 *     open      {token}                the launch token from the link's fragment -> a session token
 *     read      {}                     the current view
 *     draft     {version, picks}       a partial choice, saved (choosing)
 *     select    {version, variant_id}  the store re-read, the backend's quote, exact agreement -> verified_offer
 *     edit      {version}              back to choosing, the picks kept
 *     cancel    {version}              closed
 *     approve   {version, confirmed: true}   the store re-read, exact agreement with the quote, the backend's approve
 *                                      -> {state: "checkout", url: <AgenPas link>} (one "Continue to checkout" action,
 *                                      no interstitial: Peng 12-15)
 *     transfer  {}                     "Open in browser": a 5-minute launch link for the same selection
 *     photo     {variant_id | "product"}  the product's or that option's photo, fetched server-side through the
 *                                      AgenPas image fetcher (public hosts only, sniffed JPEG/PNG/WebP, <= 2 MiB); the
 *                                      page shows it as a data: URL. Never a URL from the browser.
 *   Every action but `open` carries `X-Selection-Session` (no cookie: an embedded WebView may drop it, and Chance
 *   runs one). Every answer renews the session token, never past the selection's own expiry.
 *
 * EXPIRY. Once now >= the row's expires_at every action is refused 401 {error: link_invalid, reason: expired}, in
 *   every phase (a started row included: no fresh checkout link, no transfer link, no photo). `photo` is limited per
 *   selection (PHOTO_LIMIT, 429 rate_limited); store reads per selection and per merchant host (HOST_READ_LIMIT).
 *
 * STATE. None here but a 30 s per-selection cache of the store read (B20: re-read on select and approve, always). The
 * row is the backend's (routes/agent_product_selections.py); two gateway instances serve the same selection.
 *
 * BINDING. A token names one selection, its agent and the buyer's gateway ref; the backend read is scoped by the agent,
 * and the row's own `gateway_user_ref` must equal the token's. Anything else is the same 404.
 *
 * DARK. Unless src/selection/config.available() (read per request) and the request is on the AgenPas public origin,
 * every request goes to next(): the path answers what it answered before.
 *
 * DOOR READ (AGENT_SELECTION_DOOR_READ_ENABLED, read per call; default off; Peng 12-16). A mirrored product's variant
 *   is sold only when something proves it: the seed's stored storefront proof (at most 7 days old) or the store's own
 *   UCP door, read moments ago. On, `deps.doorReader` (src/services/startPurchaseDoorRead.js, start_purchase's own
 *   reader) asks the door just before eligibility (every available variant: `door_reads`), quote and approve (the
 *   pick: `door_read`), and what the store said goes to the backend, which decides what it proves. A door that says
 *   nothing sends nothing: the call is the call it was. Off, no door is asked.
 *
 * THE CHAT (AGENT_SELECTION_CHAT_CHOICE_ENABLED, read per call; default off). An option the buyer named in the chat is on
 *   the row as `data.chosen_in_chat` beside its suggested variant, until a pick or a quote here. On, the view says so
 *   (`chosen_in_chat`): the page opens on that option and asks for its price at once, and reads again when the buyer comes
 *   back to it from the chat. It never approves: that stays the buyer's one tap. A row the backend closed because the chat
 *   opened the purchase (`data.closed_by`) says so whatever the switch says.
 *
 * LOGS. Event, action, outcome, reason code. Never a token, a selection id, a URL or a body.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { isDeepStrictEqual } = require('node:util');

const config = require('./config');
const { KIND, TRANSFER_SECONDS, SELECTION_ID_RE, mintSelectionToken, verifySelectionToken } = require('./token');
const { SelectionUnavailable, shopifyOptions } = require('./productOptions');
const { createCurrencyMemo } = require('./shownCurrency');
const { pack, sendPacked } = require('../agenpas/packedAsset');
const { createTokenBucketLimiter } = require('../services/publicReadRateLimit');

const API_PATH_RE = /^\/agenpaz\/api\/s\/(sel_[0-9a-f]{24})$/;
const PAGE_PATH_RE = /^\/agenpaz\/s\/(sel_[0-9a-f]{24})$/;
const ASSET_DIR = path.join(__dirname, 'assets');
const ASSETS = Object.freeze({
  'select.js': 'text/javascript; charset=utf-8',
  'select.css': 'text/css; charset=utf-8',
});
const ASSET_PATHS = Object.freeze(Object.keys(ASSETS).map((name) => `/agenpas/assets/${name}`));
const PHOTO_KEEP_MS = 15 * 60 * 1000;
const PHOTO_ID_RE = /^(?:product|[1-9][0-9]{0,19})$/;
const SESSION_HEADER = 'x-selection-session';
const STORE_CACHE_MS = 30 * 1000;
/** The picker's one market (the backend's selection routes price US/USD only): the door is read for it. */
const SELECTION_MARKET = 'US';
const VARIANT_RE = /^[1-9][0-9]{0,19}$/;
// What the approve line and button say, versioned: its hash is the display_hash the backend stores with the approval.
const APPROVAL_COPY = 'agenpas-selection-approve-v1: Continue to checkout';
// The terms version the picker's approval carries to the purchase create (consent_version).
const CONSENT_VERSION = 'agenpas-selection-v1';
// Store reads per selection: a buyer tapping cannot make the gateway hammer a store.
const READS_PER_WINDOW = 30;
const READ_WINDOW_MS = 10 * 60 * 1000;
// Store reads per merchant host, across every selection this instance serves: many links to one store (or one partner
// minting many) cannot make the gateway hammer that store either. A burst of 60, then one every 2 s.
const HOST_READ_LIMIT = Object.freeze({ capacity: 60, refillPerSecond: 1 / 2 });
// Photos, per selection: a page asks once per distinct picture (a few lanes at a time), so a burst of 40 and one a
// second only ever stops a script. Each photo is a server-side fetch from the store's CDN.
const PHOTO_LIMIT = Object.freeze({ capacity: 40, refillPerSecond: 1 });
// At most this many selections' read counters are kept; past it, lapsed windows go first, then the oldest.
const READS_MAX_KEYS = 5000;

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

/** An opaque key for a photo URL: the page groups options that share a picture, and never sees the URL. */
function photoKey(url) {
  return typeof url === 'string' ? crypto.createHash('sha256').update(url).digest('hex').slice(0, 16) : null;
}

/** The page: a static shell. No ids, no token, nothing from the request is written into it. */
const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>Choose your options · AgenPaz</title>
<link rel="icon" type="image/svg+xml" href="/agenpas/assets/agenpaz-mark-light.svg">
<link rel="stylesheet" href="/agenpas/assets/select.css">
<script src="/agenpas/assets/select.js" defer></script>
</head>
<body>
<header>
  <nav>
    <span class="brand"><img src="/agenpas/assets/agenpaz-lockup-light.svg" alt="AgenPaz"></span>
    <span class="market">US delivery · USD</span>
  </nav>
</header>
<main>
  <p id="loading" role="status">Opening your selection…</p>
  <div id="screen" hidden>
    <div class="panel">
      <figure>
        <img id="photo" hidden alt="">
        <button id="zoom" aria-label="Enlarge product photo" hidden>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="6.5" /><path d="m15 15 6 6M10 7v6m-3-3h6" /></svg>
        </button>
      </figure>
      <div class="intro">
        <div class="merchant"><span id="merchant"></span></div>
        <h1 id="name"></h1>
        <p id="meta"></p>
      </div>
      <section id="picker" aria-label="Choose your options">
        <p id="hint" hidden></p>
        <div id="groups"></div>
        <p id="notice" hidden role="alert"></p>
        <div id="summary">
          <div aria-live="polite" aria-atomic="true">
            <div class="barline">
              <div class="signal">
                <svg id="badge" viewBox="0 0 24 24" aria-hidden="true" hidden><path d="M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM8 12l3 3 5-6" /></svg>
                <span id="status"></span>
              </div>
              <span id="amount"></span>
            </div>
            <p id="option"></p>
            <p id="time"></p>
          </div>
          <button class="action" id="approve" disabled>Choose an option</button>
          <p class="trust">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></svg>
            No charge now. Review the total at checkout.
          </p>
        </div>
      </section>
    </div>
    <div class="aux-row">
      <button id="toBrowser" class="aux to-browser" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></svg>Open in your browser</button>
    </div>
  </div>
  <section id="finish" tabindex="-1" role="status" hidden>
    <h2></h2>
    <p></p>
    <div id="summaryText" hidden></div>
    <a class="action" id="next" hidden rel="noreferrer">Continue to checkout</a>
    <button id="retry" class="aux" hidden>Check status</button>
    <button id="finishToBrowser" class="aux to-browser" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></svg>Open in your browser</button>
  </section>
</main>
<noscript><p>Turn on JavaScript to choose your options.</p></noscript>
<dialog id="lightbox" aria-label="Product photo">
  <img id="enlarged" alt="">
  <button class="aux" id="dismiss">Close photo</button>
</dialog>
<dialog id="transfer" aria-labelledby="transferTitle">
  <h2 id="transferTitle">Open in your browser</h2>
  <p>Some apps can’t show card or passkey screens. Open this page in Safari or Chrome to finish there.</p>
  <p id="transferStatus" role="status"></p>
  <div class="copy-row" id="copyRow" hidden>
    <input id="transferUrl" type="text" readonly aria-label="Link to this selection" spellcheck="false">
    <button id="copy" class="copy">Copy</button>
  </div>
  <a id="openBrowser" class="action" target="_blank" rel="noreferrer" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></svg>Open in browser</a>
  <button id="transferRetry" class="aux" hidden>Get a new link</button>
  <p class="fine">This link works for 5 minutes, for this selection only. Don’t share it.</p>
  <button id="notNow" class="aux">Not now</button>
</dialog>
</body>
</html>
`;

const PAGE_CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "connect-src 'self'",
  "font-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  "frame-src 'none'",
].join('; ');

/** The hash of the approve line as the buyer saw it: the copy, the store's names, the price. Stored with the approval. */
function displayHash({ name, option, unitMinor, currency }) {
  return crypto.createHash('sha256').update(JSON.stringify([APPROVAL_COPY, name, option, unitMinor, currency])).digest('hex');
}

/** The picks to keep after the product changed: only an unambiguous prefix of the old ones, never a replacement. */
function retainedPicks(before, oldModel, fresh) {
  const partial = fresh.model.axes.map(() => null);
  if (!before || !oldModel) return partial;
  for (let i = 0; i < partial.length - 1; i++) {
    if (oldModel.axes[i]?.name !== fresh.model.axes[i].name) break;
    const matches = fresh.model.rows.filter((r) => before.values.slice(0, i + 1).every((v, j) => r.values[j] === v));
    if (!matches.some((r) => fresh.choices.some((c) => c.id === r.id && c.available))) break;
    partial[i] = before.values[i];
  }
  return partial;
}

/**
 * @param {{
 *   backend: ReturnType<import('./backend').createSelectionBackend>,
 *   mintCheckoutLink: (input: {purchaseId, agentId, userRef}) => string|null,  // src/agenpas/link.js mintAgenpasUrl
 *   imageFetcher?: {get: (url) => Promise<{ok, type?, body?}>},  // src/agenpas/productImage.js (shared instance)
 *   fetchStore?: Function, env?: object, now?: () => number, logger?: object,
 * }} deps
 */
function createSelectionRouter(deps = {}) {
  const envOf = () => deps.env || process.env;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const backend = deps.backend;
  const logger = deps.logger && typeof deps.logger.warn === 'function' ? deps.logger : null;
  const cache = new Map(); // selection id -> {at, product, eligible: Map(asked variant id -> boolean) | null}
  const currencies = createCurrencyMemo({ now }); // which product pages are priced in USD (display only)
  const reads = new Map(); // selection id -> {start, count}
  const photoUrls = new Map(); // selection id -> {at, agentId, userRef, expiresAt, urls}: what `photo` may fetch, for whom, until when
  const limits = isPlainObject(deps.limits) ? deps.limits : {};
  const hostReads = createTokenBucketLimiter({ ...HOST_READ_LIMIT, ...(limits.hostRead || {}), now });
  const photoBuckets = createTokenBucketLimiter({ ...PHOTO_LIMIT, ...(limits.photo || {}), now });
  let assets = null;

  /**
   * The store's door about these variants, or nothing. Never throws; off, never asks. `pick`: the ONE variant a quote or
   * approve is about, read on the reader's own pick slot when it has one (`readPick`), so another buyer's view fanning
   * out over the same store never makes this read `host_busy`.
   */
  async function doorReads(row, ids, { pick = false } = {}) {
    const reader = deps.doorReader;
    if (!config.doorReadEnabled(envOf()) || !reader) return null;
    const read = pick && typeof reader.readPick === 'function' ? reader.readPick : reader.readVariants;
    if (typeof read !== 'function') return null;
    try {
      const reads = await read.call(reader, { host: row.merchant_domain, variantIds: ids, country: SELECTION_MARKET });
      if (!isPlainObject(reads)) return null;
      // Only a block per asked variant goes on: anything else would make the backend refuse the whole call.
      const kept = {};
      for (const v of ids) if (isPlainObject(reads[v])) kept[v] = reads[v];
      return Object.keys(kept).length ? kept : null;
    } catch {
      return null;
    }
  }

  async function doorRead(row, variantId) {
    const reads = await doorReads(row, [variantId], { pick: true });
    return reads && isPlainObject(reads[variantId]) ? reads[variantId] : null;
  }

  function log(fields) {
    if (!logger) return;
    try {
      logger.warn({ event: 'product_selection_page', ...fields }, 'product selection page');
    } catch {
      // never changes the answer
    }
  }

  function origin(env) {
    return config.publicBaseUrl(env);
  }

  function pruneReads(t) {
    for (const [key, r] of reads) if (t - r.start > READ_WINDOW_MS) reads.delete(key);
    while (reads.size >= READS_MAX_KEYS) reads.delete(reads.keys().next().value);
  }

  /** One store read admitted: this selection's window first (a refusal there spends nothing), then the store's host. */
  function admitRead(id, host) {
    const t = now();
    const r = reads.get(id);
    if (!r || t - r.start > READ_WINDOW_MS) {
      if (!r && reads.size >= READS_MAX_KEYS) pruneReads(t);
      reads.delete(id);
      reads.set(id, { start: t, count: 1 });
    } else {
      r.count += 1;
      if (r.count > READS_PER_WINDOW) return false;
    }
    return hostReads.allow(`h:${String(host || '').toLowerCase()}`);
  }

  function readerFor(row, id, { fresh }) {
    return shopifyOptions({
      hosts: [row.merchant_domain],
      fetchStore: deps.fetchStore,
      currencies,
      askCurrency: !fresh,
      beforeRead: async (host) => admitRead(id, host || row.merchant_domain),
    });
  }

  /**
   * `doors: false` (select and approve's re-read): the door is asked about the ONE pick by the caller itself, so the
   * eligibility hint is not re-asked here with a fan-out over every variant (review F1 of PIVOTA-Agent#2736): while the
   * door read is on, the last hint stands (or none). Off, the re-read asks eligibility exactly as before.
   */
  async function storeRead(row, agentId, { fresh = false, doors = true } = {}) {
    const id = row.selection_id;
    const hit = cache.get(id);
    if (!fresh && hit && now() - hit.at < STORE_CACHE_MS) return hit;
    let product;
    try {
      product = await readerFor(row, id, { fresh })({ product_url: row.product_url });
    } catch (err) {
      if (err instanceof SelectionUnavailable) throw new Refusal(409, 'store_read_failed', { reason: err.reason || null });
      // StoreUnavailable (a bot wall, a rate limit, the store down), a transport error: retryable, the row untouched.
      throw new Refusal(503, 'unavailable');
    }
    // Which picks the backend would quote now (a hint: quote and approve decide). Unknown on any failure, and for the
    // options past the 100 one call may ask about: an option nobody asked about is never shown as unavailable.
    let eligible = null;
    let at = now();
    const ids = product.choices.filter((c) => c.available).map((c) => c.id).slice(0, 100);
    if (ids.length && !doors && config.doorReadEnabled(envOf())) {
      // The hint is NOT asked again here. The last one stands only for the same variants, and keeps its own time, so it
      // still expires on schedule (STORE_CACHE_MS) and the next view asks afresh; a changed set has no hint (unknown).
      const before = hit ? hit.product.choices.filter((c) => c.available).map((c) => c.id).slice(0, 100) : null;
      if (hit && hit.eligible && before.length === ids.length && before.every((v, i) => v === ids[i])) {
        eligible = hit.eligible;
        at = hit.at;
      }
    } else if (ids.length) {
      const reads = await doorReads(row, ids);
      const answer = await backend.eligibility(id, agentId, { variant_ids: ids, ...(reads ? { door_reads: reads } : {}) });
      if (answer.kind === 'ok' && Array.isArray(answer.body.eligible)) {
        const allowed = new Set(answer.body.eligible);
        eligible = new Map(ids.map((v) => [v, allowed.has(v)]));
      }
    }
    const entry = { at, product, eligible };
    cache.set(id, entry);
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
    return entry;
  }

  async function loadRow(id, claims) {
    const answer = await backend.read(id, claims.agentId);
    if (answer.kind === 'refused') throw new Refusal(404, 'not_found');
    if (answer.kind !== 'ok') throw new Refusal(503, 'unavailable');
    const row = answer.body;
    if (row.selection_id !== id || row.agent_id !== claims.agentId || row.gateway_user_ref !== claims.userRef) {
      throw new Refusal(404, 'not_found');
    }
    return row;
  }

  /**
   * The selection's own expiry ends EVERY answer, whatever its phase: no view, no session renewal, no checkout link, no
   * transfer link, no photo once now >= expires_at. (Before: a `started` row answered a freshly minted checkout link
   * ahead of the expiry check, and each answer renewed the session at least 60 s past now, so a client reading every
   * 50 s kept minting links after the selection expired.) A row without a usable expiry is treated as expired.
   */
  function live(row) {
    if (!Number.isSafeInteger(row.expires_at) || Math.floor(now() / 1000) >= row.expires_at) {
      throw new Refusal(401, 'link_invalid', { reason: 'expired' });
    }
    return row;
  }

  function checkoutLink(row, claims) {
    // The approve's answer names the purchase in `purchase` even when its started write was deferred (row `starting`).
    const purchaseId = row.purchase_id || (isPlainObject(row.purchase) ? row.purchase.purchase_id : null);
    const url = typeof purchaseId === 'string'
      ? deps.mintCheckoutLink({ purchaseId, agentId: claims.agentId, userRef: claims.userRef })
      : null;
    return url ? { state: 'checkout', url } : { state: 'check_status' };
  }

  async function view(row, claims) {
    const pickable = !['started', 'starting', 'closed'].includes(row.phase) && Math.floor(now() / 1000) < row.expires_at;
    if (!pickable) photoUrls.delete(row.selection_id); // nothing left to choose: no photos either
    if (row.phase === 'started') return checkoutLink(live(row), claims);
    if (row.phase === 'starting') return { state: 'check_status', version: row.version };
    if (row.phase === 'closed') {
      return { state: 'closed', ...(isPlainObject(row.data) && row.data.closed_by === 'chat' ? { closed_by: 'chat' } : {}) };
    }
    if (Math.floor(now() / 1000) >= row.expires_at) return { state: 'expired' };
    const { product, eligible } = await storeRead(row, claims.agentId);
    const picks = isPlainObject(row.data) && Array.isArray(row.data.picks) ? row.data.picks : null;
    const photos = isPlainObject(product.photos) ? product.photos : {};
    photoUrls.delete(row.selection_id);
    photoUrls.set(row.selection_id, {
      at: now(), agentId: claims.agentId, userRef: claims.userRef, expiresAt: row.expires_at, urls: photos,
    });
    if (photoUrls.size > 5000) photoUrls.delete(photoUrls.keys().next().value);
    const canShow = Boolean(deps.imageFetcher) && Object.keys(photos).length > 0;
    const common = {
      version: row.version, name: product.name, merchant: row.merchant_domain, model: product.model, picks,
      suggested: row.suggested_variant_id || null,
      ...(config.chatChoiceEnabled(envOf())
        // A quote keeps the row's other data: from then on the page's own word (the option it priced) counts.
        ? { chosen_in_chat: Boolean(row.suggested_variant_id) && isPlainObject(row.data)
          && row.data.chosen_in_chat === true && !row.data.quote } : {}),
      photos: canShow,
      product_photo: canShow ? photoKey(photos.product) : null,
      choices: product.choices.map(({ id, title, available, amount }) => ({
        id, title, available,
        ...(canShow && photos[id] ? { photo: photoKey(photos[id]) } : {}),
        // "Not available through checkout" (with "View on store") when the backend would not quote it; null: unknown.
        checkout: available ? (eligible?.get(id) ?? null) : false,
        ...(product.currency === 'USD' ? { listed_minor: amount } : {}),
      })),
    };
    const quote = isPlainObject(row.data) && isPlainObject(row.data.quote) ? row.data.quote : null;
    const nowS = Math.floor(now() / 1000);
    if (row.phase === 'verified' && quote && row.offer_expires_at > nowS) {
      return {
        ...common, state: 'verified_offer', variant_id: quote.variant_id,
        option: (product.choices.find((c) => c.id === quote.variant_id) || {}).title || quote.variant_title,
        unit_minor: quote.unit_minor, currency: quote.currency, quantity: 1, offer_expires_at: row.offer_expires_at,
      };
    }
    // review_required: the checkout refused the approved item; the buyer chooses again (nothing was opened).
    return { ...common, state: 'choose_variant', expired_offer: row.phase === 'verified', review_required: row.phase === 'review_required' };
  }

  async function writeState(row, claims, body) {
    const answer = await backend.state(row.selection_id, claims.agentId, body);
    if (answer.kind === 'ok') return answer.body;
    if (answer.kind === 'refused' && answer.status === 409) throw new Refusal(409, 'stale');
    if (answer.kind === 'refused') throw new Refusal(400, 'invalid');
    throw new Refusal(503, 'unavailable');
  }

  /** The product changed between reads: back to choosing with only an unambiguous prefix of the picks. */
  async function changed(row, claims, before, oldModel, fresh) {
    cache.set(row.selection_id, { at: now(), product: fresh, eligible: null });
    const picks = retainedPicks(before, oldModel, fresh);
    const next = await writeState(row, claims, { version: row.version, action: 'draft', data: { picks } });
    return { ...(await view(next, claims)), changed: true };
  }

  async function select(row, claims, variantId) {
    if (!['choosing', 'verified', 'review_required'].includes(row.phase)) throw new Refusal(409, 'stale');
    const old = cache.get(row.selection_id);
    const { product: fresh } = await storeRead(row, claims.agentId, { fresh: true, doors: false });
    const variant = fresh.choices.find((c) => c.id === variantId);
    if (!variant) throw new Refusal(400, 'invalid');
    const before = old && old.product.model.rows.find((r) => r.id === variantId);
    const after = fresh.model.rows.find((r) => r.id === variantId);
    if (!variant.available || !after || fresh.name !== (old ? old.product.name : fresh.name)) {
      return changed(row, claims, before, old && old.product.model, fresh);
    }
    if (row.phase === 'review_required') {
      row = await writeState(row, claims, { version: row.version, action: 'draft', data: { picks: after.values } });
    }
    const read = await doorRead(row, variantId);
    const answer = await backend.quote(row.selection_id, claims.agentId, {
      version: row.version, variant_id: variantId, ...(read ? { door_read: read } : {}) });
    if (answer.kind === 'refused') {
      if (answer.code === 'selection_stale') throw new Refusal(409, 'stale');
      return { ...(await view(row, claims)), refused: { variant_id: variantId, reason: answer.code } };
    }
    if (answer.kind !== 'ok') throw new Refusal(503, 'unavailable');
    const q = answer.body.quote;
    // Exact agreement between what the store shows and what the backend will charge, or the buyer chooses again.
    // Names are the catalog's and may be spelled differently from the page: the store's own name is checked between
    // reads (B24); here the item and the price must agree exactly.
    if (!q || q.variant_id !== variantId || q.currency !== 'USD' || q.unit_minor !== variant.amount) {
      const next = await writeState(answer.body, claims, {
        version: answer.body.version, action: 'draft', data: { picks: after.values } });
      return { ...(await view(next, claims)), refused: { variant_id: variantId, reason: 'price_mismatch' } };
    }
    return view(answer.body, claims);
  }

  async function approve(row, claims) {
    let approval;
    if (row.phase === 'starting' && row.approval) {
      // A lost answer: the same approval again; the backend replays the purchase under the row's key.
      approval = { variant_id: row.approval.variant_id, unit_minor: row.approval.unit_minor, display_hash: row.approval.display_hash };
    } else {
      const quote = isPlainObject(row.data) && isPlainObject(row.data.quote) ? row.data.quote : null;
      if (row.phase !== 'verified' || !quote || !(row.offer_expires_at > Math.floor(now() / 1000))) throw new Refusal(409, 'stale');
      const old = cache.get(row.selection_id);
      const { product: fresh } = await storeRead(row, claims.agentId, { fresh: true, doors: false });
      const variant = fresh.choices.find((c) => c.id === quote.variant_id);
      const before = old && old.product.model.rows.find((r) => r.id === quote.variant_id);
      const after = fresh.model.rows.find((r) => r.id === quote.variant_id);
      const oldVariant = old && old.product.choices.find((c) => c.id === quote.variant_id);
      if (!variant || !variant.available || !after || variant.amount !== quote.unit_minor
          || (old && (fresh.name !== old.product.name || !oldVariant || oldVariant.title !== variant.title
            || !isDeepStrictEqual(old.product.model.axes.map((a) => a.name), fresh.model.axes.map((a) => a.name))))) {
        return changed(row, claims, before || after, old ? old.product.model : fresh.model, fresh);
      }
      approval = {
        variant_id: quote.variant_id, unit_minor: quote.unit_minor,
        display_hash: displayHash({ name: fresh.name, option: variant.title, unitMinor: quote.unit_minor, currency: quote.currency }),
      };
    }
    const read = await doorRead(row, approval.variant_id);
    const answer = await backend.approve(row.selection_id, claims.agentId, {
      version: row.version, ...approval, consent_version: CONSENT_VERSION, ...(read ? { door_read: read } : {}) });
    if (answer.kind === 'ok') {
      log({ action: 'approve', outcome: 'started' });
      return checkoutLink(answer.body, claims);
    }
    if (answer.kind === 'refused') {
      // A definite answer (stale, price changed, quote expired, or the checkout refused: review_required). Show the
      // row as it is now.
      log({ action: 'approve', outcome: 'refused', code: answer.code });
      const next = await loadRow(row.selection_id, claims);
      return { ...(await view(next, claims)), refused: { reason: answer.code } };
    }
    // Unknown outcome: the row is `starting`; the page offers the same "Continue to checkout" again.
    log({ action: 'approve', outcome: 'unknown', code: answer.code });
    return { state: 'check_status' };
  }

  /** A photo the last view of THIS selection, for THIS buyer, named; fetched server-side. Never a browser URL. */
  async function photo(id, claims, body) {
    if (!keysAre(body, ['action', 'variant_id']) || !PHOTO_ID_RE.test(String(body.variant_id))) throw new Refusal(400, 'invalid');
    if (!photoBuckets.allow(`s:${id}`)) throw new Refusal(429, 'rate_limited');
    let entry = photoUrls.get(id);
    if (!entry || now() - entry.at > PHOTO_KEEP_MS) {
      await view(live(await loadRow(id, claims)), claims);
      entry = photoUrls.get(id);
    }
    if (entry && Math.floor(now() / 1000) >= entry.expiresAt) {
      photoUrls.delete(id);
      throw new Refusal(401, 'link_invalid', { reason: 'expired' });
    }
    if (!entry || entry.agentId !== claims.agentId || entry.userRef !== claims.userRef || !deps.imageFetcher) {
      throw new Refusal(404, 'not_found');
    }
    const url = entry.urls[body.variant_id] || entry.urls.product;
    if (!url) throw new Refusal(404, 'not_found');
    const image = await deps.imageFetcher.get(url);
    if (!image || !image.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(image.type) || !Buffer.isBuffer(image.body)) {
      throw new Refusal(404, 'not_found');
    }
    return { image };
  }

  function sessionFor(claims, env, row) {
    return mintSelectionToken({
      kind: KIND.session, selectionId: claims.selectionId, agentId: claims.agentId, userRef: claims.userRef,
      aud: origin(env), secret: config.linkSecret(env), notAfter: row.expires_at, now: now(),
    });
  }

  async function act(req, id, env) {
    const body = req.body;
    if (!isPlainObject(body) || typeof body.action !== 'string') throw new Refusal(400, 'invalid');
    const secret = config.linkSecret(env);
    const aud = origin(env);
    let verified;
    if (body.action === 'open') {
      if (!keysAre(body, ['action', 'token'])) throw new Refusal(400, 'invalid');
      verified = verifySelectionToken(body.token, { kind: KIND.launch, selectionId: id, aud, secret, now: now() });
    } else {
      verified = verifySelectionToken(String(req.headers[SESSION_HEADER] || ''), {
        kind: KIND.session, selectionId: id, aud, secret, now: now() });
    }
    if (!verified.ok) throw new Refusal(401, 'link_invalid', { reason: verified.reason === 'expired' ? 'expired' : 'invalid' });
    const claims = verified.claims;
    if (body.action === 'photo') return photo(id, claims, body);
    const row = live(await loadRow(id, claims));
    const versioned = (keys) => keysAre(body, keys) && Number.isSafeInteger(body.version) && body.version === row.version;
    let result;
    switch (body.action) {
      case 'open':
      case 'read':
        if (body.action === 'read' && !keysAre(body, ['action'])) throw new Refusal(400, 'invalid');
        result = await view(row, claims);
        break;
      case 'draft': {
        if (!versioned(['action', 'version', 'picks'])) throw new Refusal(409, 'stale');
        const { product } = await storeRead(row, claims.agentId);
        const picks = body.picks;
        const model = product.model;
        if (!Array.isArray(picks) || picks.length !== model.axes.length || !picks.includes(null)
            || !model.rows.some((r) => picks.every((v, i) => v === null || v === r.values[i])
              && product.choices.some((c) => c.id === r.id && c.available))) throw new Refusal(400, 'invalid');
        result = await view(await writeState(row, claims, { version: row.version, action: 'draft', data: { picks } }), claims);
        break;
      }
      case 'select':
        if (!versioned(['action', 'version', 'variant_id']) || !VARIANT_RE.test(String(body.variant_id))) {
          throw new Refusal(409, 'stale');
        }
        result = await select(row, claims, body.variant_id);
        break;
      case 'edit': {
        if (!versioned(['action', 'version']) || row.phase !== 'verified') throw new Refusal(409, 'stale');
        const { product } = await storeRead(row, claims.agentId);
        const quote = row.data && row.data.quote;
        const kept = quote && product.model.rows.find((r) => r.id === quote.variant_id);
        const picks = kept ? kept.values.map((v, i, all) => (i === all.length - 1 ? null : v)) : product.model.axes.map(() => null);
        result = await view(await writeState(row, claims, { version: row.version, action: 'draft', data: { picks } }), claims);
        break;
      }
      case 'cancel':
        if (!versioned(['action', 'version'])) throw new Refusal(409, 'stale');
        result = await view(await writeState(row, claims, { version: row.version, action: 'cancel' }), claims);
        break;
      case 'approve':
        if (!versioned(['action', 'version', 'confirmed']) || body.confirmed !== true) throw new Refusal(409, 'stale');
        result = await approve(row, claims);
        break;
      case 'transfer': {
        if (!keysAre(body, ['action'])) throw new Refusal(400, 'invalid');
        const token = mintSelectionToken({
          kind: KIND.launch, selectionId: id, agentId: claims.agentId, userRef: claims.userRef, aud, secret,
          ttlSeconds: TRANSFER_SECONDS, notAfter: row.expires_at, now: now(),
        });
        result = { state: 'transfer', url: `${aud}/agenpaz/s/${id}#s=${token}` };
        break;
      }
      default:
        throw new Refusal(400, 'invalid');
    }
    return { ...result, session: sessionFor(claims, env, row) };
  }

  const router = express.Router({ strict: true, caseSensitive: true });

  /** The picker answers only on the AgenPas public origin's host, and only while fully configured. */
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

  router.get(/^\/agenpas\/assets\/(select\.(?:js|css))$/, (req, res, next) => {
    const env = envOf();
    if (!served(req, env)) return next();
    const name = req.params[0];
    if (!assets) assets = Object.fromEntries(Object.keys(ASSETS).map((n) => [n, pack(fs.readFileSync(path.join(ASSET_DIR, n)))]));
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Type', ASSETS[name]);
    return sendPacked(req, res, assets[name]);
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
    if (!SELECTION_ID_RE.test(id)) return res.status(404).json({ error: 'not_found' });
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

module.exports = { API_PATH_RE, ASSET_PATHS, PAGE_PATH_RE, APPROVAL_COPY, CONSENT_VERSION, SESSION_HEADER, createSelectionRouter, displayHash, retainedPicks };
