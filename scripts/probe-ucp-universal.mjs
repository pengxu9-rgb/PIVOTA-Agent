// Standalone discovery, never imported by the server or by the checkout example.
import { pathToFileURL } from 'node:url';
import {
  CATALOG_ENDPOINT,
  CATALOG_USER_AGENT,
  createShopifyCatalogTokenProvider,
} from '../mcp-server/src/shopifyCatalogAttribution.js';

const profiles = {
  catalog: 'https://ucp.pivota.cc/.well-known/ucp-agent-catalog-draft',
  reference: 'https://shopify.dev/ucp/agent-profiles/draft/valid-with-capabilities.json',
};

async function readJson(response) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error('oversize');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) return JSON.parse(body);
  const events = body
    .split(/\r?\n\r?\n/)
    .map((block) =>
      block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .join('\n'),
    )
    .filter(Boolean);
  if (events.length !== 1) throw new Error('ambiguous stream');
  return JSON.parse(events[0]);
}

async function list(profile, bearer, fetchImpl) {
  const cursors = new Set();
  let cursor, checkout;
  try {
    for (let id = 1; id <= 8; id++) {
      const response = await fetchImpl(CATALOG_ENDPOINT, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: {
          authorization: 'Bearer ' + bearer,
          'user-agent': CATALOG_USER_AGENT,
          'ucp-agent': 'profile="' + profile + '"',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/list',
          params: { cursor, arguments: { meta: { 'ucp-agent': { profile } } } },
        }),
      });
      if (response.status === 401 || response.status === 403) return 'access_refused';
      if (response.status !== 200) return 'inconclusive';
      const rpc = await readJson(response);
      const result = rpc?.result;
      if (
        rpc?.jsonrpc !== '2.0' ||
        rpc.id !== id ||
        rpc.error ||
        result?.isError ||
        result?.ucp?.status === 'error' ||
        result?.structuredContent?.ucp?.status === 'error' ||
        !Array.isArray(result?.tools)
      )
        return 'inconclusive';
      for (const tool of result.tools) {
        if (typeof tool?.name !== 'string' || !tool.name) return 'inconclusive';
        if (tool.name !== 'create_checkout') continue;
        if (checkout) return 'inconclusive';
        checkout = tool;
      }
      cursor = result.nextCursor;
      if (cursor == null) {
        if (!checkout) return 'not_advertised';
        const ids = checkout.inputSchema?.properties?.cart_ids;
        return ids?.type === 'array' && ids.items?.type === 'string' ? 'schema_advertised' : 'schema_unverified';
      }
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) return 'inconclusive';
      cursors.add(cursor);
    }
  } catch {
    /* A response or exception may contain credentials. */
  }
  return 'inconclusive';
}

export async function probe(env, fetchImpl) {
  if (!env.SHOPIFY_CATALOG_CLIENT_ID?.trim() || !env.SHOPIFY_CATALOG_CLIENT_SECRET?.trim()) {
    return { authentication: 'missing_credentials' };
  }
  const provider = createShopifyCatalogTokenProvider({
    env,
    fetchImpl: async (url, options) => {
      const response = await fetchImpl(url, options);
      return { status: response.status, json: () => readJson(response) };
    },
  });
  const bearer = await provider.bearer(3500);
  if (!bearer) return { authentication: 'token_unavailable' };
  return {
    authentication: 'token_received',
    catalog: await list(profiles.catalog, bearer, fetchImpl),
    reference: await list(profiles.reference, bearer, fetchImpl),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await probe(process.env, globalThis.fetch).catch(() => ({ authentication: 'inconclusive' }));
  console.log(JSON.stringify(result));
  const complete = ['schema_advertised', 'not_advertised'];
  process.exitCode =
    complete.includes(result.catalog) && complete.includes(result.reference)
      ? result.reference === 'schema_advertised'
        ? 0
        : 1
      : 2;
}
