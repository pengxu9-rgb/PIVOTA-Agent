const { test } = require('node:test');
const assert = require('node:assert/strict');
const gateway = 'https://gateway.staging.example';
const issuer = 'https://identity.staging.example';
const resource = gateway + '/commerce/mcp';
const metadata = gateway + '/.well-known/oauth-protected-resource/commerce/mcp';
const inventory = new Map([
  [metadata, { resource, authorization_servers: [issuer], scopes_supported: ['pivota.checkout'] }],
  [issuer + '/.well-known/oauth-authorization-server', {
    issuer, jwks_uri: issuer + '/.well-known/jwks.json',
    registration_endpoint: issuer + '/oauth/register', token_endpoint: issuer + '/oauth/token',
    authorization_endpoint: issuer + '/oauth/authorize', scopes_supported: ['pivota.checkout'],
    grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
  }],
  [issuer + '/.well-known/jwks.json', { keys: [{ kid: 'fixture-key', alg: 'RS256', kty: 'RSA', n: 'fixture', e: 'AQAB' }] }],
]);

async function run({ docs = inventory, challenge = metadata, authStatus = 401 } = {}) {
  const { checkHostCommerceStaging } = await import('../scripts/check-host-commerce-staging.mjs');
  const paths = [];
  const report = await checkHostCommerceStaging(gateway, issuer, async (url, options) => {
    paths.push(url);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization, undefined);
    if (options.method === 'POST') {
      assert.equal(url, resource);
      assert.equal(JSON.parse(options.body).method, 'initialize');
      return new Response(null, { status: authStatus, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="' + challenge + '"' } });
    }
    assert.ok(url === metadata || url.startsWith(issuer + '/.well-known/'));
    return docs.has(url) ? Response.json(docs.get(url)) : new Response(null, { status: 404 });
  });
  return { report, paths };
}

test('all discovery dependencies agree with the two pinned staging origins', async () => {
  const { report, paths } = await run();
  assert.equal(report.discovery_ready, true);
  assert.equal(paths.length, 4);
});

test('mismatched metadata, challenge and JWKS cannot trigger a read on another origin', async () => {
  const docs = new Map(inventory);
  docs.set(metadata, { ...docs.get(metadata), resource: 'https://commerce.mcp.pivota.cc/mcp', authorization_servers: ['https://api.pivota.cc'] });
  const asUrl = issuer + '/.well-known/oauth-authorization-server';
  docs.set(asUrl, { ...docs.get(asUrl), jwks_uri: 'https://api.pivota.cc/.well-known/jwks.json' });
  const { report, paths } = await run({ docs, challenge: 'https://elsewhere.example/metadata' });
  assert.equal(report.discovery_ready, false);
  assert.equal(report.checks.filter(c => !c.pass).length, 4);
  assert.ok(paths.every(url => !url.includes('pivota.cc')));
  assert.equal(paths.length, 3);
});

test('an unpublished connector fails while independently reachable issuer metadata is reported', async () => {
  const docs = new Map(inventory);
  docs.delete(metadata);
  const { report } = await run({ docs, authStatus: 404 });
  assert.equal(report.discovery_ready, false);
  assert.deepEqual(report.checks.filter(c => !c.pass).map(c => c.http_status), [404, 404]);
  assert.equal(report.checks.at(-1).pass, true);
});

test('invalid runtime arguments and known production service identities fail before a network read', async () => {
  const { checkHostCommerceStaging } = await import('../scripts/check-host-commerce-staging.mjs');
  for (const bad of ['http://staging.example', 'https://api.pivota.cc', 'https://identity.example/?token=test']) {
    await assert.rejects(checkHostCommerceStaging(gateway, bad, () => assert.fail('network read')));
  }
});
