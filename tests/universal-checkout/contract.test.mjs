import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProfile, prepare } from './contract.mjs';
import profiles from '../../src/services/ucpBuyerAgentProfile.js';

function carts(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: 'gid://shopify/Cart/mock' + i + '?key=placeholder',
    host: 'fixture' + i + '.myshopify.com',
    shopId: 'shop' + i,
    currency: 'USD',
  }));
}
const session = 'https://shop.app/checkouts/fixture?key=fake%2Fexample';
function response(error) {
  return {
    jsonrpc: '2.0',
    id: 1,
    result: {
      structuredContent: {
        ucp: { version: 'draft', status: error ? 'error' : 'success' },
        continue_url: error ? undefined : session,
        carts: carts(2).map(({ id, host }) => ({
          id,
          continue_url: 'https://' + host + '/cart/c/fake?key=fixture',
        })),
        messages: error ? [{ type: 'error', code: error }] : [],
      },
    },
  };
}

test('isolated profile, no payment handler, original discovery unaffected', () => {
  const original = profiles.buildUcpCatalogDraftProfile();
  const { ucp, agent } = buildProfile();
  assert.equal(agent.completes_payment, false);
  assert.deepEqual(ucp.payment_handlers, {});
  assert.equal(ucp.capabilities['dev.shopify.shopping.universal_checkout'][0].version, 'draft');
  assert.deepEqual(profiles.buildUcpCatalogDraftProfile(), original);
  assert.ok(!original.ucp.capabilities['dev.shopify.shopping.universal_checkout']);
});

test('one through fifteen distinct merchant carts, opaque IDs preserved in mock request', () => {
  for (let i = 1; i <= 15; i++) {
    const input = carts(i);
    const { params } = prepare(input).requestFixture();
    assert.equal(params.name, 'create_checkout');
    assert.equal(params.arguments.meta['ucp-agent'].profile, buildProfile().ucp.profile_url);
    assert.deepEqual(
      params.arguments.cart_ids,
      input.map((c) => c.id),
    );
  }
  for (const input of [
    [],
    carts(16),
    null,
    [null],
    ...[
      { currency: 'CAD' },
      { id: carts(1)[0].id },
      { host: carts(1)[0].host },
      { shopId: 'shop0' },
      { id: 'placeholder' },
      { host: 'other.example' },
    ].map((change) => [carts(2)[0], { ...carts(2)[1], ...change }]),
  ]) {
    assert.throws(() => prepare(input), /^Error: invalid_cart/);
  }
});

test('only opaque buyer session is sent to the wallet, in original shop order', () => {
  const answer = response();
  answer.result.structuredContent.carts.reverse();
  let present;
  const result = prepare(carts(2)).present(answer, {
    showWallet: (...args) => {
      present = args;
    },
  });
  assert.deepEqual(present, [session, ['shop0', 'shop1']]);
  assert.equal(result, 'buyer_review');
});

test('recoverable errors give buyer-only per-shop links, with no retry', () => {
  for (const code of ['checkout_timeout', 'currency_mismatch']) {
    let shown;
    const result = prepare(carts(2)).present(response(code), {
      showStores: (links) => {
        shown = links;
      },
    });
    assert.equal(result, 'separate');
    assert.equal(shown.size, 2);
    assert.equal(shown.get('shop1').url, 'https://fixture1.myshopify.com/cart/c/fake?key=fixture');
  }
});

test('rejection, stale, mismatched, missing, duplicate or hostile links fail closed', () => {
  for (const mutate of [
    (p, rpc) => {
      rpc.error = {};
    },
    (p, rpc) => {
      rpc.result.isError = true;
    },
    (p, rpc) => {
      rpc.id = 2;
    },
    (p) => {
      p.ucp.status = 'pending';
    },
    (p) => {
      p.messages.push({ type: 'error', code: 'checkout_timeout' });
    },
    (p) => {
      p.continue_url = 'https://shop.app@other.example/';
    },
    (p) => {
      p.continue_url = 'javascript:alert(1)';
    },
    (p) => {
      delete p.continue_url;
    },
    (p) => p.carts.pop(),
    (p) => {
      p.carts[1].id = p.carts[0].id;
    },
    (p) => {
      p.carts[1].continue_url = p.carts[0].continue_url;
    },
    (p) => {
      p.carts[0].id += 'wrong';
    },
  ]) {
    const rpc = response();
    mutate(rpc.result.structuredContent, rpc);
    assert.equal(prepare(carts(2)).present(rpc, {}), 'unavailable');
  }
  assert.equal(prepare(carts(2)).present(response('cart_unavailable'), {}), 'unavailable');
});
