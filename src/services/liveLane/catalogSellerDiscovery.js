'use strict';

// Search results are leads only. A different merchant has its own signature,
// product page, variant and offer. Never transfer an option id between stores.
const { buildAnchorQuery, servedAgentIdOf, stopDialOn } = require('./getOffersLiveLane');
const { isSandbox } = require('../../config/platform');
const { hasSensitiveCatalogText } = require('../catalogSearchQuery');
const { createHash } = require('node:crypto');
const { productHandleFromUrl, numericVariantId, lookupIdsFor } = require('../ucpLiveOfferRead');
const { buildOfferBinding, urlPinnedVariant } = require('../catalogOfferBinding');

const SIGNATURE = /^sig_(?:[0-9a-f]{24}|[0-9a-f]{32})$/;
const MAX_DETAILS = 4;
const MAX_SELLERS = 2;
const RUN = Symbol('catalog seller discovery');
const bare = host => String(host || '').toLowerCase().replace(/^www\./, '');
const text = value => typeof value === 'string' ? value.trim() : '';

function usPage(url) {
  const seen = new Set();
  for (const [raw, value] of url.searchParams) {
    const key = raw.trim().toLowerCase();
    if (key === 'selling_plan') return false;
    if (!['country', 'currency', 'market', 'variant', 'sku'].includes(key)) continue;
    if (seen.has(key) || raw !== key) return false;
    seen.add(key);
    if (key === 'currency' && value !== 'USD') return false;
    if ((key === 'country' || key === 'market') && value !== 'US') return false;
  }
  return !(seen.has('variant') && seen.has('sku'));
}

function usEvidence(row) {
  return !row || ((row.country == null || row.country === 'US')
    && (row.market == null || row.market === 'US')
    && (row.currency == null || row.currency === 'USD'));
}

function productPage(raw, variant, anchor = false) {
  try {
    const url = new URL(raw);
    if (!usPage(url)) return null;
    const handle = productHandleFromUrl(url.href);
    const selector = urlPinnedVariant(url.href);
    if (selector.conflict || (selector.variantId && ((!anchor && selector.selectorParam !== 'variant') || selector.variantId !== variant))) return null;
    // Only the candidate goes to Shopify UCP. The original page can instead
    // be a retailer PDP with its own pinned SKU.
    if ((!handle && !(anchor && selector.variantId === variant && selector.selectorParam === 'sku')) || url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    return { host: bare(url.hostname), handle };
  } catch { return null; }
}

// A URL supplying a variant is also a claim about its store and product.
// Relative JSON-LD identifiers resolve against the listing's own page.
function sameOption(raw, variant, page, base) {
  if (numericVariantId(raw) !== variant) return false;
  if (!String(raw).includes('variant=')) return true;
  return matchesPage(raw, variant, page, base);
}

function matchesPage(raw, variant, page, base) {
  if (raw == null) return true;
  try {
    const other = productPage(new URL(raw, base).href, variant);
    return Boolean(page?.handle && other?.handle === page.handle && other.host === page.host);
  } catch { return false; }
}

function eligibleRow(row) {
  return row && usEvidence(row) && !row.suppression_reason && !row.suppressed
    && !row.commerce_suppressed && row.transaction_ready !== false && !row.source_unavailable_v1
    && row.current_own_offer_status !== 'unavailable' && row.sync_status !== 'archived' && row.serving_eligible !== false;
}

// Do not truncate at separators: a trailing word may mean refill, set or
// another concentration. Preserve digits, decimal points, SPF pluses and units.
function literal(value) {
  return text(value).normalize('NFC').toLowerCase().replace(/(?<=\d)\.0+(?=\D|$)/g, '')
    .replace(/(?<=\d)\s+(?=\d)/g, '_').replace(/[\s\[\]()#]/g, '');
}
// A product's options describe its range. Its selected_options and the
// matched variant's own option lists describe a selection. Each supplied
// representation must independently support the same complete option.
function optionsAgree(row, expected, productLevel = false) {
  const lists = [row.selected_options, row.selectedOptions, row.variant_attributes?.selected_options];
  if (!productLevel) lists.push(row.options);
  for (const raw of lists) {
    if (raw == null) continue;
    if (typeof raw !== 'object') return false;
    const list = Array.isArray(raw) ? raw : Object.entries(raw).map(([name, value]) => ({ name, value }));
    if (!list.length) continue;
    if (!expected) return false;
    const names = new Set();
    const values = [];
    for (const option of list) {
      const name = literal(option?.name);
      const claims = [option?.value, option?.label, option?.text].filter(v => v != null && v !== '').map(literal);
      if (!name || names.has(name) || !claims[0] || claims.some(v => v !== claims[0])) return false;
      names.add(name);
      values.push(claims[0]);
    }
    if (values.join('/') !== expected) return false;
  }
  return true;
}

// Accumulate vetoes only. No identifier here selects a variant or authorizes
// a read. SKU comparisons stay within one seller. Preserve leading zeros on
// SKUs, and compare UPC/EAN/GTIN representations at their common GTIN-14 width.
function evidence(previous, ...rows) {
  let { gtin, sku } = previous;
  for (const row of rows) {
    if (!row) continue;
    for (const raw of [row.gtin, row.barcode, row.upc, row.ean, row.gtin8, row.gtin12, row.gtin13, row.gtin14]) {
      if (raw == null || raw === '') continue;
      const digits = Number.isSafeInteger(raw) ? String(raw) : text(raw).replace(/[ -]/g, '');
      if (!/^(?:[0-9]{8}|[0-9]{12,14})$/.test(digits)) return null;
      const id = digits.padStart(14, '0');
      if (gtin && gtin !== id) return null;
      gtin = id;
    }
    for (const [k, raw] of Object.entries(row)) {
      if (raw == null || raw === '') continue;
      const nk = k.trim().toLowerCase().replace(/[\s_-]+/g, '');
      if (nk === 'skustate' || nk === 'skusha256' || nk === 'livelookupskusha256'
          || nk === 'skupayload' || nk === 'skualiases' || nk === 'skucount') continue;
      if (!(nk === 'sku' || nk === 'skuid' || nk === 'skucode' || nk === 'skunumber'
          || nk.endsWith('sku') || nk.endsWith('skuid'))) continue;
      const id = Number.isSafeInteger(raw) ? String(raw) : text(raw);
      if (!id || (sku && sku !== id)) return null;
      sku = id;
    }
  }
  return { gtin, sku };
}

function listingEvidence(product, option, variant, previous = {}) {
  const explicit = product.selected_variant_id;
  if (explicit != null && numericVariantId(explicit) !== variant) return null;
  if (product.selectedVariantId != null && numericVariantId(product.selectedVariantId) !== variant) return null;
  if (option.selectedVariantId != null && numericVariantId(option.selectedVariantId) !== variant) return null;
  // An unselected multi-option parent can carry a sibling's default identifiers.
  const scoped = explicit != null || product.variants.length === 1;
  return evidence(previous, option, option.variant_attributes, scoped && product);
}

function sameTitle(a, b) {
  const brand = literal(a.brand);
  const name = row => {
    // A storefront may append its own name. Keep every other suffix.
    const parts = text(row.title).split(' | ');
    const domain = productPage(row.destination_url)?.host.split('.')[0];
    const full = literal(parts.length === 2 && domain && literal(parts[1]) === domain ? parts[0] : row.title);
    if (full.startsWith(brand)) return full.slice(brand.length);
    const prefix = brand.replace(/['’]/g, '');
    return prefix && full.startsWith(prefix) ? full.slice(prefix.length) : full;
  };
  return Boolean(brand && brand === literal(b.brand) && name(a) && name(a) === name(b));
}

// pdpBuilder preserves a hidden single item when there is no choice to display.
// Only use this shape for a read-only comparison. The SKU is corroboration,
// never a lookup selector, a query term, or a substitute for a storefront ID.
function implicitItem(product, option) {
  const sku = text(option?.sku_id);
  const variant = text(option?.variant_id);
  if (product.variants.length !== 1 || option?.hidden_from_selector !== true
      || option.title !== '' || !Array.isArray(option.options) || !optionsAgree(option, null)
      || product.product_line_options?.length > 1
      || !/^[0-9]{6,20}$/.test(variant) || product.default_variant_id !== variant
      || !/^(?=.*[A-Za-z])(?=.*[0-9])[A-Za-z0-9_-]{5,40}$/.test(sku)) return null;
  const page = productPage(product.destination_url, variant);
  return page && matchesPage(option.url, variant, page, product.destination_url)
    ? { product, variant, sku, label: '', ...page } : null;
}

function selected(product, signature, id, label) {
  if (!SIGNATURE.test(signature) || product?.pivota_signature_id !== signature
      || !eligibleRow(product) || product.serving_eligible !== true || product.source !== 'external_seed'
      || !text(product.merchant_id) || !text(product.brand) || !text(product.title)
      || !Array.isArray(product.variants)) return null;
  const variants = product.variants;
  // A listing representative never chooses a shade for a buyer.
  if (!id && !label && variants.length !== 1) return null;
  const matching = variants.filter(v => label ? literal(v?.title) === label
    : !id || numericVariantId(v?.variant_id) === id);
  if (matching.length !== 1 || !eligibleRow(matching[0])) return null;
  const option = matching[0];
  const variant = numericVariantId(option.variant_id);
  const ids = variant && listingEvidence(product, option, variant);
  if (!ids || !optionsAgree(product, literal(option.title), true)) return null;
  if (option.hidden_from_selector) {
    const item = !id && !label && implicitItem(product, matching[0]);
    return item ? { signature, ids, ...item } : null;
  }
  const name = literal(option?.title);
  if (!variant || !name || !optionsAgree(option, name) || ['default', 'defaulttitle'].includes(name)
      || variants.filter(v => literal(v?.title) === name).length !== 1
      || variants.filter(v => numericVariantId(v?.variant_id) === variant).length !== 1) return null;
  const page = productPage(product.destination_url, variant, !label);
  if (!page || !sameOption(option.variant_id, variant, page, product.destination_url)
      || !matchesPage(option.url, variant, page, product.destination_url)) return null;
  return { signature, product, variant, name, ids, label: option.title, ...page };
}

function queriesFor(anchor) {
  const row = anchor.product;
  if (hasSensitiveCatalogText([row.brand, row.title, anchor.label].join(' '))) return [];
  return [...new Set([buildAnchorQuery({ ...row, variant_title: anchor.label }),
    buildAnchorQuery(row)].filter(q => q && q.length <= 180))];
}

function listingRefs(anchor, pages) {
  const refs = new Map();
  for (const page of pages) {
    for (const row of (page?.products || []).slice(0, 10)) {
      if (!eligibleRow(row)) continue;
      // Search display prefixes may differ from the seller's actual title.
      // Relax only candidate retrieval. Recheck the full detail before offers.resolve.
      const unprefixed = p => ({ ...p, title: text(p.title).replace(/^\[[^\]]+\]\s*/, '') });
      if (row.pivota_signature_id !== anchor.signature && !sameTitle(anchor.product, row)
          && !sameTitle(unprefixed(anchor.product), unprefixed(row))) continue;
      const siblings = Array.isArray(row.other_seller_listings) ? row.other_seller_listings.slice(0, MAX_DETAILS) : [];
      for (const listing of [row, ...siblings]) {
        if (!eligibleRow(listing)) continue;
        const id = listing.pivota_signature_id;
        const merchant = text(listing?.merchant_id);
        if (!merchant || !SIGNATURE.test(id) || id === anchor.signature || refs.has(id)
            || merchant === anchor.product.merchant_id) continue;
        refs.set(id, { id, merchant });
        if (refs.size === MAX_DETAILS) return [...refs.values()];
      }
    }
  }
  return [...refs.values()];
}

function candidateFor(anchor, ref, product) {
  if (product?.merchant_id !== ref.merchant || !sameTitle(anchor.product, product)) return null;
  const candidate = selected(product, ref.id, null, anchor.name);
  if (!candidate || candidate.host === anchor.host || candidate.variant === anchor.variant) return null;
  const gtin = anchor.ids.gtin;
  if (gtin && candidate.ids.gtin && candidate.ids.gtin !== gtin) return null;
  if (anchor.sku || candidate.sku) {
    // Keep every size, shade, pack and gift suffix. No title or brand stripping.
    const full = value => text(value).normalize('NFC').toLowerCase();
    if (!anchor.sku || anchor.sku !== candidate.sku
        || full(product.title) !== full(anchor.product.title)
        || full(product.brand) !== full(anchor.product.brand)) return null;
  }
  const binding = buildOfferBinding({
    platform: 'external_seed', merchant_id: ref.merchant, product_url: product.destination_url,
    source_variant_id: candidate.variant, merchant_domain: candidate.host,
  }, { servingMarket: 'US', servingCurrency: 'USD' });
  // Retain the anchor GTIN for the live comparison even if the other listing
  // omitted it. Never carry the original seller's SKU into that comparison.
  return { ...candidate, ids: { ...candidate.ids, gtin: candidate.ids.gtin || gtin }, binding, merchant: ref.merchant };
}

function offerEvidence(offer, candidate) {
  if (!optionsAgree(offer, candidate.name, true) || !optionsAgree(offer.source, candidate.name, true)) return null;
  return evidence(candidate.ids, offer, offer.source);
}

function boundOffer(offer, candidate, offerIsVariant) {
  const spec = offer?.execution_spec;
  const id = candidate.binding.source_variant_id;
  if (candidate.binding.store_domain !== candidate.host || id !== candidate.variant) return false;
  if (!eligibleRow(offer) || !eligibleRow(offer.source) || !eligibleRow(spec)
      || !usEvidence(offer.requires_live_verification) || !usEvidence(offer.live_read)
      || (spec.expected_currency != null && spec.expected_currency !== 'USD')
      || (offer.source.domain && bare(offer.source.domain) !== candidate.host)
      || offer.purchase_route !== 'affiliate_outbound' || offer.currency !== 'USD'
      || offer.source?.type !== 'external_seed' || offer.source.variant_match !== 'exact'
      || !offerIsVariant(offer, id) || bare(spec.merchant_domain) !== candidate.host
      || bare(offer.merchant_id) !== candidate.host) return false;
  const evidence = offerEvidence(offer, candidate);
  if (!evidence || lookupIdsFor(offer, 'US', 'USD')[0] !== id) return false;
  // The same v2 contract applies to the bound seller, including after a
  // merchant read. An implicit SKU never becomes a checkout selector.
  const binding = offer.source.referral_lookup_v2;
  if (candidate.sku && (binding?.variant_id !== id || spec.cart_url
      || spec.variant_id || offer.cart_prefilled || offer.requires_live_verification)) return false;
  if (binding && evidence.sku
      && binding.sku_sha256 !== createHash('sha256').update(evidence.sku).digest('hex')) return false;
  const ids = [spec.variant_id, binding?.variant_id,
    offer.requires_live_verification?.lookup_variant_id].filter(v => v != null);
  if (!ids.length || ![...ids, offer.source.variant_id].every(v =>
    sameOption(v, id, candidate, spec.pdp_url))) return false;
  for (const raw of [spec.pdp_url, offer.source.canonical_url, offer.source.destination_url]) {
    const page = productPage(raw, id);
    if (page?.host !== candidate.host || page.handle !== candidate.handle) return false;
  }
  if (spec.cart_url) {
    const cart = new URL(spec.cart_url);
    if (!usPage(cart) || cart.searchParams.has('variant') || cart.searchParams.has('sku')
        || cart.protocol !== 'https:' || cart.port || cart.username || cart.password
        || bare(cart.hostname) !== candidate.host || cart.searchParams.getAll('country').join() !== 'US'
        || cart.pathname !== '/cart/' + id + ':1' || cart.searchParams.has('selling_plan')) return false;
  }
  return true;
}

// Inspect the seller's actual option before the common reader projects
// price and stock. A matching parent title cannot overrule an option label.
function acceptsAnswer(payload, candidate, offer) {
  const ids = offerEvidence(offer, candidate);
  if (!ids || !usEvidence(payload) || !Array.isArray(payload?.products)) return false;
  let found = false;
  for (const product of payload.products) {
    for (const variant of product?.variants || []) {
      if (numericVariantId(variant?.id) !== candidate.variant) continue;
      if (found || !eligibleRow(product) || !eligibleRow(variant)
          || !listingEvidence(product, variant, candidate.variant, ids)
          || !optionsAgree(product, candidate.name, true) || !optionsAgree(variant, candidate.name)
          || !matchesPage(product.url, candidate.variant, candidate, candidate.product.destination_url)
          || !matchesPage(variant.url, candidate.variant, candidate, candidate.product.destination_url)
          || !sameOption(variant.id, candidate.variant, candidate, candidate.product.destination_url)
          || !usEvidence(variant.price) || variant.price?.currency !== 'USD') return false;
      found = true;
      const label = literal(variant.title);
      if (candidate.sku) {
        if (label && !['default', 'defaulttitle'].includes(label)) return false;
      } else if (label && label !== candidate.name) return false;
    }
  }
  return found;
}

function verified(offer, candidate, now) {
  const live = offer?.live_read;
  const spec = offer?.execution_spec;
  const checked = Date.parse(live?.checked_at);
  return live?.status === 'verified' && live.variant_id === candidate.variant
    && bare(live.host) === candidate.host && live.handle === candidate.handle
    && (!spec.expires_at || Date.parse(spec.expires_at) > now)
    && checked <= now && checked > now - 300000 && offer.currency === 'USD'
    && Number.isFinite(offer.price) && offer.price > 0 && offer.stock_verified === true
    && offer.in_stock === true && offer.merchant_price_verified === true
    && (!spec.cart_url || (Date.parse(spec.expected_total_expires_at) > now
      && spec.expected_currency === 'USD' && spec.expected_item_total === offer.price));
}

// Only the authenticated partner door can supply the proof hook. Proof
// unavailability is a refusal for a newly introduced seller.
function createCatalogSellerDiscovery({ invoke, context, doorCall, env = process.env, now = Date.now }) {
  return async function discover({ productId, namedVariant, existing, fetchOffers, readOffersLive,
    offerIsVariant, checkSellerOffers, stillEligible, log }) {
    const call = doorCall?.();
    if (!call?.door || call.synthetic || call.memo.has(RUN) || !SIGNATURE.test(productId)
        || typeof checkSellerOffers !== 'function' || !env.GET_OFFERS_CATALOG_SELLER_AGENT_IDS
        || isSandbox(env) || stopDialOn(env)) return null;
    const initial = context();
    const mode = initial?.auth_mode;
    const agent = servedAgentIdOf(initial);
    if (!agent) return null;
    if (namedVariant && !/^(?:gid:\/\/shopify\/ProductVariant\/)?[0-9]{6,20}$/.test(namedVariant)) return null;
    const requested = namedVariant ? numericVariantId(namedVariant) : null;
    const deadline = call.startedAtMs + 5000;
    if (now() >= deadline) return null;
    call.memo.set(RUN, true);
    const controller = new AbortController();
    const { signal } = controller;
    // Bind this operation to the same door, identity and current controls.
    // Re-evaluate at dispatch and delivery, including after async seller proof.
    const eligible = () => {
      const current = context();
      return doorCall() === call && !call.synthetic && current?.auth_mode === mode
        && servedAgentIdOf(current) === agent && (!stillEligible || stillEligible(agent))
        && !isSandbox(env) && !stopDialOn(env) && now() < deadline
        && (env.GET_OFFERS_CATALOG_SELLER_AGENT_IDS || '').split(',').some(s => s.trim() === agent);
    };
    const active = () => !signal.aborted && eligible();
    const counts = { queries: 0, listings: 0, matched: 0, reads: 0 };
    const detail = async id => {
      if (!active()) return null;
      const result = await invoke('get_product_detail', { product: { product_id: id }, market: 'US' }, {}, { signal });
      return !eligibleRow(result) || result.degraded_reads?.length || result.actions?.length === 0
        ? null : result.product;
    };
    async function attempt() {
      const anchor = selected(await detail(productId), productId, requested);
      if (!anchor || !active()) return null;
      const queries = queriesFor(anchor);
      counts.queries = queries.length;
      const pages = await Promise.allSettled(queries.map(query =>
        active() && invoke('find_products_multi', { search: { query, page_size: 10, market: 'US' } }, {}, { signal })));
      const refs = listingRefs(anchor, pages.map(r => r.value));
      counts.listings = refs.length;
      const details = await Promise.allSettled(refs.map(async ref => candidateFor(anchor, ref, await detail(ref.id))));
      const hosts = new Set(existing.filter(o => o?.live_read?.status !== 'skipped')
        .flatMap(o => [bare(o?.merchant_id), bare(o?.execution_spec?.merchant_domain)]));
      const candidates = [];
      for (const { value: candidate } of details) {
        if (!candidate || hosts.has(candidate.host)) continue;
        hosts.add(candidate.host);
        candidates.push(candidate);
        if (candidates.length === MAX_SELLERS) break;
      }
      counts.matched = candidates.length;
      if (!candidates.length || !active()) return null;
      const resolved = await Promise.allSettled(candidates.map(async candidate => {
        if (!active()) return null;
        const result = await fetchOffers({ product_id: candidate.signature, variant_id: candidate.variant,
          market: 'US', limit: 3, include_live_verification: true, signal });
        if (!eligibleRow(result) || result.degraded_reads?.length) return null;
        // The resolver cuts its result before the gateway checks the requested variant.
        const matches = result?.offers?.slice(0, 3).filter(o => boundOffer(o, candidate, offerIsVariant));
        return matches?.length === 1 ? { offer: matches[0], candidate } : null;
      }));
      const pairs = resolved.map(r => r.value).filter(Boolean);
      if (!pairs.length || !active()) return null;
      const remainsBound = (o, c) => {
        const original = selected(anchor.product, productId, requested);
        const same = (x, y) => x && x.host === y.host && x.handle === y.handle
          && x.variant === y.variant && x.name === y.name && x.sku === y.sku
          && x.ids.gtin === y.ids.gtin && x.ids.sku === y.ids.sku;
        if (!same(original, anchor)) return false;
        const ref = { id: c.signature, merchant: c.merchant };
        return same(candidateFor(original, ref, c.product), c) && boundOffer(o, c, offerIsVariant);
      };
      const byOffer = new Map(pairs.map(p => [p.offer, p.candidate]));
      const catalogGuard = {
        allowed(offer, host, variant) {
          const c = byOffer.get(offer);
          return active() && c && c.host === bare(host) && c.variant === variant
            && remainsBound(offer, c);
        },
        accepts: (offer, payload) => acceptsAnswer(payload, byOffer.get(offer), offer),
      };
      counts.reads = pairs.length;
      const live = await readOffersLive(pairs.map(p => p.offer),
        { market: 'US', currency: 'USD', freshMerchantRead: true, catalogGuard });
      if (!active() || live?.offers?.length !== pairs.length) return null;
      const approved = (o, c) => remainsBound(o, c) && verified(o, c, now());
      const valid = live.offers.filter((o, i) => approved(o, pairs[i].candidate));
      if (!valid.length || !active()) return null;
      const prices = new Map(valid.map(o => [o, o.price]));
      const denied = await checkSellerOffers(valid, 'US', { requireDecision: true });
      if (!active() || !(denied instanceof Map)) return null;
      const index = live.offers.findIndex((o, i) => prices.get(o) === o.price && !denied.has(o)
        && approved(o, pairs[i].candidate));
      if (index < 0) return null;
      const accepted = live.offers[index];
      const store = bare(accepted.execution_spec.merchant_domain);
      return { offer: accepted, current: () => eligible() && prices.get(accepted) === accepted.price && approved(accepted, pairs[index].candidate),
        replaces: existing.filter(o => o?.live_read?.status === 'skipped'
          && bare(o?.execution_spec?.merchant_domain || o?.merchant_id) === store) };
    }
    let timer;
    let result = null;
    try {
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(null); }, deadline - now());
      });
      result = await Promise.race([attempt(), timeout]);
      return result;
    } finally {
      clearTimeout(timer);
      controller.abort();
      log('get_offers_catalog_discovery', { ...counts, added: Number(Boolean(result)), timed_out: now() >= deadline });
    }
  };
}

module.exports = { createCatalogSellerDiscovery, selected, queriesFor, listingRefs, candidateFor };
