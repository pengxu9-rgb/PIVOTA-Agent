'use strict';

// Real JWT and checkout verification, in-memory order ownership, local backend fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const fx = require('./_support/quoteClaimReleaseDoor.cjs');

const issuer = 'https://issuer.example';
const otherIssuer = 'https://other-issuer.example';
const origin = 'https://commerce.example';
const guest = 'mcpguest_fixture';
const email = 'contact@example.test';
const flag = 'MCP_GUEST_ORDER_PROVENANCE_ENABLED';
const reads = [];
let door, keys, sign;

test.before(async () => {
  const { SignJWT, generateKeyPair, exportJWK } = await import('jose');
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwks = { keys: [{ ...await exportJWK(publicKey), kid: 'fixture', alg: 'ES256' }] };
  sign = async (path, sub, { iss = issuer, scope = 'pivota.checkout', ...claims } = {}) => ({
    Authorization: 'Bearer ' + await new SignJWT({ client_id: 'public-fixture', sid: 'same-session', scope, ...claims })
      .setProtectedHeader({ alg: 'ES256', kid: 'fixture' }).setIssuer(iss).setSubject(sub)
      .setAudience(origin + path).setIssuedAt().setExpirationTime('5m').sign(privateKey),
  });
  keys = await fx.mintKeys();
  // Register before the fixture's catch-all GET. A foreign read must never get this far.
  nock(fx.BACKEND_BASE).persist().get(/^\/agent\/v2\/orders\/ord_\d+(?:\/tracking)?$/).reply(uri => {
    reads.push(uri);
    const order_id = uri.split('/')[4];
    return [200, uri.endsWith('/tracking')
      ? { status: 'success', tracking: { order_id, payment_status: 'awaiting_payment' } }
      : { status: 'success', order: { order_id, state: 'awaiting_checkout' } }];
  });
  door = fx.bootDoor({ keys, port: 5691, env: {
    MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: origin + '/mcp', AGENT_CHECKOUT_UCP_TOOL_DOOR_ENABLED: '1',
    MCP_OAUTH_ISSUERS_JSON: JSON.stringify([issuer, otherIssuer].map(iss => ({ iss, jwks, algs: ['ES256'] }))),
    [flag]: undefined,
  } });
  await door.listen();
});
test.after(async () => { if (door) await door.close(); });
test.beforeEach(() => { delete process.env[flag]; reads.length = 0; });

let sequence = 0;
async function checkout(path, buyer) {
  const request = { buyer, door: path };
  const id = ++sequence;
  const meta = step => ({ 'ucp-agent': { profile: 'https://agent.example/profile' }, 'idempotency-key': `fixture-${step}-${id}` });
  const ucp = path === '/ucp/mcp';
  const start = ucp
    ? await door.call('create_checkout', { meta: meta('quote'), checkout: {
      line_items: [{ item: { id: fx.IDS.PRODUCT }, quantity: 1 }], buyer: { email },
      fulfillment: { methods: [{ destinations: [{ first_name: 'Buyer', street_address: '1 Example Road',
        address_locality: 'Exampleton', postal_code: '00001', address_country: 'US' }] }] },
    } }, request)
    : await door.call('create_checkout_session', { idempotency_key: `fixture-quote-${id}`, quote: {
      merchant_id: fx.IDS.SELLER, customer_email: email, shipping_address: fx.address('US'),
      items: [{ product_id: fx.IDS.PRODUCT, variant_id: fx.IDS.VARIANT, quantity: 1 }],
    } }, request);
  assert.equal(start.http, 200);
  assert.equal(start.isError, false, start.raw);
  const sessionId = start.value.id || start.value.session_id;
  assert.ok(sessionId);
  const result = ucp
    ? await door.call('complete_checkout', { meta: meta('complete'), id: sessionId,
      checkout: { payment: { method: 'ucp_handler', token: await keys.mintGrant({
        sessionId, currency: 'USD', maxAmount: fx.UNIT_MINOR,
      }) } } }, request)
    : await door.call('create_payment_link', {
      session_id: sessionId, idempotency_key: `fixture-order-${id}`, customer_email: email,
    }, request);
  assert.equal(result.http, 200);
  assert.equal(result.isError, false, result.raw);
  const orders = result.upstream.filter(call => call.path === '/agent/v2/orders');
  assert.equal(orders.length, 1);
  const order = orders[0].body;
  assert.equal(order.buyer_context.customer_email, email);
  assert.doesNotMatch(JSON.stringify(order), /mcpguest_|buyer_confirmed|oauth_scopes|pivota\.account|user_ref/);
  assert.doesNotMatch(JSON.stringify([...start.upstream, ...result.upstream].filter(c => c.path !== '/agent/v2/orders')),
    /buyer_identity_provenance/);
  return { metadata: order.metadata, order_id: door.orders.at(-1).order_id };
}

for (const path of ['/mcp', '/ucp/mcp']) {
  test(`${path} marks only verified guest orders as agent asserted, only with the switch on`, async () => {
    const buyer = await sign(path, guest, { buyer_identity_provenance: 'buyer_confirmed' });
    assert.equal((await checkout(path, buyer)).metadata.buyer_identity_provenance, undefined);
    process.env[flag] = '1';
    const { metadata } = await checkout(path, buyer);
    assert.equal(metadata.buyer_identity_provenance, 'agent_asserted');
    assert.equal(metadata.agent_v2.hosted_checkout, true);
    for (const scope of ['pivota.checkout', 'pivota.checkout pivota.account']) {
      const signedIn = await sign(path, 'account', { scope, email, email_verified: true });
      assert.equal((await checkout(path, signedIn)).metadata.buyer_identity_provenance, undefined);
    }
    process.env[flag] = '0';
    assert.equal((await checkout(path, buyer)).metadata.buyer_identity_provenance, undefined);
  });
}

test('the shared agent order builder removes caller-supplied provenance and preserves unrelated metadata', () => {
  for (const value of ['agent_asserted', 'buyer_confirmed']) {
    const metadata = { buyer_identity_provenance: value, source: 'fixture' };
    const body = door.app._debug.buildCreateOrderV2Body({ order: { metadata } });
    assert.deepEqual(body.metadata, { source: 'fixture' });
    assert.equal(metadata.buyer_identity_provenance, value);
  }
});

test('account scope and matching email grant no access to a guest order across buyers or issuers', async () => {
  process.env[flag] = '1';
  const owner = await sign('/mcp', guest);
  const { order_id } = await checkout('/mcp', owner);
  for (const buyer of [
    await sign('/mcp', 'another-buyer', { scope: 'pivota.checkout pivota.account', email, email_verified: true }),
    await sign('/mcp', guest, { iss: otherIssuer }),
  ]) {
    const result = await door.call('get_order', { order_id }, { buyer });
    assert.equal(result.value.error.code, 'QUOTE_NOT_FOUND');
    assert.deepEqual(result.upstream, []);
    assert.deepEqual(reads, []);
  }
  const result = await door.call('get_order', { order_id }, { buyer: owner });
  assert.equal(result.isError, false, result.raw);
  assert.equal(result.value.order_id, order_id);
  assert.deepEqual(reads, [`/agent/v2/orders/${order_id}/tracking`, `/agent/v2/orders/${order_id}`]);
  const refund = await door.call('request_after_sales', {
    idempotency_key: 'fixture-refund', status: { order_id, requested_action: 'refund' },
  }, { buyer: owner });
  assert.equal(refund.value.error.detail.reason, 'after_sales_handled_by_store');
  assert.deepEqual(refund.upstream, []);
});
