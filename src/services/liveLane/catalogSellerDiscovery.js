'use strict';

// Search results are leads only. A different merchant has its own signature,
// product page, variant and offer. Never transfer an option id between stores.
const { buildAnchorQuery, servedAgentIdOf, stopDialOn } = require('./getOffersLiveLane');
const { isSandbox } = require('../../config/platform');
const { hasSensitiveCatalogText } = require('../catalogSearchQuery');
const { productHandleFromUrl, numericVariantId } = require('../ucpLiveOfferRead');
const { buildOfferBinding, urlPinnedVariant } = require('../catalogOfferBinding');

const SIGNATURE = /^sig_(?:[0-9a-f]{24}|[0-9a-f]{32})$/;
const MAX_DETAILS = 4;
const MAX_SELLERS = 2;
const RUN = Symbol('catalog seller discovery');
const bare = host => String(host || '').toLowerCase().replace(/^www\./, '');
const text = value => typeof value === 'string' ? value.trim() : '';

function productPage(raw, variant, anchor = false) {
  try {
    const url = new URL(raw);
    const handle = productHandleFromUrl(url.href);
    const selector = urlPinnedVariant(url.href);
    if (selector.conflict || (selector.variantId && ((!anchor && selector.selectorParam !== 'variant') || selector.variantId !== variant))) return null;
    // Only the candidate goes to Shopify UCP. The original page can instead
    // be a retailer PDP with its own pinned SKU.
    if ((!handle && !(anchor && selector.variantId === variant && selector.selectorParam === 'sku')) || url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    return { host: bare(url.hostname), handle };
  } catch { return null; }
}

// Do not truncate at separators: a trailing word may mean refill, set or
// another concentration. Preserve digits, decimal points, SPF pluses and units.
function literal(value) {
  return text(value).normalize('NFC').toLowerCase().replace(/(?<=\d)\.0+(?=\D|$)/g, '')
    .replace(/(?<=\d)\s+(?=\d)/g, '_').replace(/[\s\[\]()#]/g, '');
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
      || option.title !== '' || !Array.isArray(option.options) || option.options.length
      || option.current_own_offer_status === 'unavailable' || product.product_line_options?.length > 1
      || !/^[0-9]{6,20}$/.test(variant) || product.default_variant_id !== variant
      || !/^(?=.*[A-Za-z])(?=.*[0-9])[A-Za-z0-9_-]{5,40}$/.test(sku)) return null;
  const page = productPage(product.destination_url, variant);
  return page ? { product, variant, sku, label: '', ...page } : null;
}

function selected(product, signature, id, label) {
  if (!SIGNATURE.test(signature) || product?.pivota_signature_id !== signature
      || product.serving_eligible !== true || product.source !== 'external_seed'
      || !text(product.merchant_id) || !text(product.brand) || !text(product.title)
      || !Array.isArray(product.variants)) return null;
  const variants = product.variants;
  // A listing representative never chooses a shade for a buyer.
  if (!id && !label && variants.length !== 1) return null;
  const matching = variants.filter(v => label ? literal(v?.title) === label
    : !id || numericVariantId(v?.variant_id) === id);
  if (matching.length !== 1) return null;
  if (matching[0]?.hidden_from_selector) {
    const item = !id && !label && implicitItem(product, matching[0]);
    return item ? { signature, ...item } : null;
  }
  const option = matching[0];
  const variant = numericVariantId(option?.variant_id);
  const name = literal(option?.title);
  if (!variant || !name || ['default', 'defaulttitle'].includes(name)
      || variants.filter(v => literal(v?.title) === name).length !== 1
      || variants.filter(v => numericVariantId(v?.variant_id) === variant).length !== 1) return null;
  const page = productPage(product.destination_url, variant, !label);
  if (!page) return null;
  return { signature, product, variant, name, label: option.title, ...page };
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
      if (!row) continue;
      // Search display prefixes may differ from the seller's actual title.
      // Relax only candidate retrieval. Recheck the full detail before offers.resolve.
      const unprefixed = p => ({ ...p, title: text(p.title).replace(/^\[[^\]]+\]\s*/, '') });
      if (row.pivota_signature_id !== anchor.signature && !sameTitle(anchor.product, row)
          && !sameTitle(unprefixed(anchor.product), unprefixed(row))) continue;
      const siblings = Array.isArray(row.other_seller_listings) ? row.other_seller_listings.slice(0, MAX_DETAILS) : [];
      for (const listing of [row, ...siblings]) {
        const id = listing?.pivota_signature_id;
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
  return { ...candidate, binding };
}

function boundOffer(offer, candidate, offerIsVariant) {
  const spec = offer?.execution_spec;
  const id = candidate.binding.source_variant_id;
  if (candidate.binding.store_domain !== candidate.host || id !== candidate.variant) return false;
  if (!spec || offer.purchase_route !== 'affiliate_outbound' || offer.currency !== 'USD'
      || offer.source?.type !== 'external_seed' || offer.source.variant_match !== 'exact'
      || !offerIsVariant(offer, id) || bare(spec.merchant_domain) !== candidate.host
      || bare(offer.merchant_id) !== candidate.host) return false;
  // No new selector or checkout capability for an implicit single item.
  if (candidate.sku && (offer.source.live_lookup_variant_id !== id || spec.cart_url
      || spec.variant_id || offer.cart_prefilled || offer.requires_live_verification)) return false;
  const ids = [spec.variant_id, offer.source.live_lookup_variant_id,
    offer.requires_live_verification?.lookup_variant_id].filter(v => v != null);
  if (!ids.length || ids.some(v => numericVariantId(v) !== id) || numericVariantId(offer.source.variant_id) !== id) return false;
  if (String(offer.source.variant_id).includes('variant=')) {
    const source = productPage(new URL(offer.source.variant_id, spec.pdp_url).href, id);
    if (source?.host !== candidate.host || source.handle !== candidate.handle) return false;
  }
  for (const raw of [spec.pdp_url, offer.source.canonical_url, offer.source.destination_url]) {
    const page = productPage(raw, id);
    if (page?.host !== candidate.host || page.handle !== candidate.handle) return false;
  }
  if (spec.cart_url) {
    const cart = new URL(spec.cart_url);
    if (cart.protocol !== 'https:' || cart.port || cart.username || cart.password
        || bare(cart.hostname) !== candidate.host || cart.searchParams.getAll('country').join() !== 'US'
        || cart.pathname !== '/cart/' + id + ':1' || cart.searchParams.has('selling_plan')) return false;
  }
  return true;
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
    offerIsVariant, checkSellerOffers, log }) {
    const call = doorCall?.();
    if (!call?.door || call.synthetic || call.memo.has(RUN) || !SIGNATURE.test(productId)
        || typeof checkSellerOffers !== 'function' || !env.GET_OFFERS_CATALOG_SELLER_AGENT_IDS
        || isSandbox(env) || stopDialOn(env)) return null;
    const agent = servedAgentIdOf(context());
    if (!agent || !env.GET_OFFERS_CATALOG_SELLER_AGENT_IDS.split(',').map(s => s.trim()).includes(agent)) return null;
    if (namedVariant && !/^(?:gid:\/\/shopify\/ProductVariant\/)?[0-9]{6,20}$/.test(namedVariant)) return null;
    const requested = namedVariant ? numericVariantId(namedVariant) : null;
    const deadline = call.startedAtMs + 5000;
    if (now() >= deadline) return null;
    call.memo.set(RUN, true);
    const controller = new AbortController();
    const { signal } = controller;
    const active = () => !signal.aborted && !stopDialOn(env) && now() < deadline;
    const counts = { queries: 0, listings: 0, matched: 0, reads: 0 };
    const detail = async id => {
      if (!active()) return null;
      const result = await invoke('get_product_detail', { product: { product_id: id }, market: 'US' }, {}, { signal });
      return result?.degraded_reads?.length ? null : result?.product;
    };
    async function attempt() {
      const anchor = selected(await detail(productId), productId, requested);
      if (!anchor || !active()) return null;
      const queries = queriesFor(anchor);
      counts.queries = queries.length;
      const pages = await Promise.allSettled(queries.map(query =>
        invoke('find_products_multi', { search: { query, page_size: 10, market: 'US' } }, {}, { signal })));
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
        const result = await fetchOffers({ product_id: candidate.signature, variant_id: candidate.variant,
          market: 'US', limit: 3, include_live_verification: true, signal });
        // The resolver cuts its result before the gateway checks the requested variant.
        const matches = result?.offers?.slice(0, 3).filter(o => boundOffer(o, candidate, offerIsVariant));
        return matches?.length === 1 ? { offer: matches[0], candidate } : null;
      }));
      const pairs = resolved.map(r => r.value).filter(Boolean);
      if (!pairs.length || !active()) return null;
      counts.reads = pairs.length;
      const live = await readOffersLive(pairs.map(p => p.offer), { market: 'US', currency: 'USD', freshMerchantRead: true });
      if (!active() || live?.offers?.length !== pairs.length) return null;
      const valid = live.offers.filter((o, i) => boundOffer(o, pairs[i].candidate, offerIsVariant)
        && verified(o, pairs[i].candidate, now()));
      if (!valid.length) return null;
      const denied = await checkSellerOffers(valid, 'US', { requireDecision: true });
      if (!active() || !(denied instanceof Map)) return null;
      const accepted = live.offers.find((o, i) => valid.includes(o) && !denied.has(o)
        && verified(o, pairs[i].candidate, now()));
      if (!accepted) return null;
      const store = bare(accepted.execution_spec.merchant_domain);
      return { offer: accepted, replaces: existing.filter(o => o?.live_read?.status === 'skipped'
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
