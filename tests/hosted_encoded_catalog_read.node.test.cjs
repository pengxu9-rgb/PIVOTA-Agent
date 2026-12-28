'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentPurchaseCreateClient } = require('../src/services/agentPurchaseCreateClient');
const { pastedProductLink } = require('../src/services/pastedProductLink');
const { isReadablePath, isStorefrontSelection } = require('../src/services/storefrontProduct');

const host = 'shop.example', base = 'https://' + host, pages = base + '/products/';
const variant = '123456';
const query = '?variant=' + variant + '&_gsid=x7&utm_source=shop&utm_medium=search';
const han = encodeURIComponent('水');
const handles = [han.repeat(27) + '-abc2-'.repeat(12) + '5', han.repeat(29) + '-abc2-'.repeat(9) + '5oz'];
const sample = pages + handles[0];
const product = { merchant_domain: host, product_url: sample, variant_id: variant, market: 'US', currency: 'USD',
  source: 'ucp', available: true, product_name: 'Sample', observed_price_minor: 1250 };
const read = async (client, product_url, opts = {}) => (await import('../mcp-server/src/storefrontRead.js'))
  .readStorefrontProduct({ product_url, market_country: 'US', ...opts }, client);

test('long encoded Han handles only reach the signed read hop, exactly as supplied and without tracking', async () => {
  assert.deepEqual(handles.map(h => [h.length, decodeURIComponent(h).length]), [[316, 100], [318, 86]]);
  for (const handle of handles) {
    const product_url = pages + handle;
    const product_read = { ...product, product_url };
    const calls = [];
    const client = createAgentPurchaseCreateClient({
      baseUrl: 'https://backend.example', env: { AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED: '1' },
      authHeaders: () => ({ 'X-API-Key': 'fixture', 'X-Agent-User-JWT': 'fixture' }),
      gatewayIdentity: { getToken: async () => 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJ4In0.c2ln' },
      fetchImpl: async (url, req) => {
        calls.push({ url, headers: req.headers, body: JSON.parse(req.body) });
        return Response.json({ product_read });
      },
    });
    const result = await read(client, product_url + query);
    assert.equal(result.catalog_only, true);
    assert.equal(result.readable, true);
    assert.equal(result.can_start_purchase, false);
    assert.equal(result.checkout_readiness, 'not_checked');
    assert.equal(result.payment_readiness, 'not_checked');
    assert.match(result.notice, /cannot be used for purchase/);
    assert.deepEqual(result.product, product_read);
    assert.deepEqual(await read(client, product_url, { variant_id: variant }), result);
    assert.equal(calls.length, 2);
    for (const c of calls) {
      assert.equal(c.url, 'https://backend.example/agent/v2/commerce/purchases/prepare');
      assert.equal(c.headers['X-Pivota-AgenPaz-Policy'], 'guest-browser-v5');
      assert.deepEqual(c.body, { purpose: 'product_read', item_source: 'cart_link', product_url, variant_id: variant,
        merchant_domain: host, market_country: 'US', quantity: 1 });
    }
    assert.equal(pastedProductLink(product_url + query, { variantId: variant, market: 'US' }).ok, false);
    assert.equal(pastedProductLink(product_url, { variantId: variant, market: 'US' }).ok, false);
    assert.equal(isReadablePath('/products/' + handle), false);
    assert.equal(isStorefrontSelection('/products/' + handle, variant), false);
  }
});

test('no request for ambiguous IDs, market, encoded syntax, action routes, click tags or unknown fields', async () => {
  const client = { preparePurchase: () => assert.fail('unexpected hop') };
  const paths = ['cart-' + han, 'checkout-' + han, han + '/edit', han + '%2Fedit', 'x%5C' + han, han + '%252F',
    '%2E%2E-' + han, '%41-' + han, '%2D' + han, han + '%00', han + '%23', han + '%3F', han + '%26', han + '%21',
    han.toLowerCase(), '水', han + '_x', han + '%C0%AF', han + '%EF%BC%8F', han + '%E2%80%AE', han + '%',
    han.repeat(57), han + '-'.repeat(190)];
  for (const url of [
    ...paths.map(h => pages + h + query), sample, sample + '?variant=0', sample + '?variant=1a',
    sample + '?variant=01', sample + '?variant=123456789012345678901', sample + '?%76ariant=1',
    sample + query + '&variant=' + variant, sample + query + '&utm_source=again',
    sample + query + '&gclid=x', sample + query + '&country=US', sample + query + '#top',
    sample + query + ';x=1', sample + query + '%26variant=1', sample + query + '&pvt_click_id=x',
    sample + query + '&color=red', sample + query + '&pvt_rk=y', sample + '/' + query,
    sample.replace(host, 'other.example@' + host) + query, sample.replace(host, host + ':443') + query,
    sample.replace('/products/', '/en-us/products/') + query, sample.replace('/products/', '/x/../products/') + query,
  ]) assert.equal((await read(client, url)).readable, false, url);
  for (const opts of [{ market_country: 'CA' }, { market_country: undefined }, { variant_id: '12' }]) {
    assert.equal((await read(client, sample + query, opts)).readable, false);
  }
});

test('reject stale, mapped, noncatalog or inexact replies and never retry an alias', async () => {
  for (const delta of [{ source: 'shopify' }, { source: 'structured_page' }, { product_url: pages + handles[1] },
    { merchant_domain: 'www.' + host }, { market: 'CA' }, { currency: 'CAD' }, { variant_id: '456' },
    { observation_age_seconds: 2 }, { requested_variant_id: variant }, { available: 'true' }, { observed_price_minor: 0 }]) {
    const client = { preparePurchase: async () => ({ kind: 'accepted', product_read: { ...product, ...delta } }) };
    await assert.rejects(read(client, sample + query), { code: 'MERCHANT_UNAVAILABLE' });
  }
  let calls = 0;
  const client = { preparePurchase: async () => {
    ++calls;
    return { kind: 'refused', code: 'row_variant_unverified', main_host: 'www.' + host };
  } };
  const reply = await read(client, sample + query);
  assert.equal(reply.readable, false);
  assert.equal(reply.can_start_purchase, false);
  assert.equal(calls, 1);
});
