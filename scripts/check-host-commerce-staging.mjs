// Anonymous, read-only preflight for Pivota's staging OAuth issuer and commerce resource.
// The two explicit origins keep a misconfigured discovery document from directing a request to production.
import { pathToFileURL } from 'node:url';

const scope = 'pivota.checkout';
const checkoutPath = '/commerce/mcp';
const metadataPath = '/.well-known/oauth-protected-resource' + checkoutPath;
const knownProductionHosts = new Set(['api.pivota.cc', 'commerce.mcp.pivota.cc', 'mcp.pivota.cc', 'pivota-agent-production.up.railway.app']);

function stagingOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/' || knownProductionHosts.has(url.hostname)) {
    throw new Error('Supply the bare HTTPS origins of the authorized staging gateway and issuer.');
  }
  return url.origin;
}

export async function checkHostCommerceStaging(gateway, issuer, fetchImpl = fetch) {
  gateway = stagingOrigin(gateway);
  issuer = stagingOrigin(issuer);
  const resource = gateway + checkoutPath;
  const metadata = gateway + metadataPath;
  const checks = [];
  const record = (check, pass, status) => checks.push({ check, pass, ...(status ? { http_status: status } : {}) });
  async function request(url, options = {}) {
    // No registration, credential, redirect follow, tool call, or merchant request.
    try {
      return await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(10000), ...options });
    } catch {
      return null;
    }
  }
  async function document(url, label) {
    const res = await request(url, { headers: { Accept: 'application/json' } });
    let doc = null;
    if (res?.status === 200) {
      try {
        const body = await res.json();
        if (body && typeof body === 'object' && !Array.isArray(body)) doc = body;
      } catch { /* Invalid or truncated metadata. */ }
    }
    record(label, Boolean(doc), res?.status);
    return doc;
  }

  const doc = await document(metadata, 'Public host commerce metadata');
  if (doc) {
    record('Exact host commerce resource audience', doc.resource === resource);
    record('Only the intended staging issuer is advertised',
      Array.isArray(doc.authorization_servers) && doc.authorization_servers.length === 1 && doc.authorization_servers[0] === issuer);
    record('Checkout scope advertised by resource', Array.isArray(doc.scopes_supported) && doc.scopes_supported.includes(scope));
  }
  const handshake = await request(resource, { method: 'POST',
    headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'pivota-staging-preflight', version: '1' },
    } }),
  });
  const challenge = handshake?.headers.get('www-authenticate') || '';
  record('Anonymous MCP initialization challenges for the exact staging metadata', handshake?.status === 401 &&
    /^Bearer\s/i.test(challenge) && /(?:^|[\s,])resource_metadata="([^"]+)"/i.exec(challenge)?.[1] === metadata, handshake?.status);
  await handshake?.body?.cancel();

  // Always probe the explicitly supplied issuer, even if the resource is absent or advertises another issuer.
  const as = await document(issuer + '/.well-known/oauth-authorization-server', 'Public staging authorization-server metadata');
  if (as) {
    record('Staging issuer identity', as.issuer === issuer);
    record('Staging consent, token and DCR endpoints', as.authorization_endpoint === issuer + '/oauth/authorize' &&
      as.token_endpoint === issuer + '/oauth/token' && as.registration_endpoint === issuer + '/oauth/register');
    record('PKCE S256, authorization code, refresh and checkout scope',
      Array.isArray(as.code_challenge_methods_supported) && as.code_challenge_methods_supported.includes('S256') &&
      ['authorization_code', 'refresh_token'].every(g => Array.isArray(as.grant_types_supported) && as.grant_types_supported.includes(g)) &&
      Array.isArray(as.scopes_supported) && as.scopes_supported.includes(scope));
    const pinnedJwks = issuer + '/.well-known/jwks.json';
    record('Pinned staging JWKS endpoint', as.jwks_uri === pinnedJwks);
    if (as.jwks_uri === pinnedJwks && as.issuer === issuer) {
      const jwks = await document(pinnedJwks, 'Public staging JWKS');
      if (jwks) record('Issuer publishes an RS256 verification key', Array.isArray(jwks.keys) && jwks.keys.some(
        k => k?.kty === 'RSA' && k.alg === 'RS256' && typeof k.n === 'string' && Boolean(k.n) &&
          typeof k.e === 'string' && Boolean(k.e) && !k.d && Boolean(k.kid)));
    }
  }
  return { gateway, issuer, discovery_ready: checks.every(c => c.pass), checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 4) {
    console.error('Usage: node scripts/check-host-commerce-staging.mjs STAGING_GATEWAY_ORIGIN STAGING_ISSUER_ORIGIN');
    process.exitCode = 2;
  } else {
    try {
      const report = await checkHostCommerceStaging(process.argv[2], process.argv[3]);
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.discovery_ready ? 0 : 1;
    } catch {
      console.error('Both arguments must be authorized staging HTTPS origins.');
      process.exitCode = 2;
    }
  }
}
