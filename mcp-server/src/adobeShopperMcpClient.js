// Outbound guest client. The caller owns authorization and supplies a trusted
// store binding. No HTTP request, product record, or MCP tool can select a tenant.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const DISCOVERY = ['product_search', 'product_data', 'product_variants'];
const GUEST_CART = ['add_to_cart', 'get_cart', 'remove_from_cart'];
const CHECKOUT_PREPARATION = [
  'set_guest_email', 'set_shipping_address', 'get_available_shipping_methods',
  'set_shipping_method', 'set_billing_address', 'get_available_payment_methods',
];

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function required(value) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[^\x20-\x7e]/.test(value)) {
    fail('ADOBE_SCOPE_INVALID');
  }
  return value;
}

function httpsUrl(value) {
  let url;
  try { url = new URL(required(value)); } catch { fail('ADOBE_SCOPE_INVALID'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) {
    fail('ADOBE_SCOPE_INVALID');
  }
  return url;
}

function connection(binding) {
  const endpoint = httpsUrl(binding.endpoint);
  const headers = {
    'X-Environment-Id': required(binding.environmentId),
    'X-Website-Code': required(binding.websiteCode),
    'X-Store-Code': required(binding.storeCode),
    'X-Store-View-Code': required(binding.storeViewCode),
  };
  if (binding.deployment === 'saas') {
    if (!/^[a-z0-9-]+-sandbox\.api\.commerce\.adobe\.com$/.test(endpoint.hostname)
        || !/^[A-Za-z0-9_-]+$/.test(binding.environmentId)
        || endpoint.pathname !== '/' + binding.environmentId + '/storefront/mcp') {
      fail('ADOBE_SANDBOX_ENDPOINT_REQUIRED');
    }
  } else {
    if (endpoint.href !== 'https://commerce-storefront-sandbox.adobe.io/mcp') {
      fail('ADOBE_SANDBOX_ENDPOINT_REQUIRED');
    }
    if (binding.deployment === 'optimizer') {
      headers['X-View-Id'] = required(binding.viewId);
    } else if (binding.deployment === 'paas') {
      headers['X-Api-Key'] = required(binding.publicConnectorKey);
      headers['X-Magento-Admin-Endpoint'] = httpsUrl(binding.graphqlEndpoint).href;
    } else {
      fail('ADOBE_DEPLOYMENT_UNSUPPORTED');
    }
  }
  return { endpoint, headers };
}

/**
 * Each returned client owns a single tenant/store-view and shopper session.
 * resolveBinding must load merchant-approved sandbox configuration by both IDs.
 * Tool arguments match the inputSchema from this session's tools/list response.
 */
export async function connectAdobeShopperMcp({ merchantId, storeId, resolveBinding, env = process.env, fetchImpl = fetch }) {
  if (env.ADOBE_SHOPPER_MCP_SANDBOX !== '1') fail('ADOBE_MCP_DISABLED');
  required(merchantId);
  required(storeId);
  const binding = await resolveBinding(merchantId, storeId);
  if (!binding || binding.merchantId !== merchantId || binding.storeId !== storeId
      || binding.environment !== 'sandbox' || binding.sandboxAuthorized !== true) {
    fail('ADOBE_SCOPE_UNAUTHORIZED');
  }
  const { endpoint, headers } = connection(binding);
  const allowed = new Set(DISCOVERY);
  if (binding.deployment !== 'optimizer' && binding.guestCartAuthorized === true) {
    GUEST_CART.forEach(name => allowed.add(name));
    if (env.ADOBE_SHOPPER_MCP_CHECKOUT_PREPARATION === '1' && binding.checkoutPreparationAuthorized === true) {
      CHECKOUT_PREPARATION.forEach(name => allowed.add(name));
    }
  }

  const client = new Client({ name: 'pivota-shopper', version: '1.0.0' });
  let listChanged = false;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { listChanged = true; });
  const options = { timeout: 10_000 };
  const transport = new StreamableHTTPClientTransport(endpoint, {
    // Also bound the initialized notification, which has no JSON-RPC response timer.
    fetch: (url, init) => fetchImpl(url, init.method === 'POST'
      ? { ...init, signal: AbortSignal.any([init.signal, AbortSignal.timeout(options.timeout)]) }
      : init),
    requestInit: { headers, redirect: 'error', credentials: 'omit', cache: 'no-store' },
  });
  const ajv = new Ajv({ ownProperties: true, strict: false, addUsedSchema: false });
  addFormats(ajv);
  const catalog = new Map();
  try {
    await client.connect(transport, options);
    const seen = new Set();
    let cursor;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, options);
      for (const { name, inputSchema, outputSchema, execution } of page.tools) {
        if (!allowed.has(name) || execution?.taskSupport === 'required') continue;
        if (catalog.has(name)) throw new Error('duplicate tool');
        catalog.set(name, {
          inputSchema,
          validate: ajv.compile(inputSchema),
          // The SDK's output-validator cache covers the last page of tools.
          validateOutput: outputSchema ? ajv.compile(outputSchema) : null,
        });
      }
      cursor = page.nextCursor;
      if (cursor && (seen.has(cursor) || seen.size >= 64)) throw new Error('invalid pagination');
      seen.add(cursor);
    } while (cursor);
  } catch {
    await client.close();
    fail('ADOBE_MCP_DISCOVERY_FAILED');
  }

  let closed = false;
  function requireCurrentSession() {
    if (closed) fail('ADOBE_MCP_CLOSED');
    if (listChanged) fail('ADOBE_TOOL_LIST_CHANGED');
  }
  return {
    listTools() {
      requireCurrentSession();
      return [...catalog].map(([name, { inputSchema }]) => ({ name, inputSchema: structuredClone(inputSchema) }));
    },
    async callTool(name, input) {
      requireCurrentSession();
      const entry = catalog.get(name);
      if (!entry) fail('ADOBE_TOOL_UNAVAILABLE');
      if (!entry.validate(input)) fail('ADOBE_TOOL_ARGUMENTS_INVALID');
      let result;
      try {
        result = await client.callTool({ name, arguments: input }, undefined, options);
      } catch {
        // An ambiguous mutation may already have been applied. The caller can
        // reconcile with get_cart. Never retry a mutation or echo remote text.
        fail('ADOBE_TOOL_RESULT_UNKNOWN');
      }
      if (result.isError) fail('ADOBE_TOOL_ERROR');
      if (entry.validateOutput && !entry.validateOutput(result.structuredContent)) fail('ADOBE_TOOL_RESULT_UNKNOWN');
      return result;
    },
    async close() {
      if (!closed) {
        closed = true;
        await client.close();
      }
    },
  };
}
