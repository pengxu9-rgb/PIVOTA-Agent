// Offline contract only. No HTTP transport, runtime route or dependency on payment credentials.
import profiles from '../../src/services/ucpBuyerAgentProfile.js';

const profile = 'https://agent.example/.well-known/ucp-agent-universal-draft';
const universal = 'dev.shopify.shopping.universal_checkout';

export function buildProfile() {
  const { services } = profiles.buildUcpCatalogDraftProfile().ucp;
  return {
    ucp: {
      version: 'draft',
      services,
      payment_handlers: {},
      capabilities: {
        'dev.ucp.shopping.cart': [
          {
            version: 'draft',
            spec: 'https://ucp.dev/draft/specification/cart',
            schema: 'https://ucp.dev/schemas/shopping/cart.json',
          },
        ],
        'dev.ucp.shopping.checkout': [{ version: 'draft' }],
        [universal]: [
          {
            version: 'draft',
            schema: 'https://shopify.dev/ucp/schemas/draft/shopify_shopping_universal_checkout.json',
          },
        ],
      },
      profile_url: profile,
    },
    agent: {
      name: 'Pivota',
      role: 'buyer_agent',
      completes_payment: false,
      is_payment_processor: false,
      description: 'The buyer reviews and pays in Shop Pay.',
    },
  };
}

// The caller supplies trusted merchant domains and shop IDs from the same buyer's cart records.
// Never serialize these records, the mock wire request or a session URL for diagnostics.
export function prepare(carts) {
  if (!Array.isArray(carts) || carts.length < 1 || carts.length > 15) throw new Error('invalid_cart_count');
  const expected = new Map();
  const shops = new Set();
  const hosts = new Set();
  for (const cart of carts) {
    const { id, shopId, host, currency } = cart ?? {};
    if (
      typeof id !== 'string' ||
      !/^gid:\/\/shopify\/Cart\/[^?#\s/]+\?key=[^#&\s]+(?:&[^#\s]+)?$/.test(id) ||
      typeof shopId !== 'string' ||
      !shopId.trim() ||
      shopId !== shopId.trim() ||
      typeof host !== 'string' ||
      !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(host) ||
      typeof currency !== 'string' ||
      !/^[A-Z]{3}$/.test(currency) ||
      currency !== carts[0].currency ||
      expected.has(id) ||
      shops.has(shopId) ||
      hosts.has(host)
    )
      throw new Error('invalid_cart_set');
    expected.set(id, { host, shopId });
    shops.add(shopId);
    hosts.add(host);
  }

  return {
    requestFixture() {
      return {
        jsonrpc: '2.0',
        method: 'tools/call',
        id: 1,
        params: {
          name: 'create_checkout',
          arguments: { meta: { 'ucp-agent': { profile } }, cart_ids: [...expected.keys()] },
        },
      };
    },
    // Only the buyer presentation callbacks receive links. No automatic retry, even on timeout.
    present(rpc, { showWallet, showStores }) {
      const payload = rpc?.result?.structuredContent;
      if (
        rpc?.jsonrpc !== '2.0' ||
        rpc.id !== 1 ||
        rpc.error ||
        rpc.result?.isError ||
        payload?.ucp?.version !== 'draft' ||
        !Array.isArray(payload.carts) ||
        payload.carts.length !== expected.size
      )
        return 'unavailable';
      const links = new Map();
      for (const row of payload.carts) {
        const merchant = expected.get(row?.id);
        if (!merchant || links.has(merchant.shopId) || !safeLink(row.continue_url, merchant.host)) {
          return 'unavailable';
        }
        links.set(merchant.shopId, { host: merchant.host, url: row.continue_url });
      }
      if (
        payload.ucp.status === 'success' &&
        safeLink(payload.continue_url, 'shop.app') &&
        Array.isArray(payload.messages ?? []) &&
        !(payload.messages ?? []).some((m) => m?.type === 'error' || m?.code === 'checkout_timeout')
      ) {
        showWallet(payload.continue_url, [...shops]);
        return 'buyer_review';
      }
      if (
        payload.ucp.status === 'error' &&
        payload.continue_url == null &&
        Array.isArray(payload.messages) &&
        payload.messages.length &&
        payload.messages.every((m) => ['currency_mismatch', 'checkout_timeout'].includes(m?.code))
      ) {
        showStores(links);
        return 'separate';
      }
      return 'unavailable';
    },
  };
}

// Match only the fixed origin boundary. Never rewrite or extract data from an opaque URL.
function safeLink(value, host) {
  return (
    typeof value === 'string' &&
    value.startsWith('https://' + host + '/') &&
    value.length > host.length + 9 &&
    !/[\s\\\x00-\x1f\x7f]/.test(value)
  );
}
