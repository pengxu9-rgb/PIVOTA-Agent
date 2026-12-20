'use strict';

// An upstream access refusal is never a zero-hit search. Older gateway
// revisions may have folded it into a successful clarification envelope.
function catalogDenial(operation, status, body) {
  if (operation !== 'find_products_multi' && operation !== 'find_products') return null;
  if (status === 503 && busyLookup(body)) return 503;
  // Only the backend's explicit auth lookup error is terminal. A generic
  // search outage remains eligible for the configured partial-results path.
  if (status === 503 && (body?.detail?.code === 'CATALOG_AUTH_UNAVAILABLE'
    || body?.error?.details?.code === 'CATALOG_AUTH_UNAVAILABLE'
    || body?.error === 'AUTH_INTROSPECT_UNAVAILABLE'
    || body?.error === 'CATALOG_AUTH_UNAVAILABLE')) return 503;
  const inner = body?.ok === true ? body.data : null;
  for (const v of [status, body?.metadata?.upstream_status, body?.metadata?.proxy_search_fallback?.upstream_status,
    inner?.metadata?.upstream_status, inner?.metadata?.proxy_search_fallback?.upstream_status]) {
    if (v === 401 || v === '401') return 401;
    if (v === 403 || v === '403') return 403;
  }
  return null;
}

// Only the explicit credential-lookup marker means authorization is unknown.
// Ordinary DB pressure also uses TEMPORARY_UNAVAILABLE, including on optional
// expansions that must never discard an authorized primary page.
function busyLookup(body) {
  return body?.error === 'CATALOG_BUSY' || body?.detail?.code === 'CATALOG_BUSY'
    || body?.error?.details?.code === 'CATALOG_BUSY';
}

function catalogErrorCode(status, body) {
  if (status === 503 && busyLookup(body)) return 'CATALOG_BUSY';
  return status === 503 ? 'CATALOG_AUTH_UNAVAILABLE' : 'CATALOG_ACCESS_DENIED';
}

function rejectCatalogAccess(res, logger, operation, status, body) {
  const error = catalogErrorCode(status, body);
  const busy = error === 'CATALOG_BUSY';
  if (busy) res.set('Retry-After', '1');
  logger.warn({ event: busy ? 'catalog_busy' : 'catalog_access_denied', operation, upstream_status: status },
    'Catalog operation unavailable');
  return res.status(status).set('Cache-Control', 'no-store').json({
    status: 'error', success: false, error, retriable: busy,
  });
}

module.exports = { catalogDenial, catalogErrorCode, rejectCatalogAccess };
