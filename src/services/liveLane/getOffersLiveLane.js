'use strict';

/*
 * THE GET_OFFERS LIVE LANE: SHADOW (`shadow`) OR OPT-IN SERVE (`on` / `LIVE_LANE_SERVE_AGENT_IDS`).
 *
 * SWITCHES (all read per call, 100% default-off):
 *   - LIVE_LANE_SERVE = off (default) | shadow | on, trimmed and case-insensitive. Any other value is off with ONE
 *     warning naming it.
 *   - LIVE_LANE_SERVE_AGENT_IDS = default empty, CSV of verified `agent_[0-9a-f]{8,64}` read ONLY from authenticated
 *     `servedAgentIdOf(invokeContext)`. Never read from headers/body. When an authenticated caller's agent_id is listed,
 *     serve mode activates for that caller even while global LIVE_LANE_SERVE is `off` or `shadow`.
 *   - LIVE_LANE_SERVE_BUDGET_MS = default 5000, clamped 500..5000 (total serve budget from door-call start).
 *   - LIVE_LANE_STOP = any non-empty value disables serve mode immediately.
 *   - Partner sandbox (`isSandbox(env)`) always disables serve mode.
 *   - Synthetic, auth_degraded, auth_replayed, ambiguous_credentials, or emergency_fallback callers never get serve mode.
 *
 * SHADOW (`shadow`): after a partner's get_offers answer has been handed back, ONE IN LIVE_LANE_SAMPLE eligible calls
 * runs search + judge (or five stages when LIVE_LANE_SHADOW_STAGES=full) and logs counts only. Byte-identical to off.
 *
 * SERVE (`on` or listed agent): unsampled (100% of eligible partner-door calls with a declared priceable market and
 * subject_resolution.status not 'unavailable'/'ambiguous'), runs synchronously before makeGetOffers returns, strictly
 * bounded by LIVE_LANE_SERVE_BUDGET_MS (default 5000 ms), sharing the same catalogLane bucket/in-flight/breaker.
 * Admits candidates where the pinned backend judge returns `verdict === 'confirmed'`, plus (Founder Policy Option (a))
 * deterministic rule-settled `verdict === 'likely'` matches (`rules:gtin` or variant-grain `rules:text`, capped to
 * `likely` solely because the request path has no inline image gate under ADR-032 Am1) tagged with non-enumerable
 * `RULE_SETTLED_REQUIRES_LIVE_VERIFY` so makeGetOffers serves them ONLY when `readOffersLive` verifies live price,
 * in-stock status, declared market currency, and storefront product handle (pure LLM-only `likely`, `not_shown`,
 * unjudged, and duplicate conflicting indices remain strictly blocked). Drops sellers already in the answer, maps
 * candidates honestly as `source: 'shopify_global_catalog'`, and fails open to the base answer on any error/timeout/
 * breaker/budget exhaustion.
 *
 * NOTHING IS KEPT: no DB, cache, file or memo across requests.
 */

const catalogLane = require('../shopifyGlobalCatalogLane');
const { scrubQuery } = require('../catalogSearchQuery');
const { isSandbox } = require('../../config/platform');
const { numericVariantId } = require('../ucpLiveOfferRead');
const { currencyForBuyerRegion } = require('../../auroraBff/buyerRegion');
const { anchorFromPartnerInput, hostOf, comparableVariantKey, capText, capUrl, capId } = require('./getOffersAnchor');

const { catalogVariantToOffer, normalOfferDomains, normalHost, CALL_BUDGET_MS, REASON } = catalogLane;

const MODE_FLAG = 'LIVE_LANE_SERVE';
const SERVE_AGENTS_FLAG = 'LIVE_LANE_SERVE_AGENT_IDS';
const SERVE_BUDGET_FLAG = 'LIVE_LANE_SERVE_BUDGET_MS';
const STOP_FLAG = 'LIVE_LANE_STOP';
const MAX_STORES_FLAG = 'LIVE_LANE_MAX_STORES';
const SAMPLE_FLAG = 'LIVE_LANE_SAMPLE';
const STAGES_FLAG = 'LIVE_LANE_SHADOW_STAGES';
const FULL_STAGES = 'full';
const MODES = Object.freeze({ OFF: 'off', SHADOW: 'shadow', ON: 'on' });
const AGENT_ID_RE = /^agent_[0-9a-f]{8,64}$/;
const SERVE_OFFER_NOTE = 'Shopify Global Catalog offer matched by judge. Price and availability are informational; '
  + 'call prepare_purchase with product_url and variant_id to lock the exact storefront price before purchase.';

const CALL_BUDGET_TOTAL_MS = 5000; // the whole get_offers call (ADR-031 Am1 item 2)
const SERVE_BUDGET_MIN_MS = 500;
const SERVE_BUDGET_MAX_MS = 5000;
const JUDGE_MARGIN_MS = 300;
const MIN_STAGE_MS = 200;
const DEFAULT_MAX_STORES = 3;
const MAX_MAX_STORES = 8;
const MAX_CANDIDATES = 8;
const JUDGE_PATH = '/internal/identity/v1/judge';
const VERDICTS = Object.freeze(['confirmed', 'likely', 'not_shown']);
const MAX_REASON_KINDS = 20;
const BACKEND_DEADLINE_SLACK_MS = 150; // the backend stops this much before the client's timer
const DEFAULT_SAMPLE_ONE_IN = 20;
const MAX_SAMPLE_ONE_IN = 1000;
const REFUSAL_SUMMARY_EVERY_MS = 60 * 1000;
const QUIET_SEARCH_REFUSALS = Object.freeze(new Set(['rate_cap', 'in_flight_cap']));
const MEMO_SAMPLED = 'get_offers_live_lane:sampled';
const MEMO_RAN = 'get_offers_live_lane:ran';
const MEMO_SERVE_RAN = 'get_offers_live_lane:serve_ran';
const EMPTY_SET = Object.freeze(new Set());
// Non-enumerable internal marker attached to live-lane offers admitted via Founder Policy Option (a)
// (`rules:gtin` / variant-grain `rules:text` settled by deterministic backend rules, capped to `likely` solely
// for `unknown:image` under ADR-032 Am1). Offers carrying this marker MUST NOT be served unless `readOffersLive`
// verifies live price, in-stock status, declared market currency, and storefront product handle.
const RULE_SETTLED_REQUIRES_LIVE_VERIFY = Symbol.for('pivota.liveLane.ruleSettledRequiresLiveVerify');
const RULE_SETTLED_ALLOWED_REASONS = Object.freeze(new Set(['rules:gtin', 'rules:text', 'unknown:image', 'unknown:price']));
const RULE_SETTLED_FIELD_KEYS = Object.freeze(['brand', 'line', 'size', 'shade', 'form', 'price']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (v == null ? '' : String(v).trim());

// --- the switches -------------------------------------------------------------------------------------------------

const warnedValues = new Set();
let parsedAgentIdsRaw = null;
let parsedAgentIds = EMPTY_SET;
const warnedAgentIdsRaw = new Set();

/** LIVE_LANE_SERVE, read per call: `off` (default) | `shadow` | `on`; any other value is off with ONE warning. */
function readMode(env = process.env, { warn } = {}) {
  const raw = str(env && env[MODE_FLAG]);
  const v = raw.toLowerCase();
  if (v === MODES.SHADOW) return MODES.SHADOW;
  if (v === MODES.ON) return MODES.ON;
  if (v && v !== MODES.OFF && !warnedValues.has(v)) {
    warnedValues.add(v);
    const printable = raw.slice(0, 32).replace(/[^A-Za-z0-9_.-]/g, '?');
    try {
      if (typeof warn === 'function') {
        warn({ event: 'get_offers_live_lane_mode_refused', flag: MODE_FLAG, value: printable },
          `${MODE_FLAG}=${printable} is not a mode and is read as off`);
      }
    } catch { /* a log failure changes nothing */ }
  }
  return MODES.OFF;
}

/** Tests only. */
function resetModeWarningsForTest() { warnedValues.clear(); }

/** LIVE_LANE_STOP: any non-empty trimmed value stops serve mode immediately. */
function stopDialOn(env = process.env) {
  return str(env && env[STOP_FLAG]) !== '';
}

/** LIVE_LANE_SERVE_BUDGET_MS: integer clamped 500..5000, read per call; anything else is CALL_BUDGET_TOTAL_MS (5000). */
function serveBudgetMs(env = process.env) {
  const raw = str(env && env[SERVE_BUDGET_FLAG]);
  if (!/^\d+$/.test(raw)) return CALL_BUDGET_TOTAL_MS;
  const n = Number(raw);
  return Math.min(SERVE_BUDGET_MAX_MS, Math.max(SERVE_BUDGET_MIN_MS, n));
}

/**
 * LIVE_LANE_SERVE_AGENT_IDS, read per call: CSV of verified `agent_[0-9a-f]{8,64}` entries.
 * Invalid entries are ignored with ONE warning per distinct raw string, reporting counts only.
 */
function serveAgentIds(env = process.env, { warn } = {}) {
  const raw = env && typeof env[SERVE_AGENTS_FLAG] === 'string' ? env[SERVE_AGENTS_FLAG] : '';
  if (!raw.trim()) return EMPTY_SET;
  if (raw === parsedAgentIdsRaw) return parsedAgentIds;
  const entries = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const ids = new Set(entries.filter((s) => AGENT_ID_RE.test(s)));
  const ignored = entries.filter((s) => !AGENT_ID_RE.test(s)).length;
  if (ignored > 0 && !warnedAgentIdsRaw.has(raw)) {
    if (warnedAgentIdsRaw.size > 64) warnedAgentIdsRaw.clear();
    warnedAgentIdsRaw.add(raw);
    try {
      if (typeof warn === 'function') {
        warn({ event: 'get_offers_live_lane_serve_agent_ids_ignored', flag: SERVE_AGENTS_FLAG, ignored, kept: ids.size },
          `${SERVE_AGENTS_FLAG}: ${ignored} entr${ignored === 1 ? 'y is' : 'ies are'} not an agent id and ignored`);
      }
    } catch { /* a log failure changes nothing */ }
  }
  parsedAgentIdsRaw = raw;
  parsedAgentIds = Object.freeze(ids);
  return parsedAgentIds;
}

/** Tests only. */
function resetServeAgentIdsForTest() {
  parsedAgentIdsRaw = null;
  parsedAgentIds = EMPTY_SET;
  warnedAgentIdsRaw.clear();
}

/** True only when an invoke auth context is safe for live-lane serve mode. */
function isAuthContextEligibleForServe(context) {
  if (!isObj(context)) return false;
  if (context.auth_degraded === true) return false;
  if (context.auth_replayed === true) return false;
  if (context.ambiguous_credentials === true) return false;
  if (context.synthetic === true) return false;
  if (str(context.introspect_auth_source).toLowerCase() === 'emergency_fallback') return false;
  return true;
}

/**
 * The authenticated agent id for serve allowlisting, read from the verified invoke context only — never from
 * unverified headers/body. Rejects synthetic, replayed, degraded, ambiguous-credential, and emergency-fallback callers.
 */
function servedAgentIdOf(context) {
  if (!isAuthContextEligibleForServe(context)) return null;
  if (context.auth_mode === 'mcp_oauth' && !context.agent_id
    && Object.prototype.hasOwnProperty.call(context, 'hostedAgentId')
    && typeof context.hostedAgentId === 'function') {
    let bound = null;
    try { bound = context.hostedAgentId(); } catch { bound = null; }
    return typeof bound === 'string' && AGENT_ID_RE.test(bound) ? bound : null;
  }
  if (context.auth_mode !== 'api_key') return null;
  const id = typeof context.agent_id === 'string' ? context.agent_id : '';
  return AGENT_ID_RE.test(id) ? id : null;
}

/** LIVE_LANE_MAX_STORES: an integer 1..8, read per call; anything else is the default (3). */
function maxStores(env = process.env) {
  const raw = str(env && env[MAX_STORES_FLAG]);
  if (!/^\d+$/.test(raw)) return DEFAULT_MAX_STORES;
  const n = Number(raw);
  return n >= 1 && n <= MAX_MAX_STORES ? n : DEFAULT_MAX_STORES;
}

/** LIVE_LANE_SAMPLE: one in N eligible calls runs, an integer 1..1000, read per call; anything else is 20. */
function sampleOneIn(env = process.env) {
  const raw = str(env && env[SAMPLE_FLAG]);
  if (!/^\d+$/.test(raw)) return DEFAULT_SAMPLE_ONE_IN;
  const n = Number(raw);
  return n >= 1 && n <= MAX_SAMPLE_ONE_IN ? n : DEFAULT_SAMPLE_ONE_IN;
}

/** LIVE_LANE_SHADOW_STAGES, read per call: exactly `full`, or '' (this module's own search + judge). */
function shadowStages(env = process.env) {
  return env && env[STAGES_FLAG] === FULL_STAGES ? FULL_STAGES : '';
}

// --- the query --------------------------------------------------------------------------------------------------

const words = (s) => str(s).replace(/[|]+/g, ' ').split(/\s+/u).filter(Boolean);

/**
 * The raw search text for an anchor: brand + title core + variant words. The title core drops bracketed asides,
 * anything after a ` - ` / ` | ` / ` – ` separator, and a leading brand (it is already first). At most 12 title
 * words and 6 variant words; a variant word already in the title, and Shopify's "Default Title", are dropped.
 * The text is NOT scrubbed here: the catalog lane scrubs it (one scrub, never a copy).
 * Returns null when the anchor has no title.
 */
function buildAnchorQuery(anchor) {
  if (!isObj(anchor)) return null;
  const title = str(anchor.title);
  if (!title) return null;
  const brand = str(anchor.brand);
  let core = title.replace(/[([{][^)\]}]*[)\]}]/gu, ' ').split(/\s+[-|–—]\s+/u)[0];
  if (brand && core.toLowerCase().startsWith(brand.toLowerCase())) core = core.slice(brand.length);
  const coreWords = words(core).slice(0, 12);
  const seen = new Set([...words(brand), ...coreWords].map((w) => w.toLowerCase()));
  const variant = str(anchor.variant_title);
  const variantWords = /^default\s+title$/i.test(variant)
    ? []
    : words(variant.replace(/[/,]+/g, ' ')).filter((w) => !seen.has(w.toLowerCase())).slice(0, 6);
  const text = [...words(brand), ...coreWords, ...variantWords].join(' ').trim();
  return text || null;
}

// --- candidates ---------------------------------------------------------------------------------------------------

function sellerOf(product, variant) {
  return isObj(variant.seller) ? variant.seller : (isObj(product.seller) ? product.seller : null);
}

function firstString(...values) {
  for (const v of values) if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
}

function imageOf(product, variant) {
  for (const holder of [variant, product]) {
    if (typeof holder.image_url === 'string') return holder.image_url;
    for (const key of ['image', 'featured_image']) {
      if (isObj(holder[key]) && typeof holder[key].url === 'string') return holder[key].url;
    }
    for (const key of ['images', 'media']) {
      const first = Array.isArray(holder[key]) ? holder[key].find(isObj) : null;
      if (first && typeof first.url === 'string') return first.url;
    }
  }
  return null;
}

/**
 * One candidate Listing (the judge contract's shape) from a mapped catalog offer. Every string is bounded as the
 * anchor's are (getOffersAnchor: text clipped, an oversized URL or id null), so the body stays far under the judge's
 * limits whatever the catalog answered.
 */
function candidateListing(offer, product, variant, host) {
  return {
    source: catalogLane.SOURCE,
    host: capText(host),
    url: capUrl(offer.url),
    title: capText(offer.title),
    variant_title: capText(offer.variant_title),
    brand: capText(firstString(product.brand, product.vendor)),
    price: offer.price,
    currency: offer.currency,
    image_url: capUrl(firstString(imageOf(product, variant))),
    gtin: capId(firstString(variant.barcode, variant.gtin)),
    product_id: capId(offer.product_id),
    variant_id: capId(offer.variant_id),
  };
}

function productHandleKeyOfUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const u = new URL(value.trim());
    const m = /^(?:\/[a-z]{2}(?:-(?:[a-z]{2}|[a-z]{4}))?)?(?:\/collections\/[^/]+)?\/products\/([^/?#]+?)(?:\.json|\.js)?\/?$/i.exec(u.pathname);
    return m ? decodeURIComponent(m[1]).trim().toLowerCase() : u.pathname.replace(/\/+$/, '').toLowerCase() || null;
  } catch {
    return null;
  }
}

function normalizeGtinDigits(raw) {
  const s = str(raw);
  return /^\d{8,14}$/.test(s) ? s.padStart(14, '0') : null;
}

function normalizeOptionTokens(raw) {
  const s = str(raw).toLowerCase();
  if (!s || /^default\s+title$/i.test(s)) return [];
  return s.replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
}

function variantMatchesOptionTokens(variantTitle, wantedTokens) {
  if (!wantedTokens.length) return false;
  const cand = new Set(normalizeOptionTokens(variantTitle));
  if (!cand.size) return false;
  return wantedTokens.every((t) => cand.has(t));
}

function sameServeVariantId(a, b) {
  const ka = comparableVariantKey(a) || numericVariantId(a);
  const kb = comparableVariantKey(b) || numericVariantId(b);
  return Boolean(ka && kb && ka === kb);
}

const VOLUME_RE = /\b(\d+(?:\.\d+)?)\s*(fl\.?\s*oz|ml|l|liter|litre)\b/gi;
const WEIGHT_RE = /\b(\d+(?:\.\d+)?)\s*(kg|g|grams?|oz)\b/gi;
const MULTI_PACK_RE = /\b(?:(\d+)\s*[- ]?pack|pack\s+of\s+(\d+)|(\d+)\s*\+\s*(\d+))\b/i;
const EXPIRY_FIELD_KEYS = Object.freeze(['expires_at', 'price_valid_until', 'priceValidUntil', 'expiry_date', 'expiration_date']);
const ISO_DATE_RE = /^(\d{4})[-./](\d{2})[-./](\d{2})$/;

function extractSingleMeasure(text) {
  const s = str(text);
  if (!s) return null;
  const volMatches = [];
  for (const m of s.matchAll(VOLUME_RE)) {
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) continue;
    const unit = m[2].toLowerCase().replace(/[^a-z]/g, '');
    const ml = unit === 'floz' ? n * 29.5735 : (unit === 'l' || unit === 'liter' || unit === 'litre') ? n * 1000 : n;
    volMatches.push(ml);
  }
  const uniqueVol = [...new Set(volMatches.map((v) => Math.round(v * 10) / 10))];
  if (uniqueVol.length === 1) return { kind: 'vol', amount: uniqueVol[0] };
  if (uniqueVol.length > 1) return null;
  const wtMatches = [];
  for (const m of s.matchAll(WEIGHT_RE)) {
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) continue;
    const unit = m[2].toLowerCase();
    const g = unit === 'kg' ? n * 1000 : unit === 'oz' ? n * 28.3495 : n;
    wtMatches.push(g);
  }
  const uniqueWt = [...new Set(wtMatches.map((v) => Math.round(v * 10) / 10))];
  if (uniqueWt.length === 1) return { kind: 'wt', amount: uniqueWt[0] };
  return null;
}

function extractPackAndForm(text) {
  const s = str(text).toLowerCase();
  if (!s) return { packCount: null, isRefill: false, isFullSize: false };
  let packCount = null;
  const m = MULTI_PACK_RE.exec(s);
  if (m) {
    if (m[1]) packCount = Number(m[1]);
    else if (m[2]) packCount = Number(m[2]);
    else if (m[3] && m[4]) packCount = Number(m[3]) + Number(m[4]);
  } else if (/\bduo\b/i.test(s)) {
    packCount = 2;
  } else if (/\btrio\b/i.test(s)) {
    packCount = 3;
  }
  const isRefill = /\brefills?\b/i.test(s);
  const isFullSize = /\bfull[\s-]?size\b/i.test(s);
  return { packCount: Number.isFinite(packCount) && packCount > 0 ? packCount : null, isRefill, isFullSize };
}

function hasSizeOrPackConflict(anchor, product, variant) {
  const anchorText = [anchor.title, anchor.variant_title].filter(Boolean).join(' ');
  const candText = [product && product.title, variant && variant.title].filter(Boolean).join(' ');
  const am = extractSingleMeasure(anchorText);
  const cm = extractSingleMeasure(candText);
  if (am && cm && am.kind === cm.kind) {
    const hi = Math.max(am.amount, cm.amount);
    const lo = Math.min(am.amount, cm.amount);
    if (lo > 0 && hi / lo > 1.15) return true;
  }
  const ap = extractPackAndForm(anchorText);
  const cp = extractPackAndForm(candText);
  if (ap.isRefill !== cp.isRefill) return true;
  if (ap.packCount !== null && cp.packCount !== null && ap.packCount !== cp.packCount) return true;
  if ((ap.packCount !== null && ap.packCount >= 2 && cp.packCount === null)
    || (cp.packCount !== null && cp.packCount >= 2 && ap.packCount === null)) {
    return true;
  }
  return false;
}

function isDateValueExpired(raw, nowMs) {
  const s = str(raw);
  if (!s) return false;
  const dateOnly = ISO_DATE_RE.exec(s);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const mo = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    const parsed = Date.UTC(y, mo - 1, d);
    const check = new Date(parsed);
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return true;
    const nowDate = new Date(nowMs);
    const todayUtc = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
    return parsed < todayUtc;
  }
  const ts = Date.parse(s);
  if (!Number.isFinite(ts)) return true;
  return ts <= nowMs;
}

function isOfferOrVariantExpired(obj, nowMs = Date.now()) {
  if (!isObj(obj)) return false;
  for (const key of EXPIRY_FIELD_KEYS) {
    if (obj[key] != null && str(obj[key]) !== '' && isDateValueExpired(obj[key], nowMs)) return true;
  }
  return false;
}

/**
 * In serve mode, filter a product's variants so a cheap sibling, wrong shade, wrong size, wrong pack/refill,
 * or conflicting GTIN is never substituted when the anchor names a specific variant_id, gtin, variant_title,
 * size/pack, or same-currency price tier.
 */
function filterServeProductVariants(product, variants, anchor, stats = null) {
  if (!isObj(anchor) || !variants.length) return variants;
  const anchorHost = normalHost(anchor.host);
  const anchorHandle = anchor.url ? productHandleKeyOfUrl(anchor.url) : null;
  const anchorVid = anchor.variant_id;
  const anchorGtin = normalizeGtinDigits(anchor.gtin);
  const anchorOptTokens = normalizeOptionTokens(anchor.variant_title);
  const anchorPrice = typeof anchor.price === 'number' && Number.isFinite(anchor.price) && anchor.price > 0 ? anchor.price : null;
  const anchorCurrency = typeof anchor.currency === 'string' && /^[A-Z]{3}$/.test(anchor.currency.trim().toUpperCase())
    ? anchor.currency.trim().toUpperCase()
    : null;
  const noteMismatch = (n) => {
    if (stats && n > 0) stats.variants_dropped_variant_mismatch = (stats.variants_dropped_variant_mismatch || 0) + n;
  };

  // 1. Same-store guard: if candidate belongs to anchorHost, enforce exact handle (when known) and exact variant_id (when pinned).
  let kept = variants.filter((variant) => {
    const seller = sellerOf(product, variant);
    const hosts = [
      normalHost(seller && seller.domain),
      normalHost(variant.url),
      normalHost(variant.checkout_url),
      normalHost(product.url),
    ].filter(Boolean);
    if (!anchorHost || !hosts.includes(anchorHost)) return true;
    if (anchorHandle) {
      const candHandle = productHandleKeyOfUrl(variant.url || product.url);
      if (candHandle && candHandle !== anchorHandle) return false;
    }
    if (anchorVid) {
      return sameServeVariantId(variant.id, anchorVid);
    }
    return true;
  });
  if (!kept.length) return kept;

  // 2. GTIN guard (applies to single- and multi-variant products): drop variants with a conflicting valid GTIN;
  // if any variant matches the anchor GTIN, keep only GTIN-matching variants.
  if (anchorGtin) {
    const nonConflicting = kept.filter((v) => {
      const vg = normalizeGtinDigits(firstString(v.barcode, v.gtin));
      return !vg || vg === anchorGtin;
    });
    noteMismatch(kept.length - nonConflicting.length);
    kept = nonConflicting;
    if (!kept.length) return kept;
    const gtinMatched = kept.filter((v) => {
      const vg = normalizeGtinDigits(firstString(v.barcode, v.gtin));
      return vg && vg === anchorGtin;
    });
    if (gtinMatched.length > 0) kept = gtinMatched;
  }

  // 3. Explicit size / pack / refill conflict guard (applies to single- and multi-variant products).
  const sizePackOk = kept.filter((v) => !hasSizeOrPackConflict(anchor, product, v));
  noteMismatch(kept.length - sizePackOk.length);
  kept = sizePackOk;
  if (!kept.length) return kept;

  // 4. Explicit variant_title / shade guard (applies to single- and multi-variant products):
  // if anchor names explicit option words, prefer variants matching them; if every candidate variant carries
  // explicit non-default option words and none match (nor does product.title), fail closed instead of admitting a wrong shade.
  if (anchorOptTokens.length > 0) {
    const productTitleMatches = variantMatchesOptionTokens(product && product.title, anchorOptTokens);
    const optMatched = kept.filter((v) => {
      const vTokens = normalizeOptionTokens(v.title);
      if (vTokens.length > 0) return variantMatchesOptionTokens(v.title, anchorOptTokens);
      return productTitleMatches;
    });
    if (optMatched.length > 0) {
      noteMismatch(kept.length - optMatched.length);
      kept = optMatched;
    } else if (!productTitleMatches && kept.every((v) => normalizeOptionTokens(v.title).length > 0)) {
      noteMismatch(kept.length);
      return [];
    }
  }

  if (kept.length <= 1) return kept;

  // 5. Multi-variant price-cliff sibling guard (same-currency only): if the product has a variant in the anchor's
  // price tier (0.5x..2.0x) alongside a tiny-fraction sibling (<= 0.35x, e.g. $5 sibling on a sold-out $199 product),
  // drop the fractional sibling.
  if (anchorPrice !== null && anchorPrice >= 20) {
    const mappedPrices = kept.map((v) => {
      const mapped = catalogVariantToOffer(product, v);
      if (!mapped || typeof mapped.price !== 'number' || !Number.isFinite(mapped.price) || mapped.price <= 0) return null;
      const mappedCurrency = typeof mapped.currency === 'string' ? mapped.currency.trim().toUpperCase() : null;
      if (anchorCurrency && mappedCurrency && mappedCurrency !== anchorCurrency) return null;
      return mapped.price;
    });
    const hasPeerInAnchorTier = mappedPrices.some((p) => p !== null && p >= anchorPrice * 0.5 && p <= anchorPrice * 2.0);
    if (hasPeerInAnchorTier) {
      return kept.filter((_, idx) => {
        const p = mappedPrices[idx];
        return p !== null && p > anchorPrice * 0.35;
      });
    }
  }

  return kept;
}

/**
 * The catalog's products -> at most MAX_CANDIDATES candidate Listings from at most `storeCap` distinct sellers the
 * answer did not serve, and counts. Read only; nothing here leaves but the Listings (for the judge) and numbers.
 * `resultOf` (the five-stage shadow only): each variant's MARKED catalog result; they are answered beside the Listings.
 * `includeOffers` (serve mode only): aligned candidate offer metadata `{ offer, host, brand, image_url }` per listing.
 */
function selectCandidates(products, servedHosts, { storeCap = DEFAULT_MAX_STORES, resultOf = null, includeOffers = false, anchor = null, nowMs = Date.now() } = {}) {
  const counts = {
    result_count: 0,
    variant_count: 0,
    seller_count: 0,
    new_seller_count: 0,
    variants_dropped_served: 0,
    variants_dropped_unmapped: 0,
    ...(includeOffers ? { variants_dropped_variant_mismatch: 0, variants_dropped_expired: 0 } : {}),
    variants_dropped_no_seller: 0,
    variants_dropped_store_cap: 0,
    variants_dropped_candidate_cap: 0,
    stores_kept: 0,
  };
  const sellers = new Map(); // seller key -> served?
  const kept = new Set();
  const listings = [];
  const results = [];
  const offers = [];
  for (const product of Array.isArray(products) ? products : []) {
    if (!isObj(product)) continue;
    counts.result_count += 1;
    const rawVariants = (Array.isArray(product.variants) ? product.variants : []).filter(isObj);
    if (includeOffers && isOfferOrVariantExpired(product, nowMs)) {
      counts.variant_count += rawVariants.length;
      counts.variants_dropped_expired += rawVariants.length;
      continue;
    }
    const variants = includeOffers ? filterServeProductVariants(product, rawVariants, anchor, counts) : rawVariants;
    counts.variant_count += rawVariants.length - variants.length;
    counts.variants_dropped_unmapped += rawVariants.length - variants.length;
    for (const variant of variants) {
      counts.variant_count += 1;
      if (includeOffers && isOfferOrVariantExpired(variant, nowMs)) {
        counts.variants_dropped_expired += 1;
        continue;
      }
      const seller = sellerOf(product, variant);
      const sellerHost = normalHost(seller && seller.domain);
      const hosts = [sellerHost, normalHost(variant.url), normalHost(variant.checkout_url), normalHost(product.url)].filter(Boolean);
      const served = hosts.some((h) => servedHosts.has(h));
      const key = sellerHost || hosts[0] || null;
      if (key) sellers.set(key, sellers.get(key) === true || served);
      if (served) { counts.variants_dropped_served += 1; continue; }
      if (!key) { counts.variants_dropped_no_seller += 1; continue; }
      const offer = resultOf ? resultOf.get(variant) : catalogVariantToOffer(product, variant);
      if (!offer) { counts.variants_dropped_unmapped += 1; continue; }
      if (!kept.has(key) && kept.size >= storeCap) { counts.variants_dropped_store_cap += 1; continue; }
      if (listings.length >= MAX_CANDIDATES) { counts.variants_dropped_candidate_cap += 1; continue; }
      kept.add(key);
      listings.push(candidateListing(offer, product, variant, key));
      results.push(offer);
      if (includeOffers) {
        offers.push({
          offer,
          host: key,
          brand: capText(firstString(product.brand, product.vendor)),
          image_url: capUrl(firstString(imageOf(product, variant))),
          expires_at: firstString(variant.expires_at, variant.price_valid_until, variant.priceValidUntil, variant.expiry_date, variant.expiration_date, product.expires_at, product.expiry_date, product.expiration_date),
        });
      }
    }
  }
  counts.seller_count = sellers.size;
  for (const served of sellers.values()) if (!served) counts.new_seller_count += 1;
  counts.stores_kept = kept.size;
  if (resultOf) return { listings, counts, results };
  return includeOffers ? { listings, counts, offers } : { listings, counts };
}

/** The anchor as it is SENT: every field bounded as a candidate's are, whatever the caller handed in. */
function boundedAnchor(anchor) {
  const price = typeof anchor.price === 'number' && Number.isFinite(anchor.price) && anchor.price > 0 ? anchor.price : null;
  const currency = typeof anchor.currency === 'string' && /^[A-Z]{3}$/.test(anchor.currency) ? anchor.currency : null;
  return {
    source: anchor.source === 'partner_input' ? 'partner_input' : 'pivota_catalog',
    host: capText(anchor.host),
    url: capUrl(anchor.url),
    title: capText(anchor.title),
    variant_title: capText(anchor.variant_title),
    brand: capText(anchor.brand),
    price,
    currency,
    image_url: capUrl(anchor.image_url),
    gtin: capId(anchor.gtin),
    product_id: capId(anchor.product_id),
    variant_id: capId(anchor.variant_id),
  };
}

/**
 * Map a single judge-confirmed Shopify Global Catalog candidate into an honest unverified informational offer.
 * Never sets a sentinel `external_seed` merchant_id (ADR-009): `merchant_id` stays null and `merchant_domain` names the store.
 */
function mapConfirmedOffer(candidate, { marketCurrency, nowMs = Date.now() }) {
  if (!isObj(candidate) || !isObj(candidate.offer)) return null;
  const { offer, host, brand } = candidate;
  if (isOfferOrVariantExpired(candidate, nowMs) || isOfferOrVariantExpired(offer, nowMs)) return null;
  const currency = typeof offer.currency === 'string' ? offer.currency.trim().toUpperCase() : '';
  if (!marketCurrency || currency !== marketCurrency) return null;
  if (typeof offer.price !== 'number' || !Number.isFinite(offer.price) || offer.price <= 0) return null;
  if (!offer.url || !host || !offer.variant_id) return null;
  const inStock = offer.in_stock === true ? true : offer.in_stock === false ? false : null;
  return {
    source: catalogLane.SOURCE,
    merchant_id: null,
    merchant_domain: host,
    merchant_name: host,
    title: capText(offer.title),
    variant_title: capText(offer.variant_title),
    brand: capText(brand),
    product_url: offer.url,
    url: offer.url,
    variant_id: offer.variant_id,
    shopify_variant_id: offer.variant_id,
    price: offer.price,
    catalog_list_price: offer.price,
    currency: marketCurrency,
    in_stock: inStock,
    availability: inStock === true ? 'in_stock' : inStock === false ? 'out_of_stock' : 'unknown',
    merchant_price_verified: false,
    stock_verified: false,
    price_is_informational: true,
    live_quote_required: false,
    informational_note: SERVE_OFFER_NOTE,
    purchase_route: null,
    cart_prefilled: null,
    affiliate_url: null,
    offer_id: null,
    execution_spec: {
      merchant_domain: host,
      pdp_url: offer.url,
      variant_id: numericVariantId(offer.variant_id) || offer.variant_id,
      cart_url: null,
    },
  };
}

/** Valid confirmed-only indices from a judge response. Duplicate indices invalidate that candidate (fail closed). */
function confirmedIndicesOf(payload, n) {
  const seen = new Set();
  const confirmed = new Set();
  for (const r of Array.isArray(payload && payload.results) ? payload.results : []) {
    if (!isObj(r) || !Number.isInteger(r.index) || r.index < 0 || r.index >= n) continue;
    if (seen.has(r.index)) {
      confirmed.delete(r.index);
      continue;
    }
    seen.add(r.index);
    if (r.verdict === 'confirmed') confirmed.add(r.index);
  }
  return confirmed;
}

/**
 * Founder Policy Option (a): valid rule-settled indices capped to `verdict === 'likely'` solely because the
 * request-path judge has no inline image gate (`cap_without_image_gate`, ADR-032 Am1).
 * Fail-closed: rejects duplicate indices, pure LLM-only `likely` verdicts (lacking `rules:gtin`/`rules:text`),
 * any reason outside `{ 'rules:gtin', 'rules:text', 'unknown:image', 'unknown:price' }` (vetoes, conflicts,
 * `floor:*`, `unknown:shade`/`unknown:size`/`unknown:line`, `partner_text_truncated`, etc.), any `'differ'`
 * reading in `fields`, and any `'rules:text'` (without `'rules:gtin'`) whose `grain !== 'variant'`.
 */
function ruleSettledIndicesOf(payload, n) {
  const seen = new Set();
  const admitted = new Set();
  for (const r of Array.isArray(payload && payload.results) ? payload.results : []) {
    if (!isObj(r) || !Number.isInteger(r.index) || r.index < 0 || r.index >= n) continue;
    if (seen.has(r.index)) {
      admitted.delete(r.index);
      continue;
    }
    seen.add(r.index);
    if (r.verdict !== 'likely') continue;
    if (!Array.isArray(r.reasons) || r.reasons.length === 0) continue;
    let hasGtin = false;
    let hasText = false;
    let allAllowed = true;
    for (const raw of r.reasons) {
      if (typeof raw !== 'string') { allAllowed = false; break; }
      const tok = raw.trim();
      if (!RULE_SETTLED_ALLOWED_REASONS.has(tok)) { allAllowed = false; break; }
      if (tok === 'rules:gtin') hasGtin = true;
      else if (tok === 'rules:text') hasText = true;
    }
    if (!allAllowed || (!hasGtin && !hasText)) continue;
    if (r.fields !== undefined && r.fields !== null) {
      if (!isObj(r.fields)) continue;
      if (RULE_SETTLED_FIELD_KEYS.some((k) => r.fields[k] === 'differ')) continue;
    }
    if (!hasGtin && r.grain !== 'variant') continue;
    admitted.add(r.index);
  }
  return admitted;
}

// --- the judge client ---------------------------------------------------------------------------------------------

/** A code from the backend, as it may appear in a log line: lower-case word characters only, else 'other'. */
function safeCode(v) {
  if (typeof v !== 'string') return 'other';
  const c = v.trim().toLowerCase();
  return /^[a-z][a-z0-9_]{0,63}$/.test(c) ? c : 'other';
}

// THE JUDGE'S REASON TOKENS (contract): `veto:<rule>`, `veto:conflict:<word>`, `source_terms`, `deadline`,
// `partner_text_truncated`, `<role>:dropped`, `<role>:error:<Class>`, `<role>:different`. A reason in exactly one of
// these shapes is logged as it is; anything else is `other` (a free-text reason could echo a title or a URL back).
const REASON_TOKEN_RES = Object.freeze([
  /^(?:source_terms|deadline|partner_text_truncated)$/,
  /^rules:(?:gtin|text|unclear)$/, // the backend's RULES FIRST (identity_rules_first)
  /^floor:(?:ungrounded|would_drop)$/, // the backend's GROUNDING FLOOR (IDENTITY_REQUEST_JUDGE_GROUNDING_FLOOR)
  /^veto:[a-z0-9_]{1,48}$/,
  /^veto:conflict:[a-z0-9_]{1,48}$/,
  /^[a-z0-9_]{1,32}:(?:dropped|different)$/,
  /^[a-z0-9_]{1,32}:error:[A-Za-z][A-Za-z0-9_]{0,63}$/,
]);

/** A judge reason as it may appear in a log line: a contract token, else 'other'. */
function safeReasonToken(v) {
  if (typeof v !== 'string') return 'other';
  const t = v.trim();
  return REASON_TOKEN_RES.some((re) => re.test(t)) ? t : 'other';
}

/**
 * A version or mode label from the backend, as it may appear in a log line: lower-case word parts joined by `-`,
 * then at most three NUMERIC dot parts (`v1`, `judge-v2`, `p2.1.3`); else null. A dot before letters is refused, so a
 * host (`shop.example.com`), a URL or a title never passes.
 */
function safeLabel(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length <= 64 && /^[a-z0-9_]+(?:-[a-z0-9_]+){0,3}(?:\.[0-9]+){0,3}$/.test(t) ? t : null;
}

/** The judge URL under a backend base: http(s), no credentials, query or fragment; trailing slashes dropped. */
function judgeEndpoint(raw) {
  const s = str(raw);
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash) return null;
  return { url: `${u.origin}${u.pathname.replace(/\/+$/, '')}${JUDGE_PATH}`, origin: u.origin };
}

/**
 * The backend judge, over the gateway's own service-caller authentication (`authHeaders`: the gateway's own key;
 * `fetchImpl`: the private backend hop's fetch). Never throws: every outcome is `{ reason, ... }`.
 *
 * THE KEY GOES ONLY TO OUR BACKEND. `baseUrl` is PIVOTA_API_BASE (the wiring pins it, as the storefront hand-off
 * client is pinned); `allowedOrigins` names the origins the key may go to (PIVOTA_API_BASE's, and the private hop's
 * target while the hop is on). A URL on any other origin is refused BEFORE the key is read: nothing is sent.
 *
 * @param {{ baseUrl?: string|(() => string), allowedOrigins?: () => string[], fetchImpl?: Function,
 *           authHeaders?: () => object|null }} options
 */
function createLiveLaneJudgeClient({ baseUrl, allowedOrigins, fetchImpl, authHeaders } = {}) {
  const endpoint = () => {
    let raw;
    try { raw = typeof baseUrl === 'function' ? baseUrl() : baseUrl; } catch { raw = null; }
    return judgeEndpoint(raw);
  };
  const originAllowed = (origin) => {
    let list;
    try { list = typeof allowedOrigins === 'function' ? allowedOrigins() : []; } catch { list = []; }
    return Array.isArray(list) && list.some((o) => typeof o === 'string' && o === origin);
  };
  function configured() {
    const e = endpoint();
    return Boolean(e) && originAllowed(e.origin) && typeof fetchImpl === 'function' && typeof authHeaders === 'function';
  }
  async function judge(body, { deadlineMs } = {}) {
    const e = endpoint();
    if (!e || typeof fetchImpl !== 'function' || typeof authHeaders !== 'function') return { reason: 'judge_not_configured' };
    if (!originAllowed(e.origin)) return { reason: 'judge_origin_refused' };
    const url = e.url;
    let headers;
    try { headers = authHeaders(); } catch { headers = null; }
    if (!isObj(headers)) return { reason: 'judge_auth_unavailable' };
    const controller = new AbortController();
    let timedOut = false;
    const ms = Math.max(1, Math.floor(Number(deadlineMs) || 0));
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => { timedOut = true; controller.abort(); resolve({ reason: 'judge_timeout' }); }, ms);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    const call = (async () => {
      let response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          redirect: 'error',
          headers: { ...headers, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (e) {
        if (timedOut) return { reason: 'judge_timeout' };
        const code = e && typeof e.code === 'string' && /^backend_iam_[a-z_]+$/.test(e.code) ? e.code : null;
        return { reason: code ? 'judge_auth_refused' : 'judge_network', error_code: code };
      }
      const status = Number(response && response.status) || 0;
      let payload = null;
      try { payload = await response.json(); } catch { payload = null; }
      if (timedOut) return { reason: 'judge_timeout' };
      if (status !== 200) {
        // EVERY non-200 is no verdicts. The HTTP status decides (the backend's error middleware wraps every 4xx/5xx
        // body as {status, error: {...}, detail: {error}}). The backend's own code, `detail.error`, is read only on
        // a 4xx, as a fallback label; a 5xx is always judge_http_5xx (503: judge_misconfigured); a 1xx/2xx/3xx or no
        // status is judge_http_other.
        const is4xx = status >= 400 && status < 500;
        const detail = is4xx && isObj(payload) && isObj(payload.detail) ? payload.detail : null;
        const fallback = detail && typeof detail.error === 'string' ? safeCode(detail.error) : null;
        const out = (reason) => ({ reason, http_status: status || null, error_code: fallback });
        if (status === 503) return out('judge_misconfigured');
        if (status >= 500 && status < 600) return out('judge_http_5xx');
        if (!is4xx) return out('judge_http_other');
        if (status === 404) return out('judge_off');
        if (status === 400 || status === 413) return out('judge_bad_request'); // our request was refused: our bug
        if (status === 401 || status === 403) return out('judge_auth_refused');
        if (fallback === 'judge_off') return out('judge_off');
        return out('judge_http_4xx');
      }
      if (!isObj(payload) || !Array.isArray(payload.results)) return { reason: 'judge_unparseable', http_status: 200 };
      return { reason: 'ok', http_status: 200, payload };
    })();
    try {
      return await Promise.race([call, deadline]);
    } catch {
      return { reason: 'judge_network' };
    } finally {
      clearTimeout(timer);
    }
  }
  return { configured, judge };
}

/** Verdict counts and reason counts from a judge answer, for `n` candidates sent. Numbers and codes only. */
function summarizeVerdicts(payload, n) {
  const out = { verdict_confirmed: 0, verdict_likely: 0, verdict_not_shown: 0, verdict_invalid: 0, verdict_missing: 0 };
  const reasons = {};
  const seen = new Set();
  for (const r of Array.isArray(payload && payload.results) ? payload.results : []) {
    if (!isObj(r) || !Number.isInteger(r.index) || r.index < 0 || r.index >= n || seen.has(r.index)) {
      out.verdict_invalid += 1;
      continue;
    }
    seen.add(r.index);
    if (VERDICTS.includes(r.verdict)) out[`verdict_${r.verdict}`] += 1;
    else out.verdict_invalid += 1;
    for (const reason of Array.isArray(r.reasons) ? r.reasons : []) {
      const code = safeReasonToken(reason);
      if (!(code in reasons) && Object.keys(reasons).length >= MAX_REASON_KINDS) continue;
      reasons[code] = (reasons[code] || 0) + 1;
    }
  }
  out.verdict_missing = Math.max(0, n - seen.size);
  return {
    ...out,
    verdict_reasons: reasons,
    judge_version: safeLabel(payload && payload.judge_version),
    judge_mode: safeLabel(payload && payload.mode),
    judge_deadline_hit: payload && payload.deadline_hit === true,
  };
}

// --- the lane -------------------------------------------------------------------------------------------------------

/**
 * @param {{
 *   catalogLane: object | (() => object),   // the catalog lane INSTANCE the door view uses (its searchForLiveLane)
 *   judge?: { configured: () => boolean, judge: Function } | null,
 *   doorCall?: () => ({ door: string, synthetic: boolean } | null),
 *   hasInvokeContext?: () => boolean,       // false or absent: the call is treated as synthetic (no lane)
 *   requestId?: () => string|null,
 *   env?: object, now?: () => number, logger?: object, schedule?: (fn: Function) => void, randomId?: () => string,
 *   random?: () => number,                  // the LIVE_LANE_SAMPLE draw
 *   stageClients?: () => object,            // LIVE_LANE_SHADOW_STAGES=full only: { pointers, admission }
 * }} options
 */
function createGetOffersLiveLane(options = {}) {
  const envOf = () => options.env || process.env;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const logger = options.logger || null;
  const laneOf = typeof options.catalogLane === 'function' ? options.catalogLane : () => options.catalogLane;
  const judge = options.judge || null;
  const doorCallOf = typeof options.doorCall === 'function' ? options.doorCall : () => null;
  const requestIdOf = typeof options.requestId === 'function' ? options.requestId : () => null;
  const hasInvokeContextOf = typeof options.hasInvokeContext === 'function' ? options.hasInvokeContext : () => false;
  const hasInvokeContextFn = typeof options.invokeContext === 'function';
  const invokeContextOf = hasInvokeContextFn ? options.invokeContext : () => null;
  // The recall test's expected sellers for THIS call (./evalExpectScope.js), a Set or null; read once, in observe.
  const evalExpectOf = typeof options.evalExpect === 'function' ? options.evalExpect : () => null;
  // ... and the shade it asks for (./evalExpect.js, THE SHADE), a string or null; read with the set, never without it.
  const evalShadeOf = typeof options.evalShade === 'function' ? options.evalShade : () => null;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  // Quiet refusals (the shared bucket's rate cap, the in-flight cap): counted, summarised at most once a minute.
  const quiet = { counts: {}, lastSummaryAtMs: null };
  const outcomes = new Map();
  const count = (k) => outcomes.set(k, (outcomes.get(k) || 0) + 1);
  const randomId = typeof options.randomId === 'function' ? options.randomId : () => require('node:crypto').randomUUID();
  const schedule = typeof options.schedule === 'function'
    ? options.schedule
    : (fn) => { const t = setImmediate(fn); if (t && typeof t.unref === 'function') t.unref(); };

  const warn = (fields, msg) => {
    try { if (logger && typeof logger.warn === 'function') logger.warn(fields, msg); } catch { /* never reaches a caller */ }
  };
  const info = (fields, msg) => {
    try { if (logger && typeof logger.info === 'function') logger.info(fields, msg); } catch { /* never reaches a caller */ }
  };

  function mode() {
    const env = envOf();
    const rawMode = readMode(env, { warn });
    const listed = serveAgentIds(env, { warn });
    if (rawMode === MODES.ON || listed.size > 0) {
      let sandboxed = true;
      try { sandboxed = isSandbox(env); } catch { sandboxed = true; }
      const blocked = stopDialOn(env) || sandboxed;
      if (!blocked) {
        if (hasInvokeContextFn) {
          let ctx = null;
          try { ctx = invokeContextOf(); } catch { ctx = null; }
          if (isAuthContextEligibleForServe(ctx)) {
            if (listed.size > 0) {
              const agentId = servedAgentIdOf(ctx);
              if (agentId && listed.has(agentId)) return MODES.ON;
            }
            if (rawMode === MODES.ON) return MODES.ON;
          }
        } else if (rawMode === MODES.ON) {
          let inContext = false;
          try { inContext = hasInvokeContextOf() === true; } catch { inContext = false; }
          if (inContext) return MODES.ON;
        }
      }
    }
    return rawMode === MODES.SHADOW ? MODES.SHADOW : MODES.OFF;
  }

  function remainingBudgetMs(startedAtMs) {
    const totalBudget = serveBudgetMs(envOf());
    const start = Number.isFinite(startedAtMs) ? startedAtMs : now();
    return totalBudget - (now() - start);
  }
  /**
   * The partner door this call came through, or null. A call outside every invoke auth context is never one we can
   * vouch for (the synthetic verdict lives in that context), so it is SYNTHETIC here: no lane.
   */
  function doorCall() {
    try {
      const call = doorCallOf();
      if (!call) return null;
      let inContext = false;
      try { inContext = hasInvokeContextOf() === true; } catch { inContext = false; }
      return inContext ? call : { ...call, synthetic: true };
    } catch {
      return null;
    }
  }

  /** A refused search the line is not written for: counted, and summarised at most once a minute. */
  function noteQuietRefusal(reason) {
    count(`search_refused:${reason}`);
    quiet.counts[reason] = (quiet.counts[reason] || 0) + 1;
    const t = now();
    if (quiet.lastSummaryAtMs !== null && t - quiet.lastSummaryAtMs < REFUSAL_SUMMARY_EVERY_MS) return;
    info({ event: 'get_offers_live_lane_shadow_refusals', since_ms: quiet.lastSummaryAtMs === null ? null : t - quiet.lastSummaryAtMs,
      ...Object.fromEntries(Object.entries(quiet.counts).map(([k, n]) => [`refused_${k}`, n])) },
    'get_offers live lane shadow: searches refused by the shared catalog bounds');
    quiet.counts = {};
    quiet.lastSummaryAtMs = t;
  }
  function requestId() {
    let rid = null;
    try { rid = requestIdOf(); } catch { rid = null; }
    return typeof rid === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(rid) ? rid : randomId();
  }

  // The five-stage shadow's own backend clients, built on its first run only (`stageClients`).
  let stageClients = null;
  function stageClientsOf() {
    if (!stageClients) stageClients = typeof options.stageClients === 'function' ? options.stageClients() : {};
    return isObj(stageClients) ? stageClients : {};
  }

  /** The seller hosts of the answer, the anchor's included (except unresolved partner_input anchors with no stored offer). */
  function servedHosts({ servedOffers, anchor, includeAnchorHost = true }) {
    const served = normalOfferDomains(servedOffers);
    const anchorHost = includeAnchorHost && isObj(anchor) ? hostOf(anchor.host) : null;
    if (anchorHost) served.add(anchorHost);
    return served;
  }

  /** LIVE_LANE_SHADOW_STAGES=full: the five stages (./getOffersLiveShadow.js), one line. Never rejects. */
  async function runAllStages(input) {
    try {
      const shadow = require('./getOffersLiveShadow');
      const fields = await shadow.runShadowStages({
        now, env: envOf, catalogLane: laneOf, judge, searchBudgetMs: CALL_BUDGET_MS, buildAnchorQuery, boundedAnchor,
        selectCandidates, maxStores, servedHosts, randomId, ...stageClientsOf(),
      }, input);
      count(`full:${fields.outcome}`);
      info(fields, shadow.LINE_MESSAGE);
      return fields;
    } catch {
      const fields = { brand_search_time: 'not_measured', event: 'get_offers_live_lane_shadow_full', outcome: 'error', reason: 'not_started' };
      count('full:error');
      info(fields, 'brand_search_time: not_measured; get_offers live lane shadow, all stages');
      return fields;
    }
  }

  /** The lane, for one answered call. Resolves to the log line's fields. Never rejects. */
  async function run(input = {}) {
    return shadowStages(envOf()) === FULL_STAGES ? runAllStages(input) : runSearchAndJudge(input);
  }

  async function runSearchAndJudge({ anchor, market, servedOffers, startedAtMs, requestId: rid } = {}) {
    const t0 = now();
    const start = Number.isFinite(startedAtMs) ? startedAtMs : t0;
    const remaining = () => CALL_BUDGET_TOTAL_MS - (now() - start);
    const fields = {
      event: 'get_offers_live_lane_shadow',
      request_id: typeof rid === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(rid) ? rid : null,
      market: /^[A-Z]{2}$/.test(str(market)) ? str(market) : null,
      mode: MODES.SHADOW,
      outcome: null,
      skip_reason: null,
      search_reason: null,
      search_http_status: null,
      search_error_code: null,
      query_redactions: 0,
      judge_reason: null,
      judge_http_status: null,
      judge_error_code: null,
      judge_deadline_ms: null,
      backend_deadline_ms: null,
      anchor_has_brand: false,
      anchor_has_variant: false,
      served_host_count: 0,
      candidates_sent: 0,
      started_after_call_ms: Math.max(0, t0 - start),
      search_ms: null,
      judge_ms: null,
      total_ms: null,
    };
    const finish = (outcome) => {
      fields.outcome = outcome;
      fields.total_ms = Math.max(0, now() - t0);
      count(`outcome:${outcome}`);
      if (outcome === 'search_not_sent' && QUIET_SEARCH_REFUSALS.has(fields.search_reason)) {
        noteQuietRefusal(fields.search_reason);
      } else {
        info(fields, 'get_offers live lane shadow');
      }
      return fields;
    };
    try {
      if (!fields.market) { fields.skip_reason = 'no_market'; return finish('skipped'); }
      if (!isObj(anchor)) { fields.skip_reason = 'no_anchor'; return finish('skipped'); }
      fields.anchor_has_brand = Boolean(str(anchor.brand));
      fields.anchor_has_variant = Boolean(str(anchor.variant_title));
      const query = buildAnchorQuery(anchor);
      if (!query) { fields.skip_reason = 'anchor_no_title'; return finish('skipped'); }
      const lane = laneOf();
      if (!lane || typeof lane.searchForLiveLane !== 'function') { fields.skip_reason = 'no_catalog_lane'; return finish('skipped'); }
      if (remaining() - JUDGE_MARGIN_MS < MIN_STAGE_MS) { fields.skip_reason = 'budget_spent'; return finish('skipped'); }

      const served = servedHosts({ servedOffers, anchor });
      fields.served_host_count = served.size;

      const s0 = now();
      // The catalog lane's own call budget, whole, however late this call is: nobody waits for a shadow, a cap shorter
      // than a real search measures the cap, and a timeout on a shortened cap would never reach the lane's breaker.
      const found = await lane.searchForLiveLane({ query, country: fields.market, budgetMs: CALL_BUDGET_MS });
      fields.search_ms = Math.max(0, now() - s0);
      fields.search_reason = found && typeof found.reason === 'string' ? found.reason : 'error';
      fields.search_http_status = found && Number.isInteger(found.http_status) ? found.http_status : null;
      fields.search_error_code = found && (Number.isInteger(found.error_code) || typeof found.error_code === 'string') ? found.error_code : null;
      fields.query_redactions = found && Number.isInteger(found.query_redactions) ? found.query_redactions : 0;
      if (fields.search_reason !== REASON.OK) return finish(found && found.sent === true ? 'search_failed' : 'search_not_sent');

      const { listings, counts } = selectCandidates(found.products, served, { storeCap: maxStores(envOf()) });
      Object.assign(fields, counts);
      if (!listings.length) { fields.judge_reason = 'no_candidates'; return finish('no_candidates'); }
      if (!judge || typeof judge.judge !== 'function' || (typeof judge.configured === 'function' && !judge.configured())) {
        fields.judge_reason = 'judge_not_configured';
        return finish('not_judged');
      }
      const deadlineMs = Math.floor(remaining() - JUDGE_MARGIN_MS);
      const backendDeadlineMs = deadlineMs - BACKEND_DEADLINE_SLACK_MS;
      fields.judge_deadline_ms = deadlineMs;
      fields.backend_deadline_ms = backendDeadlineMs;
      if (backendDeadlineMs < MIN_STAGE_MS) { fields.judge_reason = 'judge_skipped_deadline'; return finish('not_judged'); }

      fields.candidates_sent = listings.length;
      const j0 = now();
      let verdict;
      try {
        verdict = await judge.judge({
          request_id: fields.request_id || randomId(),
          market: fields.market,
          deadline_ms: backendDeadlineMs,
          anchor: boundedAnchor(anchor),
          candidates: listings,
        }, { deadlineMs });
      } catch {
        verdict = { reason: 'judge_network' };
      }
      fields.judge_ms = Math.max(0, now() - j0);
      fields.judge_reason = verdict && typeof verdict.reason === 'string' ? safeCode(verdict.reason) : 'judge_network';
      fields.judge_http_status = verdict && Number.isInteger(verdict.http_status) ? verdict.http_status : null;
      fields.judge_error_code = verdict && typeof verdict.error_code === 'string' ? safeCode(verdict.error_code) : null;
      if (fields.judge_reason === 'judge_bad_request') {
        // The judge refused what we sent (400/413): a defect on our side, said loudly, still without the request.
        warn({ event: 'get_offers_live_lane_judge_refused_request', request_id: fields.request_id, http_status: fields.judge_http_status,
          error_code: fields.judge_error_code, candidates_sent: fields.candidates_sent }, 'get_offers live lane: the judge refused our request');
      }
      if (fields.judge_reason !== 'ok') return finish('not_judged');
      Object.assign(fields, summarizeVerdicts(verdict.payload, listings.length));
      return finish('judged');
    } catch {
      fields.skip_reason = fields.skip_reason || 'error';
      return finish('error');
    }
  }

  /**
   * Fire the lane for one answered call, DETACHED: synchronous and cheap, it schedules `run` for after the current
   * tick and returns. Never throws. Returns { reason, done? } (`done` resolves to the log fields; callers discard it).
   */
  function observe(input = {}) {
    try {
      // ONE DOOR CALL, ONE DRAW, ONE RUN (partnerDoorScope's memo): a get_offers the door retries is not sampled
      // again, and the lane runs for the first of its calls that has an anchor.
      const memo = input.memo instanceof Map ? input.memo : null;
      let sampled;
      if (memo && memo.has(MEMO_SAMPLED)) {
        sampled = memo.get(MEMO_SAMPLED) === true;
      } else {
        const oneIn = sampleOneIn(envOf());
        let draw = 1;
        try { draw = Number(random()); } catch { draw = 1; }
        sampled = Math.floor(draw * oneIn) === 0;
        if (memo) memo.set(MEMO_SAMPLED, sampled);
      }
      if (!sampled) { count('skipped:not_sampled'); return { reason: 'not_sampled' }; }
      // A partner's own line (no stored product of ours) runs the five stages on its own brand, title and variant title
      // (owner 2026-12-02: "Partner's three fields", "Yes, allow the search"), so its anchor is that text, not a served
      // offer. In P1's mode it is what it always was: the served anchor, or nothing.
      const partnerLine = input.partnerAnchor === true && shadowStages(envOf()) === FULL_STAGES;
      if (memo) {
        if (memo.get(MEMO_RAN) === true) { count('skipped:already_ran_this_door_call'); return { reason: 'already_ran' }; }
        // A call with no anchor (an empty answer the door may retry) does not use up the door call's run.
        if (partnerLine ? !isObj(input.partnerText) : !isObj(input.anchor)) {
          count('skipped:no_anchor');
          return { reason: 'no_anchor' };
        }
        memo.set(MEMO_RAN, true);
      }
      // P1's search and judge never see the partner's text: it is handed on to the five stages only.
      if (!partnerLine && 'partnerText' in input) input = { ...input, partnerText: null };
      // The recall test's set reaches the five stages only, read now (inside the door call), never from the input.
      let evalExpect = null;
      let evalShade = null;
      if (shadowStages(envOf()) === FULL_STAGES) {
        try { const e = evalExpectOf(); evalExpect = e instanceof Set && e.size ? e : null; } catch { evalExpect = null; }
        if (evalExpect) {
          try { const v = evalShadeOf(); evalShade = typeof v === 'string' && v ? v : null; } catch { evalShade = null; }
        }
      }
      input = { ...input, evalExpect, evalShade };
      const done = new Promise((resolve) => {
        const go = () => run({ ...input, requestId: input.requestId || requestId() }).then(resolve, () => resolve(null));
        try { schedule(go); } catch { go(); }
      });
      return { reason: 'scheduled', done };
    } catch {
      return { reason: 'error' };
    }
  }

  /**
   * Race `promise` against a deadline in ms (unref'd timer). Resolves to `{ timedOut: true }` or `{ value }`;
   * never rejects (a late settlement on the raced promise is swallowed).
   */
  async function raceBudget(promise, ms) {
    const clamped = Math.max(1, Math.floor(Number(ms) || 0));
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), clamped);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    const work = Promise.resolve(promise).then(
      (value) => ({ timedOut: false, value }),
      () => ({ timedOut: false, error: true }),
    );
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Build the anchor for serve mode: stored offer anchor, or scrubbed partner_input / product_url anchor. */
  function resolveServeAnchor({ anchor, partnerAnchor, partnerText, partnerProductUrl, partnerGtin }) {
    if (!partnerAnchor) return isObj(anchor) ? anchor : null;
    let scrubbedText = null;
    if (isObj(partnerText)) {
      let scrub = null;
      try { scrub = require('./getOffersLiveShadow').scrubPartnerText; } catch { scrub = null; }
      const clean = (v) => (typeof scrub === 'function' ? scrub(v).text : (typeof v === 'string' ? v.trim() || null : null));
      scrubbedText = {
        brand: clean(partnerText.brand),
        title: clean(partnerText.title),
        variant_title: clean(partnerText.variant_title),
      };
    }
    const built = anchorFromPartnerInput({ partnerText: scrubbedText, partnerUrl: partnerProductUrl, partnerGtin });
    if (!built) return null;
    const scrubbedTitle = scrubQuery(built.title);
    const titleFromSlug = !(scrubbedText && scrubbedText.title);
    const cleanTitle = capText(scrubbedTitle.text);
    if (!cleanTitle) return null;
    if (titleFromSlug && scrubbedTitle.redactions > 0) {
      return { ...built, title: cleanTitle, url: null, host: null };
    }
    return { ...built, title: cleanTitle };
  }

  /**
   * Synchronous bounded serve execution for one eligible partner-door get_offers call.
   * Unsampled; strictly bounded by LIVE_LANE_SERVE_BUDGET_MS (default 5000 ms) from door-call start.
   * Fails open: never throws; returns `{ offers, metadata: { mode: 'serve', added_offers_count, status } }`.
   */
  async function serve(input = {}) {
    const t0 = now();
    const env = envOf();
    const totalBudget = serveBudgetMs(env);
    const start = Number.isFinite(input.startedAtMs) ? input.startedAtMs : t0;
    const remaining = () => totalBudget - (now() - start);
    const rid = input.requestId || requestId();
    const market = /^[A-Z]{2}$/.test(str(input.market).toUpperCase()) ? str(input.market).toUpperCase() : null;
    const marketCurrency = (typeof input.marketCurrency === 'string' && /^[A-Z]{3}$/.test(input.marketCurrency.trim().toUpperCase()))
      ? input.marketCurrency.trim().toUpperCase()
      : (market ? currencyForBuyerRegion(market) || null : null);
    const allowedAnchorSources = new Set([
      'served',
      'catalog_identity',
      'withheld_unverified',
      'withheld_currency',
      'withheld_seller_refused',
      'partner_input',
      'none',
    ]);
    const anchorSource = allowedAnchorSources.has(input.anchorSource)
      ? input.anchorSource
      : (input.partnerAnchor === true ? 'partner_input' : (isObj(input.anchor) ? 'served' : 'none'));
    const fields = {
      event: 'get_offers_live_lane_serve',
      request_id: typeof rid === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(rid) ? rid : null,
      market,
      mode: 'serve',
      status: null,
      skip_reason: null,
      anchor_source: anchorSource,
      search_reason: null,
      judge_reason: null,
      partner_anchor: input.partnerAnchor === true,
      candidates_sent: 0,
      verdict_confirmed: 0,
      verdict_rule_settled: 0,
      verdict_likely: 0,
      verdict_not_shown: 0,
      added_offers_count: 0,
      search_ms: null,
      judge_ms: null,
      total_ms: null,
    };
    const finish = (status, offers = [], skipReason = null) => {
      fields.status = status;
      if (skipReason) fields.skip_reason = skipReason;
      fields.added_offers_count = offers.length;
      fields.total_ms = Math.max(0, now() - t0);
      count(`serve:${status}`);
      info(fields, 'get_offers live lane serve');
      return {
        offers,
        metadata: { mode: 'serve', added_offers_count: offers.length, status },
      };
    };
    try {
      if (stopDialOn(env)) return finish('stopped', [], 'stopped');
      let sandboxed = true;
      try { sandboxed = isSandbox(env); } catch { sandboxed = true; }
      if (sandboxed) return finish('skipped', [], 'sandbox');
      if (!market || !marketCurrency) return finish('skipped', [], 'no_market');
      const memo = input.memo instanceof Map ? input.memo : null;
      if (memo && memo.get(MEMO_SERVE_RAN) === true) return finish('skipped', [], 'memo_already_ran');
      const resolvedAnchor = resolveServeAnchor(input);
      if (!resolvedAnchor) return finish('skipped', [], 'no_anchor');
      const query = buildAnchorQuery(resolvedAnchor);
      if (!query) return finish('skipped', [], 'no_query');
      const lane = laneOf();
      if (!lane || typeof lane.searchForLiveLane !== 'function') return finish('search_failed', [], 'no_catalog_lane');
      if (remaining() - JUDGE_MARGIN_MS < MIN_STAGE_MS) return finish('budget_spent', [], 'budget_spent');
      if (!judge || typeof judge.judge !== 'function' || (typeof judge.configured === 'function' && !judge.configured())) {
        fields.judge_reason = 'judge_not_configured';
        return finish('judge_unavailable', [], 'judge_unavailable');
      }
      if (memo) memo.set(MEMO_SERVE_RAN, true);

      const served = servedHosts({
        servedOffers: input.servedOffers,
        anchor: resolvedAnchor,
        includeAnchorHost: input.includeAnchorHost !== undefined
          ? input.includeAnchorHost === true
          : (input.partnerAnchor !== true && anchorSource !== 'catalog_identity'),
      });

      const s0 = now();
      const searchOutcome = await raceBudget(
        lane.searchForLiveLane({ query, country: market, budgetMs: CALL_BUDGET_MS }),
        Math.max(1, remaining() - JUDGE_MARGIN_MS),
      );
      fields.search_ms = Math.max(0, now() - s0);
      if (searchOutcome.timedOut) {
        fields.search_reason = 'timeout';
        return finish('budget_spent');
      }
      if (searchOutcome.error) {
        fields.search_reason = 'error';
        return finish('search_failed');
      }
      const found = searchOutcome.value;
      fields.search_reason = found && typeof found.reason === 'string' ? safeCode(found.reason) : 'error';
      if (fields.search_reason !== REASON.OK) return finish('search_failed');

      const { listings, counts, offers: candidateOffers } = selectCandidates(found.products, served, {
        storeCap: maxStores(env),
        includeOffers: true,
        anchor: resolvedAnchor,
        nowMs: now(),
      });
      Object.assign(fields, {
        result_count: counts.result_count,
        variant_count: counts.variant_count,
        seller_count: counts.seller_count,
        new_seller_count: counts.new_seller_count,
        variants_dropped_served: counts.variants_dropped_served,
        variants_dropped_variant_mismatch: counts.variants_dropped_variant_mismatch,
        variants_dropped_expired: counts.variants_dropped_expired,
        stores_kept: counts.stores_kept,
      });
      if (!listings.length) return finish('no_candidates');
      if (stopDialOn(env)) return finish('stopped');

      const deadlineMs = Math.floor(remaining() - JUDGE_MARGIN_MS);
      const backendDeadlineMs = deadlineMs - BACKEND_DEADLINE_SLACK_MS;
      if (backendDeadlineMs < MIN_STAGE_MS) return finish('budget_spent');

      fields.candidates_sent = listings.length;
      const j0 = now();
      const judgeOutcome = await raceBudget(
        judge.judge({
          request_id: fields.request_id || randomId(),
          market,
          deadline_ms: backendDeadlineMs,
          anchor: boundedAnchor(resolvedAnchor),
          candidates: listings,
        }, { deadlineMs }),
        Math.max(1, deadlineMs),
      );
      fields.judge_ms = Math.max(0, now() - j0);
      if (judgeOutcome.timedOut) {
        fields.judge_reason = 'judge_timeout';
        return finish('budget_spent');
      }
      if (judgeOutcome.error) {
        fields.judge_reason = 'judge_network';
        return finish('judge_unavailable');
      }
      const verdict = judgeOutcome.value;
      fields.judge_reason = verdict && typeof verdict.reason === 'string' ? safeCode(verdict.reason) : 'judge_network';
      if (fields.judge_reason === 'judge_timeout') return finish('budget_spent');
      if (fields.judge_reason !== 'ok') return finish('judge_unavailable');

      const summary = summarizeVerdicts(verdict.payload, listings.length);
      fields.verdict_confirmed = summary.verdict_confirmed;
      fields.verdict_likely = summary.verdict_likely;
      fields.verdict_not_shown = summary.verdict_not_shown;
      const confirmed = confirmedIndicesOf(verdict.payload, listings.length);
      const ruleSettled = ruleSettledIndicesOf(verdict.payload, listings.length);
      fields.verdict_rule_settled = ruleSettled.size;
      if (!confirmed.size && !ruleSettled.size) return finish('no_confirmed');

      const orderedIndices = [
        ...[...confirmed].sort((a, b) => a - b).map((idx) => ({ idx, isRuleSettled: false })),
        ...[...ruleSettled].sort((a, b) => a - b).map((idx) => ({ idx, isRuleSettled: true })),
      ];
      const mapped = [];
      const seenVariants = new Set();
      let droppedCurrency = 0;
      let droppedExpired = 0;
      for (const { idx, isRuleSettled } of orderedIndices) {
        const cand = candidateOffers[idx];
        if (isOfferOrVariantExpired(cand, now()) || isOfferOrVariantExpired(cand && cand.offer, now())) {
          droppedExpired += 1;
          continue;
        }
        const candCurrency = cand && cand.offer && typeof cand.offer.currency === 'string'
          ? cand.offer.currency.trim().toUpperCase()
          : '';
        if (candCurrency && candCurrency !== marketCurrency) {
          droppedCurrency += 1;
          continue;
        }
        const offer = mapConfirmedOffer(cand, { marketCurrency, nowMs: now() });
        if (!offer) continue;
        if (seenVariants.has(offer.variant_id)) continue;
        seenVariants.add(offer.variant_id);
        if (isRuleSettled) {
          Object.defineProperty(offer, RULE_SETTLED_REQUIRES_LIVE_VERIFY, {
            value: true,
            enumerable: false,
            configurable: false,
            writable: false,
          });
        }
        mapped.push(offer);
      }
      fields.variants_dropped_currency = droppedCurrency;
      fields.variants_dropped_expired = (fields.variants_dropped_expired || 0) + droppedExpired;
      if (!mapped.length) return finish('no_candidates');
      const maxOffers = Number.isInteger(input.maxOffers) && input.maxOffers > 0 ? input.maxOffers : mapped.length;
      const admitted = mapped.slice(0, maxOffers);
      return finish(admitted.length ? 'served' : 'no_candidates', admitted);
    } catch {
      return finish('error');
    }
  }

  function logVerifyStats(stats = {}) {
    if (!isObj(stats)) return;
    const rid = requestId();
    info({
      event: 'get_offers_live_lane_verify',
      request_id: typeof rid === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(rid) ? rid : null,
      market: /^[A-Z]{2}$/.test(str(stats.market).toUpperCase()) ? str(stats.market).toUpperCase() : null,
      verified: Number.isInteger(stats.verified) ? stats.verified : 0,
      unverified: Number.isInteger(stats.unverified) ? stats.unverified : 0,
      dropped_gone: Number.isInteger(stats.dropped_gone) ? stats.dropped_gone : 0,
      dropped_currency: Number.isInteger(stats.dropped_currency) ? stats.dropped_currency : 0,
      dropped_handle_mismatch: Number.isInteger(stats.dropped_handle_mismatch) ? stats.dropped_handle_mismatch : 0,
      dropped_unverified_rule_settled: Number.isInteger(stats.dropped_unverified_rule_settled) ? stats.dropped_unverified_rule_settled : 0,
      dropped_oos_rule_settled: Number.isInteger(stats.dropped_oos_rule_settled) ? stats.dropped_oos_rule_settled : 0,
      dropped_seller_refused: Number.isInteger(stats.dropped_seller_refused) ? stats.dropped_seller_refused : 0,
      timed_out: stats.timed_out === true,
      error: stats.error === true,
      displaced_local_count: Number.isInteger(stats.displaced_local_count) ? stats.displaced_local_count : 0,
    }, 'get_offers live lane verify');
  }

  function laneOutcomes() { return Object.fromEntries(outcomes); }

  function isStopped() { return stopDialOn(envOf()); }

  return {
    mode,
    doorCall,
    now: () => now(),
    remainingBudgetMs,
    isStopped,
    minStageMs: MIN_STAGE_MS,
    observe,
    serve,
    run,
    logVerifyStats,
    laneOutcomes,
  };
}

module.exports = {
  createGetOffersLiveLane,
  createLiveLaneJudgeClient,
  buildAnchorQuery,
  selectCandidates,
  summarizeVerdicts,
  confirmedIndicesOf,
  ruleSettledIndicesOf,
  mapConfirmedOffer,
  RULE_SETTLED_REQUIRES_LIVE_VERIFY,
  safeReasonToken,
  judgeEndpoint,
  readMode,
  serveAgentIds,
  servedAgentIdOf,
  isAuthContextEligibleForServe,
  stopDialOn,
  serveBudgetMs,
  maxStores,
  sampleOneIn,
  shadowStages,
  boundedAnchor,
  safeLabel,
  resetModeWarningsForTest,
  resetServeAgentIdsForTest,
  MODES,
  MODE_FLAG,
  SERVE_AGENTS_FLAG,
  SERVE_BUDGET_FLAG,
  STOP_FLAG,
  MAX_STORES_FLAG,
  SAMPLE_FLAG,
  STAGES_FLAG,
  AGENT_ID_RE,
  SERVE_OFFER_NOTE,
  SERVE_BUDGET_MIN_MS,
  SERVE_BUDGET_MAX_MS,
  DEFAULT_SAMPLE_ONE_IN,
  BACKEND_DEADLINE_SLACK_MS,
  REFUSAL_SUMMARY_EVERY_MS,
  JUDGE_PATH,
  CALL_BUDGET_TOTAL_MS,
  JUDGE_MARGIN_MS,
  MIN_STAGE_MS,
  DEFAULT_MAX_STORES,
  MAX_CANDIDATES,
};
