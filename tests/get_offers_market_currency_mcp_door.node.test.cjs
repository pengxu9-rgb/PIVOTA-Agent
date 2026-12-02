'use strict';

// A DECLARED BUYER MARKET IS SHOWN ONLY OFFERS PRICED IN ITS CURRENCY (ADR-026). Live probe 2026-10-14:
// get_offers(market="US") on a seed filed under GB returned its GBP offer as `buyer_safe`, and a KR seed's
// KRW offer the same way; market="SG" and no market returned the same thing. The backend's offers.resolve
// keys only its cart-minting gate on `payload.market` and filters nothing, and makeGetOffers projected
// every offer it got back.
//
// END TO END over the real MCP door, as tests/issuing_agent_assertion_mcp_door does: POST /mcp
// tools/call get_offers -> the canonical executor -> makeGetOffers -> the wired fetchOffers ->
// invokeCommerceKernelRawUpstream -> the backend request that leaves the process (nock). Nothing between
// the tool call and the wire is stubbed, so the guard is tested where the tool answers, not in isolation.

const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const nock = require('nock');

const ORIGINAL_ENV = { ...process.env };
const ISS = 'https://as.pivota.test';
const RESOURCE = 'https://agent.test.example/mcp';

process.env.NODE_ENV = 'test';
process.env.AURORA_BFF_USE_MOCK = 'true';
process.env.AURORA_CHAT_RESPONSE_FORMAT = 'legacy';
process.env.AGENT_CHECKOUT_STRICT = '1';
process.env.AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT = '1';
process.env.PIVOTA_API_KEY = 'gateway-service-key';
process.env.PIVOTA_API_BASE = 'http://backend.offers-market.test';
process.env.CONFIRMATION_SECRET = 'strict-confirmation-secret-0123456789';
process.env.PAYMENT_WEBHOOK_SECRET = 'strict-webhook-secret-0123456789';
process.env.MCP_OAUTH_ENABLED = '1';
process.env.MCP_OAUTH_RESOURCE = RESOURCE;
process.env.MCP_OAUTH_AUTHORIZATION_SERVERS = ISS;
delete process.env.PUBLIC_READ_MCP_ENABLED;
delete process.env.MCP_OAUTH_ISSUERS_JSON;
// A proxy in the environment routes the upstream request around nock.
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete process.env[k];

const app = require('../src/server');

test.after(() => {
  nock.cleanAll();
  process.env = { ...ORIGINAL_ENV };
});

let tokenPromise = null;
async function token() {
  if (!tokenPromise) {
    tokenPromise = (async () => {
      const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
      const { publicKey, privateKey } = await generateKeyPair('RS256');
      const pub = await exportJWK(publicKey);
      pub.kid = 'as-1';
      pub.alg = 'RS256';
      process.env.MCP_OAUTH_ISSUERS_JSON = JSON.stringify([{ iss: ISS, jwks: { keys: [pub] }, algs: ['RS256'] }]);
      require('../src/commerceMcpOAuth.js').__resetVerifierCache();
      return new SignJWT({ scope: 'pivota.checkout', token_type: 'access', client_id: 'mcpc_offers_market' })
        .setProtectedHeader({ alg: 'RS256', kid: 'as-1' })
        .setIssuer(ISS).setAudience(RESOURCE).setSubject('buyer-1').setIssuedAt().setExpirationTime('10m')
        .sign(privateKey);
    })();
  }
  return tokenPromise;
}

// The backend's offers.resolve shape for external seed referral offers: each offer carries its own
// `currency`, and every one is an attributed `/r` referral.
function referral(merchantId, price, currency) {
  return {
    merchant_id: merchantId,
    merchant_name: merchantId,
    price,
    currency,
    availability: 'in_stock',
    in_stock: true,
    purchase_route: 'affiliate_outbound',
    affiliate_url: `https://api.pivota.test/r?token=${merchantId}`,
  };
}

const GBP = referral('ext_seed_gb', 16.5, 'GBP');
const KRW = referral('ext_seed_kr', 21000, 'KRW');
const USD = referral('ext_seed_us', 24, 'USD');

/** tools/call get_offers over /mcp; returns { result, upstream } where upstream is the offers.resolve body or null. */
async function callGetOffers(args, offers) {
  let upstream = null;
  nock.cleanAll();
  nock(process.env.PIVOTA_API_BASE)
    .post('/agent/shop/v1/invoke', (body) => body && body.operation === 'offers.resolve')
    .reply(function reply(_uri, body) {
      upstream = typeof body === 'string' ? JSON.parse(body) : body;
      return [200, { status: 'success', offers }];
    });
  const res = await supertest(app)
    .post('/mcp')
    .set('Authorization', `Bearer ${await token()}`)
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_offers', arguments: args } });
  nock.cleanAll();
  // On failure, say what answered: the status, the body as JSON and as text, its type, and the strict gate's setting
  // at that moment (an intermittent 404 with an empty JSON body was seen once on Node 24; the strict gate is the one
  // 404 on /mcp before any tool runs).
  assert.equal(res.status, 200, JSON.stringify({
    status: res.status,
    body: res.body,
    text: typeof res.text === 'string' ? res.text.slice(0, 500) : null,
    content_type: res.headers && res.headers['content-type'],
    agent_checkout_strict: process.env.AGENT_CHECKOUT_STRICT === undefined ? '(unset)' : process.env.AGENT_CHECKOUT_STRICT,
  }));
  const result = res.body && res.body.result;
  assert.ok(result && !result.isError, `get_offers errored: ${JSON.stringify(res.body).slice(0, 500)}`);
  const out = result.structuredContent || JSON.parse(result.content[0].text);
  return { out, upstream };
}

const currencies = (out) => out.signals.map((s) => s.value.currency);

test('market=US on a mixed-currency product: only the USD offer comes back, and best_offer is it', async () => {
  const { out, upstream } = await callGetOffers(
    { merchant_id: 'ext_seed_gb', product_id: 'p_seed', market: 'US' },
    [GBP, KRW, USD],
  );
  assert.ok(upstream, 'the tool reached offers.resolve');
  assert.equal(upstream.payload.market, 'US', 'the stated market still rides to the backend');
  assert.deepEqual(currencies(out), ['USD']);
  assert.equal(out.best_offer.value.currency, 'USD');
  assert.equal(out.best_offer.value.merchant_id, 'ext_seed_us');
  assert.equal(out.metadata.offer_count, 1);
  assert.equal(out.metadata.market, 'US');
  assert.equal(out.metadata.market_currency, 'USD');
  assert.equal(out.metadata.withheld_other_currency_count, 2);
  assert.equal(out.metadata.reason, undefined);
});

test('the probe: market=US and market=SG on a GBP-only seed return no offer, reason named; no GBP `/r` link leaks', async () => {
  for (const market of ['US', 'SG', 'us']) {
    const { out } = await callGetOffers({ merchant_id: 'ext_seed_gb', product_id: 'p_seed', market }, [GBP]);
    assert.deepEqual(out.signals, [], market);
    assert.equal(out.best_offer, null, market);
    assert.equal(out.metadata.offer_count, 0, market);
    assert.equal(out.metadata.withheld_other_currency_count, 1, market);
    assert.equal(out.metadata.reason, 'no_offer_in_market_currency', market);
    assert.equal(JSON.stringify(out).includes('token=ext_seed_gb'), false, `${market}: the GBP referral link is not served`);
  }
});

test('market=US on a KRW-only seed returns no offer', async () => {
  const { out } = await callGetOffers({ merchant_id: 'ext_seed_kr', product_id: 'p_seed_kr', market: 'US' }, [KRW]);
  assert.deepEqual(out.signals, []);
  assert.equal(out.metadata.reason, 'no_offer_in_market_currency');
});

test('the seed\'s own market keeps its offer: market=GB returns the GBP offer, market=KR the KRW one', async () => {
  const gb = await callGetOffers({ merchant_id: 'ext_seed_gb', product_id: 'p_seed', market: 'GB' }, [GBP, KRW, USD]);
  assert.deepEqual(currencies(gb.out), ['GBP']);
  assert.equal(gb.out.best_offer.value.price, 16.5);
  const kr = await callGetOffers({ merchant_id: 'ext_seed_kr', product_id: 'p_seed_kr', market: 'KR' }, [GBP, KRW, USD]);
  assert.deepEqual(currencies(kr.out), ['KRW']);
});

test('an offer with no currency is never shown to a declared market', async () => {
  const { out } = await callGetOffers(
    { merchant_id: 'm', product_id: 'p', market: 'US' },
    [{ ...USD, currency: null }, { ...USD, merchant_id: 'blank', currency: '' }],
  );
  assert.deepEqual(out.signals, []);
  assert.equal(out.metadata.withheld_other_currency_count, 2);
});

test('no market declared: answered as US (decision D-10) — the US offer only, US on the backend call, and the answer says so', async () => {
  const { out, upstream } = await callGetOffers({ merchant_id: 'ext_seed_gb', product_id: 'p_seed' }, [GBP, KRW, USD]);
  assert.equal(upstream.payload.market, 'US', 'the assumed market rides to the backend, as a declared one does');
  assert.equal(upstream.payload.marketAssumed, true, '...marked ASSUMED, so its links are never stamped market_observed');
  assert.deepEqual(currencies(out), ['USD']);
  assert.equal(out.metadata.market, 'US');
  assert.equal(out.metadata.market_currency, 'USD');
  assert.equal(out.metadata.withheld_other_currency_count, 2);
  assert.equal(out.market_assumed.code, 'US');
  // ...and byte-for-byte the answer a declared US gets, plus the label
  const declared = await callGetOffers({ merchant_id: 'ext_seed_gb', product_id: 'p_seed', market: 'US' }, [GBP, KRW, USD]);
  const { market_assumed: _label, ...rest } = out;
  assert.deepEqual(rest, declared.out);
  assert.equal('marketAssumed' in declared.upstream.payload, false, 'a declared market adds nothing to the backend call');
  assert.equal('market_assumed' in declared.out, false);
});

test('a declared market nothing is priced in returns no offer and makes no backend call', async () => {
  const { out, upstream } = await callGetOffers({ merchant_id: 'ext_seed_gb', product_id: 'p_seed', market: 'ZZ' }, [GBP]);
  assert.equal(upstream, null, 'no offers.resolve call');
  assert.deepEqual(out.signals, []);
  assert.equal(out.metadata.market, 'ZZ');
  assert.equal(out.metadata.market_currency, null);
  assert.equal(out.metadata.reason, 'market_not_priced');
});

test('a declared market fetches at the caller\'s limit, as a silent call does (every returned link is recorded as issued)', async () => {
  const page = [referral('gb_0', 10, 'GBP'), referral('us_0', 30, 'USD')];
  const declared = await callGetOffers({ merchant_id: 'm', product_id: 'p', market: 'US', limit: 2 }, page);
  assert.equal(declared.upstream.payload.limit, 2);
  assert.deepEqual(currencies(declared.out), ['USD']);
  const silent = await callGetOffers({ merchant_id: 'm', product_id: 'p', limit: 2 }, page);
  assert.equal(silent.upstream.payload.limit, 2);
});

test('best_offer is always one of the signals returned, and offer_count is the count returned', async () => {
  // More in-currency offers than the caller asked for, the cheapest far down the page: an uncut list
  // let best_offer name an offer outside the signals and offer_count report the backend's page.
  const page = Array.from({ length: 30 }, (_, i) => referral(`m${i}`, i === 25 ? 1 : 50 + i, 'USD'));
  const { out } = await callGetOffers({ merchant_id: 'm', product_id: 'p', market: 'US', limit: 3 }, page);
  assert.equal(out.signals.length, 3);
  assert.equal(out.metadata.offer_count, out.signals.length);
  const ids = out.signals.map((s) => s.value.merchant_id);
  assert.deepEqual(ids, ['m0', 'm1', 'm2'], 'the backend\'s order is kept');
  assert.ok(ids.includes(out.best_offer.value.merchant_id), `best_offer ${out.best_offer.value.merchant_id} is in ${ids}`);
});

// A MARKET SENT THAT IS NOT A SUPPORTED COUNTRY CODE, end to end over /mcp. Before this, 'USA' (any value that is
// not ISO-2) was neither assumed nor refused: no market reached offers.resolve, no currency rule ran, and the answer
// mixed USD, SGD and GBP offers. Now it is refused by name before any backend call, on every id form. A market is
// read as every door reads one (trimmed, upper-cased), so 'us ' is US; a blank market names none and is assumed
// US, labelled (D-10), exactly as before.
const SGD = referral('ext_seed_sg', 30, 'SGD');

test('a sent market that is not a supported country code is refused by name with no backend call, on every id form', async () => {
  const idForms = [{ merchant_id: 'm', product_id: 'p' }, { product_id: 'p' }, { product_group_id: 'g' }];
  for (const ids of idForms) {
    for (const market of ['USA', 123, 'en-US']) {
      const { out, upstream } = await callGetOffers({ ...ids, market }, [GBP, SGD, USD]);
      const label = `${JSON.stringify(ids)} ${JSON.stringify(market)}`;
      assert.equal(upstream, null, `no offers.resolve call: ${label}`);
      assert.deepEqual(out.signals, [], label);
      assert.equal(out.best_offer, null, label);
      assert.equal(out.metadata.reason, 'market_invalid', label);
      assert.equal(out.metadata.market, null, label);
      assert.equal('market_assumed' in out, false, `${label}: a sent market is never assumed over`);
    }
    for (const market of ['ZZ', 'DE']) {
      const { out, upstream } = await callGetOffers({ ...ids, market }, [GBP, SGD, USD]);
      assert.equal(upstream, null, market);
      assert.equal(out.metadata.reason, 'market_not_priced', market);
    }
  }
});

test('supported markets keep their own currency; a padded lower-case code is that market; a blank market is assumed US, labelled', async () => {
  for (const [market, code, currency] of [['US', 'US', 'USD'], ['us ', 'US', 'USD'], ['SG', 'SG', 'SGD'], ['GB', 'GB', 'GBP']]) {
    const { out, upstream } = await callGetOffers({ merchant_id: 'm', product_id: 'p', market }, [GBP, SGD, USD]);
    assert.ok(upstream, market);
    assert.equal(upstream.payload.market, code, JSON.stringify(market));
    assert.deepEqual(currencies(out), [currency], JSON.stringify(market));
    assert.equal(out.metadata.market, code);
    assert.equal('market_assumed' in out, false);
  }
  const { out, upstream } = await callGetOffers({ merchant_id: 'm', product_id: 'p', market: '' }, [GBP, SGD, USD]);
  assert.equal(upstream.payload.market, 'US');
  assert.equal(upstream.payload.marketAssumed, true);
  assert.deepEqual(currencies(out), ['USD']);
  assert.equal(out.market_assumed.code, 'US');
});

// A PRODUCT NAMED BY ITS SIGNATURE IN `product_group_id`, end to end: the fetch builds offers.resolve's
// `product` from product_id only, so before this a group-only call reached the backend with no product at all.
// Made-up ids.
const DOOR_SIG = `sig_${'5e1f0a2b'.repeat(4)}`;

test('a signature in product_group_id reaches offers.resolve as product.product_id, normalised; a group id does not reach it', async () => {
  for (const groupArg of [DOOR_SIG, ` ${DOOR_SIG.toUpperCase()}\n`]) {
    const { out, upstream } = await callGetOffers({ product_group_id: groupArg, market: 'US' }, [GBP, USD]);
    assert.ok(upstream, 'the tool reached offers.resolve');
    assert.deepEqual(upstream.payload.product, { product_id: DOOR_SIG }, JSON.stringify(groupArg));
    assert.equal(upstream.payload.market, 'US');
    assert.deepEqual(currencies(out), ['USD']);
    assert.deepEqual(out.subject, { kind: 'product', id: DOOR_SIG });
    assert.equal(out.metadata.product_group_id, DOOR_SIG);
  }
  const { out, upstream } = await callGetOffers({ product_group_id: `sig_${'5e1f0a2b'.repeat(3)}`, market: 'US' }, [USD]);
  assert.equal(upstream, null, 'no offers.resolve call for a group id');
  assert.equal(out.metadata.reason, 'product_group_id_not_product_id');
  assert.deepEqual(out.signals, []);
});
