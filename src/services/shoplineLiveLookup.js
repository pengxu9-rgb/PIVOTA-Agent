'use strict';

// Agent-scoped SHOPLINE Live Lookup client and shortlist verifier.
//
// CONTRACT STATUS: UNCONFIRMED WITH SHOPLINE.
// SHOPLINE has not yet confirmed the Lookup HTTP method, route, wire schema, or rate limits.
// Live network dispatch is DISABLED BY DEFAULT (`RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED`
// must be explicitly `'on'`, in addition to `RECALL_SHOPLINE_LOOKUP_ENABLED=on`). Until the
// contract is confirmed, only injectable offline fixtures (`dispatch`) execute in tests.
//
// Security invariants:
// - Uses the same Agent Profile, RFC 9421 ES256 signer and relay-aware merchant transport
//   as the UCP buyer client.
// - Verifies the loaded private signing key matches the Agent's published public JWK before signing.
// - Never calls a feed endpoint on search and never falls back to feed prices or stock.
// - Denials or withdrawals suppress the candidate completely.
// - Multi-variant products never default to the first variant on the buyer's behalf.
// - Timeouts allow an unpriced link ONLY if feed authorization is independently current AND
//   `RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK === 'on'`; otherwise the candidate is omitted.

const nodeCrypto = require('node:crypto');
const { isoMinorUnitExponent } = require('../../safety-kernel/src/money');
const { resolveServingCurrency } = require('./buyerMarket');
const { buildAgentFeedProfile } = require('./ucpFeedProfile');
const {
  loadSigningPrivateKey,
  signUcpRequest,
  createMerchantDoorFetch,
  forbiddenHostName,
  forbiddenLiteralHost,
} = require('./ucpBuyerAgentClient');
const { SHOPLINE_META } = require('./recallShopline');
const {
  canonicalDestinationKey,
  destinationMatchesScope,
  extractCommerceSelectors,
  hasOptionSelector,
  validateShoplineDestination,
} = require('./shoplineAttribution');

const MAX_LOOKUP_CANDIDATES = 10;
const DEFAULT_LOOKUP_TIMEOUT_MS = 1200;
const SIGNATURE_TTL_SECONDS = 300;
const DENIED_STATUSES = new Set(['denied', 'unauthorized', 'forbidden', 'withdrawn', 'not_found', 'unavailable']);

// Explicitly documented placeholder assumptions until SHOPLINE confirms the live Lookup contract.
const MOCK_CONTRACT_ASSUMPTIONS = Object.freeze({
  confirmed: false,
  method: 'POST',
  route_template: '/v1/markets/{market}/lookup',
  request_shape: '{ market, currency, items: [{ merchant_id, product_id, variant_ids }] }',
  response_shape: '{ items: [{ status, merchant_id, product_id, market, currency, product_url?, variants: [{ id, sku?, title?, url?, price: { amount, currency }, availability: { available } }] }] }',
  max_candidates_per_search: MAX_LOOKUP_CANDIDATES,
  default_timeout_ms: DEFAULT_LOOKUP_TIMEOUT_MS,
});

function publicJwkMatchesKey(keyObject, kid, publicKeys) {
  if (!keyObject || !kid || !Array.isArray(publicKeys)) return false;
  let exported;
  try { exported = nodeCrypto.createPublicKey(keyObject).export({ format: 'jwk' }); } catch { return false; }
  return publicKeys.some((k) =>
    k && k.kid === kid && k.kty === 'EC' && k.crv === 'P-256' && k.x === exported.x && k.y === exported.y);
}

function isAuthCurrent(meta, nowMs) {
  const maxAgeMs = Number(meta?.max_auth_age_seconds) * 1000;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return false;
  // pg returns Date objects. Date.parse(Date) loses the sub-second part at the age boundary.
  const timestamp = (v) => v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : NaN;
  const authMs = timestamp(meta?.auth_verified_at);
  const rosterMs = timestamp(meta?.roster_verified_at);
  // Match the strict p.next_at > now() condition even when both snapshots are young.
  const nextPollMs = timestamp(meta?.next_at);
  if (!Number.isFinite(nextPollMs) || !(nowMs < nextPollMs)) return false;
  if (!Number.isFinite(authMs) || !Number.isFinite(rosterMs)) return false;
  return authMs <= nowMs && rosterMs <= nowMs && (nowMs - authMs) <= maxAgeMs && (nowMs - rosterMs) <= maxAgeMs;
}

// Resolve the request's current grant once per boundary. Never reuse it across an
// await or substitute a newly configured source for the one that supplied the row.
function authorizedShoplineRows(rows, readBinding, market, now) {
  if (!rows.some(row => row.item?.[SHOPLINE_META]?.scoped)) return rows;
  let binding;
  try { binding = readBinding?.(market); } catch { binding = null; }
  const currency = resolveServingCurrency(market);
  const at = now();
  return rows.filter(({ item, shoplineTimeoutLink }) => {
    const meta = item?.[SHOPLINE_META];
    if (!meta?.scoped) return true;
    if (shoplineTimeoutLink && !binding?.timeoutLinkAllowed) return false;
    return binding && binding.enabled && meta.agent_id === binding.agent_id
      && meta.agent_slug === binding.slug && meta.agent_profile === binding.profile_url
      && meta.source_id === binding.source && meta.lookup_endpoint === binding.lookup_endpoint
      && meta.max_auth_age_seconds === binding.max_auth_age_seconds
      && meta.market === market && binding.market === market && currency && meta.currency === currency
      && isAuthCurrent(meta, at);
  });
}

function minorToMajor(amountMinor, currency) {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return null;
  const exp = isoMinorUnitExponent(currency);
  const scale = 10 ** exp;
  const major = amountMinor / scale;
  return Number.isFinite(major) && major > 0 ? major : null;
}

function validateLookupEndpointUrl(endpoint, allowedHosts) {
  if (typeof endpoint !== 'string' || !endpoint.trim()) return null;
  let parsed;
  try { parsed = new URL(endpoint); } catch { return null; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  if (forbiddenLiteralHost(host) || forbiddenHostName(host)) return null;
  if (Array.isArray(allowedHosts) && allowedHosts.length) {
    const allowed = new Set(allowedHosts.map((h) => String(h || '').toLowerCase().trim()).filter(Boolean));
    if (!allowed.has(host)) return null;
  }
  return parsed.toString();
}

function allowedLookupHosts(env) {
  const raw = env?.RECALL_SHOPLINE_LOOKUP_HOSTS;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
}

/**
 * Create an injectable SHOPLINE Lookup client.
 * Signed catalog reads follow the merchant relay switch, with pinned HTTPS when the relay is off.
 * Live network dispatch remains disabled unless RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED=on.
 */
function createShoplineLookup({
  env = process.env,
  fetchImpl = null,
  lookup = undefined,
  dispatch = null,
  now = Date.now,
} = {}) {
  const merchantFetch = fetchImpl || createMerchantDoorFetch(lookup);

  function enabled() {
    return env?.RECALL_SHOPLINE_LOOKUP_ENABLED === 'on';
  }

  function allowTimeoutLink() {
    return env?.RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK === 'on';
  }

  async function lookupBatch({ agentSlug, agentProfile, lookupEndpoint, market, currency, candidates, timeoutMs, authorizeDispatch }) {
    if (!enabled()) {
      const err = new Error('shopline lookup disabled');
      err.code = 'SHOPLINE_LOOKUP_DISABLED';
      throw err;
    }
    const hosts = allowedLookupHosts(env);
    const endpoint = validateLookupEndpointUrl(lookupEndpoint || env?.RECALL_SHOPLINE_LOOKUP_ENDPOINT, hosts);
    if (!endpoint) {
      const err = new Error('unconfigured or unapproved shopline lookup endpoint');
      err.code = 'SHOPLINE_LOOKUP_UNCONFIGURED';
      throw err;
    }
    // Verify the Agent Profile and signing key match before signing any outbound Lookup call.
    const profile = buildAgentFeedProfile(agentSlug, env);
    if (profile.ucp.profile_url !== agentProfile) {
      const err = new Error('shopline lookup profile mismatch');
      err.code = 'SHOPLINE_LOOKUP_PROFILE_MISMATCH';
      throw err;
    }
    const { keyObject, kid: keyKid } = loadSigningPrivateKey(env?.UCP_AGENT_SIGNING_PRIVATE_KEY);
    const kid = (env?.UCP_AGENT_SIGNING_KEY_ID || keyKid || '').trim();
    if (!keyObject || !kid || !publicJwkMatchesKey(keyObject, kid, profile.signing_keys)) {
      const err = new Error('shopline lookup signing key mismatch');
      err.code = 'SHOPLINE_LOOKUP_KEY_MISMATCH';
      throw err;
    }

    const bodyObj = {
      market,
      currency,
      items: candidates.map((c) => ({
        merchant_id: c.merchant_id,
        product_id: c.product_id,
        variant_ids: [...c.variant_ids],
      })),
    };
    const bodyString = JSON.stringify(bodyObj);
    const created = Math.floor(now() / 1000);
    const ucpAgentValue = `profile="${agentProfile}"`;
    const signed = signUcpRequest({
      method: MOCK_CONTRACT_ASSUMPTIONS.method,
      url: endpoint,
      bodyString,
      ucpAgentValue,
      keyObject,
      keyid: kid,
      created,
      expires: created + SIGNATURE_TTL_SECONDS,
    });
    const headers = {
      'content-type': 'application/json',
      'ucp-agent': ucpAgentValue,
      ...signed.headers,
    };

    const controller = new AbortController();
    let timer;
    const ms = Math.max(1, Math.min(Number(timeoutMs) || DEFAULT_LOOKUP_TIMEOUT_MS, DEFAULT_LOOKUP_TIMEOUT_MS));
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('shopline lookup timed out');
        err.code = 'SHOPLINE_LOOKUP_TIMEOUT';
        err.name = 'AbortError';
        reject(err);
        controller.abort();
      }, ms);
    });

    // Signing and a queued dispatch can outlive the grant. Never send a signed
    // batch if any item has since lost authorization. This is not a timeout.
    function checkDispatch() {
      if (authorizeDispatch && !authorizeDispatch()) {
        throw Object.assign(new Error('shopline lookup authorization expired'), { code: 'SHOPLINE_LOOKUP_UNAUTHORIZED' });
      }
    }
    try {
      if (typeof dispatch === 'function') {
        const res = await Promise.race([
          Promise.resolve().then(() => {
            checkDispatch();
            return dispatch({
              method: MOCK_CONTRACT_ASSUMPTIONS.method,
              url: endpoint,
              headers,
              body: bodyString,
              signal: controller.signal,
              covered: signed.covered,
            });
          }),
          timeoutPromise,
        ]);
        return res;
      }
      // Live network dispatch stays disabled until SHOPLINE confirms the Lookup contract.
      if (env?.RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED !== 'on') {
        const err = new Error('shopline lookup live network dispatch disabled');
        err.code = 'SHOPLINE_LOOKUP_LIVE_DISPATCH_DISABLED';
        throw err;
      }
      checkDispatch();
      const response = await Promise.race([
        merchantFetch(endpoint, {
          method: MOCK_CONTRACT_ASSUMPTIONS.method,
          headers,
          body: bodyString,
          redirect: 'error',
          signal: controller.signal,
          timeoutMs: ms,
        }),
        timeoutPromise,
      ]);
      if (response.status === 401 || response.status === 403) {
        return { status: response.status, denied: true, items: [] };
      }
      if (!response.ok) {
        const err = new Error(`shopline lookup http_${response.status}`);
        err.code = 'SHOPLINE_LOOKUP_HTTP_ERROR';
        err.status = response.status;
        throw err;
      }
      const json = await Promise.race([response.json(), timeoutPromise]);
      return { status: response.status, ...json };
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({
    enabled,
    allowTimeoutLink,
    lookupBatch,
    assumptions: MOCK_CONTRACT_ASSUMPTIONS,
  });
}

function originPath(urlStr) {
  if (!urlStr) return null;
  try {
    const parsed = new URL(urlStr);
    return `${parsed.origin.toLowerCase()}${parsed.pathname}`;
  } catch {
    return null;
  }
}

function sameOriginPath(urlA, urlB) {
  const a = originPath(urlA);
  const b = originPath(urlB);
  return Boolean(a && b && a === b);
}

/**
 * Evaluate a URL's option selectors against one variant's known identity and the product's
 * cross-option SKU ownership map.
 * - `valid: false` means the URL contradicts this variant (mismatched variant/variant_id,
 *   mismatched expectedSku, or a `sku` owned by another option).
 * - `provenSelector: true` means the URL positively identifies this option (a matching
 *   `variant`/`variant_id`, or a `sku` matching this variant's unique `expectedSku`).
 * - `hasUnprovenSku: true` means the URL carries a `?sku=` selector without a matching
 *   known `expectedSku` (never treated as positive option proof).
 */
function evaluateOptionUrl(urlStr, variantId, expectedSku, skuOwners) {
  if (!urlStr) return { valid: true, provenSelector: false, hasUnprovenSku: false };
  const selectors = extractCommerceSelectors(urlStr);
  if (!selectors) return { valid: false, provenSelector: false, hasUnprovenSku: false };

  let variantMatched = false;
  for (const key of ['variant', 'variant_id']) {
    const val = selectors[key];
    if (val === undefined) continue;
    const idMatches = val === variantId || variantId.endsWith(`/${val}`);
    if (!idMatches) return { valid: false, provenSelector: false, hasUnprovenSku: false };
    variantMatched = true;
  }

  let skuMatched = false;
  let hasUnprovenSku = false;
  if (selectors.sku !== undefined) {
    if (expectedSku && selectors.sku !== expectedSku) {
      return { valid: false, provenSelector: false, hasUnprovenSku: false };
    }
    const owners = skuOwners?.get(selectors.sku);
    if (owners && !owners.has(variantId)) {
      return { valid: false, provenSelector: false, hasUnprovenSku: false };
    }
    if (expectedSku && selectors.sku === expectedSku && (!owners || owners.size <= 1)) {
      skuMatched = true;
    } else {
      hasUnprovenSku = true;
    }
  }

  return {
    valid: true,
    provenSelector: variantMatched || skuMatched,
    hasUnprovenSku,
  };
}

function isProvenOptionUrl(urlStr, evaluation, parentUrls, urlCounts, pathCounts) {
  if (!urlStr || !evaluation || !evaluation.valid) return false;
  const key = canonicalDestinationKey(urlStr);
  if (!key) return false;
  if (urlCounts && (urlCounts.get(key) || 0) > 1) return false;
  if (evaluation.provenSelector) return true;
  if (evaluation.hasUnprovenSku) return false;
  // Without a proven query selector, a URL is only an exact option link if it has a unique
  // variant-specific path distinct from BOTH live and stored parent paths and from other options.
  if (parentUrls.some((p) => sameOriginPath(urlStr, p))) return false;
  const pathKey = originPath(urlStr);
  if (!pathKey) return false;
  if (pathCounts && (pathCounts.get(pathKey) || 0) > 1) return false;
  return true;
}

function validateLiveItem(liveItem, meta, result, market, currency, checkedAt) {
  if (!liveItem || typeof liveItem !== 'object') return { outcome: 'invalid' };
  // Require an explicit non-empty status string; null/missing/non-string fails closed.
  if (typeof liveItem.status !== 'string' || !liveItem.status.trim()) return { outcome: 'invalid' };
  const status = liveItem.status.trim().toLowerCase();
  if (DENIED_STATUSES.has(status)) {
    return { outcome: 'suppressed', reason: status === 'withdrawn' ? 'withdrawn' : 'authorization_denied' };
  }
  if (status !== 'ok' && status !== 'verified') return { outcome: 'invalid' };
  if (liveItem.merchant_id !== meta.merchant_id || liveItem.product_id !== meta.product_id
      || liveItem.market !== market || liveItem.currency !== currency) {
    return { outcome: 'invalid' };
  }
  if (!Array.isArray(liveItem.variants) || !liveItem.variants.length) return { outcome: 'invalid' };

  const knownIds = new Set(meta.variant_ids);
  const storedById = new Map((meta.variants || []).map((v) => [v.id, v]));
  const isMultiVariant = meta.variant_ids.length > 1 || liveItem.variants.length > 1;
  const liveProductUrl = typeof liveItem.product_url === 'string'
    ? validateShoplineDestination(result.merchant_domain, liveItem.product_url)
    : null;
  if (liveItem.product_url !== undefined && liveItem.product_url !== null && !liveProductUrl) {
    return { outcome: 'invalid' };
  }
  // Every candidate destination must match the verified market and currency scope.
  if (liveProductUrl && !destinationMatchesScope(liveProductUrl, market, currency)) {
    return { outcome: 'invalid' };
  }
  if (meta.raw_destination_url && !destinationMatchesScope(meta.raw_destination_url, market, currency)) {
    return { outcome: 'invalid' };
  }

  // First pass: validate every variant's identity, money, availability, and URL scope.
  const seenVariantIds = new Set();
  const staged = [];
  for (const v of liveItem.variants) {
    if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !knownIds.has(v.id) || seenVariantIds.has(v.id)) {
      return { outcome: 'invalid' };
    }
    seenVariantIds.add(v.id);
    if (!v.price || typeof v.price !== 'object' || v.price.currency !== currency) return { outcome: 'invalid' };
    const major = minorToMajor(v.price.amount, currency);
    if (major === null) return { outcome: 'invalid' };
    if (!v.availability || typeof v.availability !== 'object' || typeof v.availability.available !== 'boolean') {
      return { outcome: 'invalid' };
    }
    const stored = storedById.get(v.id);
    const liveSku = typeof v.sku === 'string' && v.sku.trim() ? v.sku.trim().slice(0, 128) : null;
    const storedSku = typeof stored?.sku === 'string' && stored.sku.trim() ? stored.sku.trim().slice(0, 128) : null;
    if (liveSku && storedSku && liveSku !== storedSku) return { outcome: 'invalid' };
    const expectedSku = liveSku || storedSku;

    const liveVariantUrl = typeof v.url === 'string'
      ? validateShoplineDestination(result.merchant_domain, v.url)
      : null;
    if (v.url !== undefined && v.url !== null && !liveVariantUrl) return { outcome: 'invalid' };
    if (liveVariantUrl && !destinationMatchesScope(liveVariantUrl, market, currency)) {
      return { outcome: 'invalid' };
    }
    staged.push({ v, stored, expectedSku, major, liveVariantUrl });
  }

  // Map every known SKU across live and stored variants to its owning variant IDs so a SKU
  // belonging to one option can never be accepted on another option.
  const skuOwners = new Map();
  const noteSkuOwner = (sku, id) => {
    if (!sku || !id) return;
    let owners = skuOwners.get(sku);
    if (!owners) {
      owners = new Set();
      skuOwners.set(sku, owners);
    }
    owners.add(id);
  };
  for (const entry of staged) noteSkuOwner(entry.expectedSku, entry.v.id);
  for (const sv of (meta.variants || [])) {
    if (typeof sv?.sku === 'string' && sv.sku.trim()) noteSkuOwner(sv.sku.trim().slice(0, 128), sv.id);
  }

  // Evaluate live variant URLs against option identity and cross-option SKU ownership,
  // and count canonical URL keys & paths across BOTH live and stored option sets.
  const liveUrlCounts = new Map();
  const livePathCounts = new Map();
  for (const entry of staged) {
    entry.evalLive = evaluateOptionUrl(entry.liveVariantUrl, entry.v.id, entry.expectedSku, skuOwners);
    if (entry.liveVariantUrl) {
      if (!entry.evalLive.valid) return { outcome: 'invalid' };
      const key = canonicalDestinationKey(entry.liveVariantUrl);
      const pathKey = originPath(entry.liveVariantUrl);
      if (!key || !pathKey) return { outcome: 'invalid' };
      liveUrlCounts.set(key, (liveUrlCounts.get(key) || 0) + 1);
      livePathCounts.set(pathKey, (livePathCounts.get(pathKey) || 0) + 1);
    }
  }

  const storedUrlCounts = new Map();
  const storedPathCounts = new Map();
  for (const sv of (meta.variants || [])) {
    if (!sv?.url || !destinationMatchesScope(sv.url, market, currency)) continue;
    const key = canonicalDestinationKey(sv.url);
    const pathKey = originPath(sv.url);
    if (!key || !pathKey) continue;
    storedUrlCounts.set(key, (storedUrlCounts.get(key) || 0) + 1);
    storedPathCounts.set(pathKey, (storedPathCounts.get(pathKey) || 0) + 1);
  }

  // Validate parent product_url against the rendered destination:
  // - Multi-variant: prefer a validated neutral live parent; when Lookup omits product_url,
  //   require a validated neutral stored parent. Never strip params or invent a URL; suppress
  //   when no safe neutral parent exists.
  // - Sole-variant: parent URLs must not contradict the sole variant's selector.
  const parentUrls = [liveProductUrl, meta.raw_destination_url].filter(Boolean);
  let resolvedParentUrl = null;
  if (isMultiVariant) {
    if (liveProductUrl) {
      if (hasOptionSelector(liveProductUrl)) return { outcome: 'invalid' };
      resolvedParentUrl = liveProductUrl;
    } else {
      if (!meta.raw_destination_url || hasOptionSelector(meta.raw_destination_url)) {
        return { outcome: 'invalid' };
      }
      resolvedParentUrl = meta.raw_destination_url;
    }
  } else {
    const [sole] = staged;
    for (const candidateParent of parentUrls) {
      if (!evaluateOptionUrl(candidateParent, sole.v.id, sole.expectedSku, skuOwners).valid) {
        return { outcome: 'invalid' };
      }
    }
    resolvedParentUrl = liveProductUrl || meta.raw_destination_url || null;
  }

  // Second pass: resolve proven option URLs without letting repeated/generic live or stored
  // URLs overwrite distinct option destinations.
  const validated = [];
  for (const { v, stored, expectedSku, major, liveVariantUrl, evalLive } of staged) {
    const storedCandidate = stored?.url && destinationMatchesScope(stored.url, market, currency)
      ? stored.url
      : null;
    const evalStored = evaluateOptionUrl(storedCandidate, v.id, expectedSku, skuOwners);
    const validStoredUrl = storedCandidate && evalStored.valid ? storedCandidate : null;

    const exactLive = isProvenOptionUrl(liveVariantUrl, evalLive, parentUrls, liveUrlCounts, livePathCounts)
      ? liveVariantUrl
      : null;
    const exactStored = isProvenOptionUrl(validStoredUrl, evalStored, parentUrls, storedUrlCounts, storedPathCounts)
      ? validStoredUrl
      : null;

    // Multi-variant: proven matching live option -> proven matching stored option -> omit.
    // Sole-variant: proven live -> valid live -> proven stored -> live parent -> valid stored -> stored parent.
    const resolvedOptionUrl = isMultiVariant
      ? (exactLive || exactStored || null)
      : (exactLive || liveVariantUrl || exactStored || liveProductUrl || validStoredUrl || meta.raw_destination_url || null);

    validated.push({
      variant_id: v.id,
      ...(typeof v.title === 'string' && v.title.trim()
        ? { title: v.title.trim().slice(0, 300) }
        : stored?.title ? { title: stored.title } : {}),
      ...(expectedSku ? { sku: expectedSku } : {}),
      ...(resolvedOptionUrl ? { product_url: resolvedOptionUrl } : {}),
      price: { amount: major, currency },
      price_as_of: checkedAt,
      availability: v.availability.available ? 'in_stock' : 'out_of_stock',
    });
  }

  // Third pass (multi-variant): check for any collision across final resolved option URLs
  // (e.g., mixed live/stored links resolving to the same canonical destination or selectorless path).
  if (isMultiVariant) {
    const finalKeyCounts = new Map();
    const finalSelectorlessPathCounts = new Map();
    for (const item of validated) {
      if (!item.product_url) continue;
      const key = canonicalDestinationKey(item.product_url);
      if (key) finalKeyCounts.set(key, (finalKeyCounts.get(key) || 0) + 1);
      if (!hasOptionSelector(item.product_url)) {
        const pathKey = originPath(item.product_url);
        if (pathKey) finalSelectorlessPathCounts.set(pathKey, (finalSelectorlessPathCounts.get(pathKey) || 0) + 1);
      }
    }
    for (const item of validated) {
      if (!item.product_url) continue;
      const key = canonicalDestinationKey(item.product_url);
      const pathKey = !hasOptionSelector(item.product_url) ? originPath(item.product_url) : null;
      if (!key || (finalKeyCounts.get(key) || 0) > 1 || (pathKey && (finalSelectorlessPathCounts.get(pathKey) || 0) > 1)) {
        delete item.product_url;
      }
    }
  }

  return { outcome: 'verified', liveProductUrl, resolvedParentUrl, variants: validated };
}

/**
 * Verify shortlisted Agent-scoped SHOPLINE candidates using the Agent's bound Profile.
 * Applies one explicit serving decision to every scoped row (never treats shortlist caps,
 * exhausted deadlines, or request-wide denials as a Lookup timeout).
 * Returns { suppressed: Set<row>, liveUrls: Map<row, string> }.
 */
async function verifyShoplineCandidates(rows, { agentId, market, now = Date.now, deadline, lookup, broker, readBinding }) {
  const suppressed = new Set();
  const liveUrls = new Map();
  if (!lookup || typeof lookup.enabled !== 'function' || !lookup.enabled()) {
    return { suppressed, liveUrls };
  }

  const scopedRows = rows.filter((row) => row?.item?.source === 'shopline' && row.item[SHOPLINE_META]?.scoped === true);
  if (!scopedRows.length) return { suppressed, liveUrls };

  const currency = resolveServingCurrency(market);
  if (!currency || !agentId) {
    for (const row of scopedRows) suppressed.add(row);
    return { suppressed, liveUrls };
  }

  // Shortlist up to MAX_LOOKUP_CANDIDATES; rows beyond the cap are unverified (not timed out) and omitted.
  const current = new Set(authorizedShoplineRows(scopedRows, readBinding, market, now));
  const eligible = [];
  for (const row of scopedRows) {
    const meta = row.item[SHOPLINE_META];
    if (!current.has(row) || meta.agent_id !== agentId) {
      suppressed.add(row);
      continue;
    }
    if (eligible.length < MAX_LOOKUP_CANDIDATES) {
      eligible.push(row);
    } else {
      suppressed.add(row);
    }
  }
  if (!eligible.length) return { suppressed, liveUrls };

  const firstMeta = eligible[0].item[SHOPLINE_META];
  const remainingMs = deadline ? deadline - now() : DEFAULT_LOOKUP_TIMEOUT_MS;
  // An exhausted search deadline before Lookup runs is missing verification, never a Lookup timeout.
  if (!(remainingMs > 0)) {
    for (const row of scopedRows) suppressed.add(row);
    return { suppressed, liveUrls };
  }

  let response;
  try {
    const authorizeDispatch = () => authorizedShoplineRows(eligible, readBinding, market, now).length === eligible.length;
    if (!authorizeDispatch()) return { suppressed: new Set(scopedRows), liveUrls };
    response = await lookup.lookupBatch({
      agentSlug: firstMeta.agent_slug,
      agentProfile: firstMeta.agent_profile,
      lookupEndpoint: firstMeta.lookup_endpoint,
      market,
      currency,
      candidates: eligible.map((row) => row.item[SHOPLINE_META]),
      authorizeDispatch,
      timeoutMs: Math.min(remainingMs, DEFAULT_LOOKUP_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err?.code === 'SHOPLINE_LOOKUP_TIMEOUT';
    let allowLink = false;
    if (timedOut) {
      try { allowLink = readBinding?.(market)?.timeoutLinkAllowed === true; }
      catch { /* A missing caller or policy cannot authorize a fallback. */ }
    }
    for (const row of eligible) {
      broker?.noteLiveCheck?.('shopline', false);
      const meta = row.item[SHOPLINE_META];
      if (allowLink && isAuthCurrent(meta, now())) {
        // Keep provenance on the internal row across seller checks and logging.
        row.shoplineTimeoutLink = true;
        row.result.price = null;
        row.result.price_as_of = null;
        row.result.availability = null;
        row.result.check = 'not_checked';
        row.result.buy_status = 'link_only';
        row.result.reasons = ['live_lookup_timeout'];
      } else {
        suppressed.add(row);
      }
    }
    return { suppressed, liveUrls };
  }

  // Request-wide denial (e.g. HTTP 401/403) suppresses every scoped row for this binding.
  if (response?.denied === true) {
    for (const row of scopedRows) {
      broker?.noteLiveCheck?.('shopline', false);
      suppressed.add(row);
    }
    return { suppressed, liveUrls };
  }

  const byKey = new Map();
  const seenKeys = new Set();
  for (const item of Array.isArray(response?.items) ? response.items : []) {
    if (!item || typeof item !== 'object') continue;
    const key = `${item.merchant_id || ''}\0${item.product_id || ''}`;
    if (seenKeys.has(key)) {
      byKey.set(key, null); // Duplicate response for same product -> fail closed.
    } else {
      seenKeys.add(key);
      byKey.set(key, item);
    }
  }

  const checkedAt = new Date(now()).toISOString();
  for (const row of eligible) {
    const meta = row.item[SHOPLINE_META];
    const key = `${meta.merchant_id}\0${meta.product_id}`;
    const liveItem = byKey.get(key);
    const checked = validateLiveItem(liveItem, meta, row.result, market, currency, checkedAt);

    if (checked.outcome === 'suppressed' || checked.outcome === 'invalid') {
      broker?.noteLiveCheck?.('shopline', false);
      suppressed.add(row);
      continue;
    }

    broker?.noteLiveCheck?.('shopline', true);
    const { variants, resolvedParentUrl } = checked;

    if (meta.variant_ids.length === 1 && variants.length === 1) {
      // Sole-variant product: safe to surface the single verified price, stock, and live/stored URL.
      const [sole] = variants;
      row.result.variant_id = sole.variant_id;
      row.result.price = sole.price;
      row.result.price_as_of = sole.price_as_of;
      row.result.check = 'live_verified';
      row.result.availability = sole.availability;
      row.result.buy_status = sole.availability === 'in_stock' ? 'buyable' : 'link_only';
      row.result.reasons = sole.availability === 'in_stock' ? [] : ['out_of_stock'];
      liveUrls.set(row, sole.product_url || resolvedParentUrl || meta.raw_destination_url);
    } else {
      // Multi-variant product: NEVER choose the first variant on the buyer's behalf.
      row.result.price = null;
      row.result.availability = null;
      row.result.buy_status = 'link_only';
      row.result.check = 'options_checked';
      row.result.variants = variants;
      const inStock = variants.filter((v) => v.availability === 'in_stock');
      const allChecked = variants.length === meta.variant_ids.length;
      if (allChecked) {
        const priced = inStock.length ? inStock : variants;
        const amounts = priced.map((v) => v.price.amount);
        row.result.price_range = {
          min: Math.min(...amounts),
          max: Math.max(...amounts),
          currency,
        };
        row.result.price_as_of = checkedAt;
      } else {
        row.result.price_as_of = null;
      }
      row.result.reasons = [allChecked && !inStock.length ? 'shown_options_out_of_stock' : 'option_not_chosen'];
      if (resolvedParentUrl) liveUrls.set(row, resolvedParentUrl);
    }
  }

  return { suppressed, liveUrls };
}

module.exports = {
  createShoplineLookup,
  authorizedShoplineRows,
  verifyShoplineCandidates,
  isAuthCurrent,
  MOCK_CONTRACT_ASSUMPTIONS,
  MAX_LOOKUP_CANDIDATES,
  DEFAULT_LOOKUP_TIMEOUT_MS,
};
