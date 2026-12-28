'use strict';

// Extracts a clean `{ product_url, merchant_domain }` from a search listing's URL fields
// validated through `pastedProductLink`, stripping advertising/click tracking query parameters
// and unchosen `?variant=` selectors so `read_storefront_product` / `prepare_purchase` can
// check the store page directly. Pure URL parsing; makes zero network calls.

const { pastedProductLink, isTrackingKey } = require('./pastedProductLink');

const BLANKED_OPTION = /([?&#]variant=)\[REDACTED_PAN\](?=[&#]|$)/;
const UNREADABLE_ITEM = new Set(['link_unknown_parameter', 'link_variant_conflict']);

const fieldsOf = (text) => text.split('&').filter((field) => field && !isTrackingKey(field.split('=')[0]));

function readListingLink(url, market) {
  if (typeof url !== 'string') return { link: null };
  const whole = url.replace(BLANKED_OPTION, (_, field) => `${field}1`);
  const checked = pastedProductLink(whole, market && market !== 'US' ? { market } : {});
  if (!checked.ok) return { link: null, reason: checked.reason };
  const match = /^https:\/\/[^/]+(\/[^?#]*)(?:\?([^#]*))?/i.exec(whole);
  if (!match) return { link: null };
  const [, path, query = ''] = match;
  const kept = fieldsOf(query).filter((field) => !field.startsWith('variant=')).join('&');
  return {
    link: {
      product_url: `https://${checked.host}${path}${kept ? `?${kept}` : ''}`,
      merchant_domain: checked.host,
    },
  };
}

function refusedWithFields(url) {
  const [, host, rest = ''] = /^[a-z]+:\/\/(?:www\.)?([^/?#:]+)[^?#]*(.*)$/is.exec(url) || [];
  return host && rest.split(/[?#]/).some((part) => fieldsOf(part).length) ? host.toLowerCase() : null;
}

function storeProductLink(url, market) {
  return readListingLink(url, market).link;
}

function firstStoreProductLink(urls, market) {
  const refused = new Set();
  for (const url of urls) {
    const { link, reason } = readListingLink(url, market);
    if (UNREADABLE_ITEM.has(reason)) return null;
    if (link && !refused.has(link.merchant_domain.replace(/^www\./, ''))) return link;
    if (reason) refused.add(refusedWithFields(url));
  }
  return null;
}

module.exports = { storeProductLink, firstStoreProductLink };
