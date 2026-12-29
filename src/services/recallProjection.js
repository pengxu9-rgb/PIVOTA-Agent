'use strict';

// A listed search alone gets a request-local product map from recallServeSurface. Carry its
// scope through the process's own authenticated loopback. The key expires when execute settles.
// A shared cache hit, a second caller's in-flight lookup or a client field cannot supply proof.
const { randomUUID } = require('node:crypto');
const { INVOKE_AUTH_CONTEXT } = require('../guardrails/syntheticContext');

const HEADER = 'x-pivota-recall-search';
const OUTBOUND = Symbol('recallSearch');
const INBOUND = Symbol('recallInvoke');
const TITLE = Symbol('primaryTitle');
const DEFER = Symbol.for('pivota.recall.deferOverlay');
const pending = new Map();

// Reuse only the authenticated one-use loopback correlation for title evidence.
// No recall context, search overlay, credential or account identifier crosses the hop.
function runTitle(title, execute) {
  if (INVOKE_AUTH_CONTEXT.getStore()?.[OUTBOUND]) return execute();
  return run(null, execute, title);
}

function primaryTitle(query) {
  const title = INVOKE_AUTH_CONTEXT.getStore()?.[TITLE];
  return title && title.query === query && !title.invalid ? title : null;
}

function skipCachedTitle() {
  const title = INVOKE_AUTH_CONTEXT.getStore()?.[OUTBOUND]?.title;
  if (title) title.invalid = true;
}

async function run(searchRows, execute, title) {
  const scope = { searchRows, title, hops: new Map(), active: true };
  try {
    return await INVOKE_AUTH_CONTEXT.run({ ...INVOKE_AUTH_CONTEXT.getStore(), [OUTBOUND]: scope }, execute);
  } finally {
    scope.active = false;
    for (const key of scope.hops.keys()) pending.delete(key);
    scope.hops.clear();
  }
}

function hopHeaders(url) {
  const scope = INVOKE_AUTH_CONTEXT.getStore()?.[OUTBOUND];
  if (!scope?.active) return {};
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(new URL(url).hostname)) return {};
  if (scope.title) {
    if (scope.title.started) scope.title.invalid = true;
    if (scope.title.invalid) return {};
    scope.title.started = true;
  }
  const key = randomUUID();
  const hop = { searchRows: scope.searchRows, title: scope.title, delivered: false };
  scope.hops.set(key, hop);
  pending.set(key, hop);
  return { [HEADER]: key };
}

function requestContext(req) {
  const key = req?.headers?.[HEADER];
  const hop = pending.get(key);
  if (!hop || !require('../invokeEgress').isKernelSearchHop(req)) return {};
  pending.delete(key); // Single use, even for a repeated hop.
  if (hop.title) return { [TITLE]: hop.title };
  const defer = hop.searchRows[DEFER];
  return { [INBOUND]: {
    hop, defer, deferred: typeof defer === 'function' && defer(true) === true,
    // Only the real merchant response for this invocation can add to these weak collections.
    answers: new WeakSet(), reads: new WeakMap(), marks: new WeakMap(),
  } };
}

function current() {
  return INVOKE_AUTH_CONTEXT.getStore()?.[INBOUND];
}

function cancelDeferredRead() {
  const ctx = current();
  if (ctx?.deferred) {
    ctx.deferred = false;
    ctx.defer(false);
  }
}

// Only the overlay owns this object. Keep proof by object identity, including across row
// spreads. A replay or a row reconstructed from JSON has no entry.
function mark(card, read) {
  const ctx = current();
  const variant = ctx?.reads.get(read);
  if (variant) ctx.marks.set(card.live_read, {
    variant, read, at: card.price_as_of, page: card.destination_url, offer: card.offer_id,
  });
}

function project(projected, card) {
  const ctx = current();
  if (!ctx) return;
  for (const field of ['variant_id', 'source_variant_id']) {
    const id = card[field];
    if ((typeof id === 'string' && id.length <= 200) || Number.isSafeInteger(id)) projected[field] = id;
  }
  const proof = ctx.marks.get(card.live_read);
  if (proof) {
    projected.live_read = evidenceOf(proof);
    ctx.marks.set(projected.live_read, proof);
  }
}

function evidenceOf({ read, at, variant }) {
  return {
    status: 'verified', market: read.market, currency: read.currency,
    variant_id: variant, variant_in_stock: read.available, checked_at: at,
  };
}

// The final exit also handles search lanes that skip the transport projection. Strip any
// upstream live_read and reassemble the small evidence contract from the current read.
function finish(body) {
  const ctx = current();
  if (!ctx || !Array.isArray(body?.products)) return body;
  ctx.hop.delivered = true;
  return filterEvidence(body, ctx);
}

// A direct backend search, a remote SELF_INVOKE_BASE or an older process did not run this
// invocation's verifier. Treat its rows as candidates, even if they claim a fresh live_read.
function received(body, headers) {
  const scope = INVOKE_AUTH_CONTEXT.getStore()?.[OUTBOUND];
  if (!scope) return body;
  const key = headers?.[HEADER];
  const hop = scope.hops.get(key);
  scope.hops.delete(key);
  if (hop) pending.delete(key);
  if (scope.title) {
    scope.title.received = hop?.title === scope.title && !!scope.title.proof;
    return body;
  }
  if (hop?.delivered || !Array.isArray(body?.products)) return body;
  return filterEvidence(body);
}

function filterEvidence(body, ctx) {
  const products = body.products.map((card) => {
    if (!card || !Object.hasOwn(card, 'live_read')) return card;
    const { live_read: raw, ...row } = card;
    const proof = ctx?.marks.get(raw);
    if (!proof || row.price_source !== 'live' || row.price_as_of !== proof.at) return row;
    const { read, variant } = proof;
    const { numericVariantId, urlNamedVariantId } = require('./ucpLiveOfferRead');
    if (row.destination_url !== proof.page || row.offer_id !== proof.offer ||
        (row.source_variant_id && numericVariantId(row.source_variant_id) !== variant) ||
        read.currency !== row.currency || read.amount !== Number(row.price) ||
        typeof read.available !== 'boolean' || (row.variant_id && numericVariantId(row.variant_id) !== variant)) return row;
    if (row.destination_url) {
      try {
        const page = new URL(row.destination_url);
        if (page.searchParams.has('selling_plan') ||
            (page.searchParams.has('variant') && urlNamedVariantId(page.href) !== variant)) return row;
      } catch {
        return row;
      }
    }
    return { ...row, source_variant_id: variant, live_read: evidenceOf(proof) };
  });
  return {
    ...body, products,
    ...(Array.isArray(body.results) ? { results: products } : {}),
    ...(Array.isArray(body.data?.products) ? { data: { ...body.data, products } } : {}),
  };
}

module.exports = { run, runTitle, primaryTitle, skipCachedTitle, hopHeaders, requestContext, current, cancelDeferredRead, mark, project, finish, received };
