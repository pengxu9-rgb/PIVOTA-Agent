'use strict';

// Keep the public link and broker key aligned with ingestion._LISTING_QUERY_KEYS.
// Only the listing identifier on this exact merchant host survives query cleanup.
function listingParams(host, url) {
  const params = new URLSearchParams();
  if (host === 'global.oliveyoung.com') {
    const ids = url.searchParams.getAll('prdtNo');
    if (ids.length !== 1 || !ids[0].trim() || /[\x00-\x1f\x7f]/.test(ids[0])) return null;
    params.set('prdtNo', ids[0].trim());
  }
  return params;
}

module.exports = { listingParams };
