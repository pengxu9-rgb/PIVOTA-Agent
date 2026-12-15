'use strict';

/*
 * The picker's API on the AgenPas host (Chance fix plan step 5a). The page itself (GET /agenpas/s/<id>) is step 5b.
 *
 *   POST /agenpas/api/s/:selectionId   JSON {action, ...}. Exact Origin (the AgenPas public origin), Sec-Fetch-Site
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
 *   Every action but `open` carries `X-Selection-Session` (no cookie: an embedded WebView may drop it, and Chance
 *   runs one). Every answer renews the session token.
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
 * LOGS. Event, action, outcome, reason code. Never a token, a selection id, a URL or a body.
 */

const crypto = require('node:crypto');
const express = require('express');
const { isDeepStrictEqual } = require('node:util');

const config = require('./config');
const { KIND, TRANSFER_SECONDS, SELECTION_ID_RE, mintSelectionToken, verifySelectionToken } = require('./token');
const { SelectionUnavailable, shopifyOptions } = require('./productOptions');

const API_PATH_RE = /^\/agenpas\/api\/s\/(sel_[0-9a-f]{24})$/;
const SESSION_HEADER = 'x-selection-session';
const STORE_CACHE_MS = 30 * 1000;
const VARIANT_RE = /^[1-9][0-9]{0,19}$/;
// What the approve line and button say, versioned: its hash is the display_hash the backend stores with the approval.
const APPROVAL_COPY = 'agenpas-selection-approve-v1: Continue to checkout';
// The terms version the picker's approval carries to the purchase create (consent_version).
const CONSENT_VERSION = 'agenpas-selection-v1';
// Store reads per selection: a buyer tapping cannot make the gateway hammer a store.
const READS_PER_WINDOW = 30;
const READ_WINDOW_MS = 10 * 60 * 1000;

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
 *   fetchStore?: Function, env?: object, now?: () => number, logger?: object,
 * }} deps
 */
function createSelectionRouter(deps = {}) {
  const envOf = () => deps.env || process.env;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const backend = deps.backend;
  const logger = deps.logger && typeof deps.logger.warn === 'function' ? deps.logger : null;
  const cache = new Map(); // selection id -> {at, product, eligible}
  const reads = new Map(); // selection id -> {start, count}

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

  function readerFor(row, id) {
    return shopifyOptions({
      hosts: [row.merchant_domain],
      fetchStore: deps.fetchStore,
      beforeRead: async () => {
        const t = now();
        const r = reads.get(id);
        if (!r || t - r.start > READ_WINDOW_MS) {
          reads.set(id, { start: t, count: 1 });
          return true;
        }
        r.count += 1;
        return r.count <= READS_PER_WINDOW;
      },
    });
  }

  async function storeRead(row, agentId, { fresh = false } = {}) {
    const id = row.selection_id;
    const hit = cache.get(id);
    if (!fresh && hit && now() - hit.at < STORE_CACHE_MS) return hit;
    let product;
    try {
      product = await readerFor(row, id)({ product_url: row.product_url });
    } catch (err) {
      if (err instanceof SelectionUnavailable) throw new Refusal(409, 'store_read_failed', { reason: err.reason || null });
      throw new Refusal(503, 'unavailable');
    }
    // Which picks the catalog would price now (a hint: quote and approve decide). Unknown on any failure.
    let eligible = null;
    const ids = product.choices.filter((c) => c.available).map((c) => c.id).slice(0, 100);
    if (ids.length) {
      const answer = await backend.eligibility(id, agentId, { variant_ids: ids });
      if (answer.kind === 'ok' && Array.isArray(answer.body.eligible)) eligible = new Set(answer.body.eligible);
    }
    const entry = { at: now(), product, eligible };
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

  function checkoutLink(row, claims) {
    // The approve's answer names the purchase in `purchase` even when its started write was deferred (row `starting`).
    const purchaseId = row.purchase_id || (isPlainObject(row.purchase) ? row.purchase.purchase_id : null);
    const url = typeof purchaseId === 'string'
      ? deps.mintCheckoutLink({ purchaseId, agentId: claims.agentId, userRef: claims.userRef })
      : null;
    return url ? { state: 'checkout', url } : { state: 'check_status' };
  }

  async function view(row, claims) {
    if (row.phase === 'started') return checkoutLink(row, claims);
    if (row.phase === 'starting') return { state: 'check_status', version: row.version };
    if (row.phase === 'closed') return { state: 'closed' };
    if (Math.floor(now() / 1000) >= row.expires_at) return { state: 'expired' };
    const { product, eligible } = await storeRead(row, claims.agentId);
    const picks = isPlainObject(row.data) && Array.isArray(row.data.picks) ? row.data.picks : null;
    const common = {
      version: row.version, name: product.name, merchant: row.merchant_domain, model: product.model, picks,
      suggested: row.suggested_variant_id || null,
      choices: product.choices.map(({ id, title, available, amount }) => ({
        id, title, available,
        // "Not available through checkout" (with "View on store") when the catalog would not price it.
        checkout: available ? (eligible ? eligible.has(id) : null) : false,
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
    const { product: fresh } = await storeRead(row, claims.agentId, { fresh: true });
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
    const answer = await backend.quote(row.selection_id, claims.agentId, { version: row.version, variant_id: variantId });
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
      const { product: fresh } = await storeRead(row, claims.agentId, { fresh: true });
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
    const answer = await backend.approve(row.selection_id, claims.agentId, {
      version: row.version, ...approval, consent_version: CONSENT_VERSION });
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

  function sessionFor(claims, env, row) {
    return mintSelectionToken({
      kind: KIND.session, selectionId: claims.selectionId, agentId: claims.agentId, userRef: claims.userRef,
      aud: origin(env), secret: config.linkSecret(env), notAfter: Math.max(row.expires_at || 0, Math.floor(now() / 1000) + 60), now: now(),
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
    const row = await loadRow(id, claims);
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
        result = { state: 'transfer', url: `${aud}/agenpas/s/${id}#s=${token}` };
        break;
      }
      default:
        throw new Refusal(400, 'invalid');
    }
    return { ...result, session: sessionFor(claims, env, row) };
  }

  const router = express.Router({ strict: true, caseSensitive: true });
  router.post(API_PATH_RE, async (req, res, next) => {
    const env = envOf();
    const aud = origin(env);
    if (!config.available(env) || !aud || !backend) return next();
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== new URL(aud).host) return next();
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
      return res.json(await act(req, id, env));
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

module.exports = { API_PATH_RE, APPROVAL_COPY, CONSENT_VERSION, SESSION_HEADER, createSelectionRouter, displayHash, retainedPicks };
