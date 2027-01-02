// End-to-end: boot the real app with the MCP OAuth front door enabled and drive POST /mcp with
// an OAuth access token and NO commerce API key — the exact path a native frontier MCP client uses.
const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

describe('MCP OAuth front door (/mcp keyless via OAuth)', () => {
  const ORIGINAL_ENV = { ...process.env };
  const RESOURCE = 'https://agent.test.local/mcp';
  const ISS = 'https://as.test.local';
  let app;
  let issuersJson;
  let signToken;

  before(async () => {
    const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const pub = await exportJWK(publicKey);
    pub.kid = 'k1';
    pub.alg = 'ES256';
    issuersJson = JSON.stringify([{ iss: ISS, jwks: { keys: [pub] }, algs: ['ES256'] }]);
    signToken = async (claims = {}, { aud = RESOURCE, iss = ISS } = {}) =>
      new SignJWT({ ...claims })
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setIssuer(iss)
        .setAudience(aud)
        .setSubject(claims.sub || 'user-oauth')
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey);
  });

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      NODE_ENV: 'test',
      AGENT_CHECKOUT_STRICT: '1',
      AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1',
      PIVOTA_API_BASE: 'http://localhost:8080',
      PIVOTA_API_KEY: 'test-token',
      CONFIRMATION_SECRET: 'strict-confirmation-secret-0123456789',
      PAYMENT_WEBHOOK_SECRET: 'strict-webhook-secret-0123456789',
      MCP_OAUTH_ENABLED: '1',
      MCP_OAUTH_RESOURCE: RESOURCE,
      MCP_OAUTH_AUTHORIZATION_SERVERS: ISS,
      MCP_OAUTH_ISSUERS_JSON: issuersJson,
    };
    delete require.cache[require.resolve('../../src/server')];
    app = require('../../src/server');
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete require.cache[require.resolve('../../src/server')];
  });

  it('serves RFC 9728 protected-resource metadata', async () => {
    const res = await request(app)
      .get('/.well-known/oauth-protected-resource')
      .set('host', 'agent.test.local');
    assert.equal(res.status, 200);
    assert.equal(res.body.resource, RESOURCE);
    assert.deepEqual(res.body.authorization_servers, [ISS]);
    assert.deepEqual(res.body.bearer_methods_supported, ['header']);
  });

  it('challenges an unauthenticated /mcp with WWW-Authenticate (no api key, no token)', async () => {
    const res = await request(app)
      .post('/mcp')
      .set('host', 'agent.test.local')
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(res.status, 401);
    assert.match(res.headers['www-authenticate'] || '', /^Bearer /);
    assert.match(res.headers['www-authenticate'] || '', /resource_metadata=/);
  });

  it('accepts a valid OAuth access token with NO api key (keyless connect)', async () => {
    const token = await signToken({ sub: 'user-oauth', acp_session_id: 'acp_oauth_1' });
    const res = await request(app)
      .post('/mcp')
      .set('host', 'agent.test.local')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(res.status, 200);
    assert.ok(res.body && (res.body.result || res.body.jsonrpc), 'expected a JSON-RPC result');
  });

  it('lists the commerce tools over the keyless OAuth channel', async () => {
    const token = await signToken({ sub: 'user-oauth', acp_session_id: 'acp_oauth_2' });
    const res = await request(app)
      .post('/mcp')
      .set('host', 'agent.test.local')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(res.status, 200);
    const tools = (res.body.result && res.body.result.tools) || [];
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('create_checkout_session'), `tools missing create_checkout_session: ${names}`);
  });

  it('keeps vault, refund and after-sales actions unavailable for both checkout and account grants', async t => {
    Object.assign(process.env, {
      AGENT_CHECKOUT_UCP_TOOL_DOOR_ENABLED: '1', HOST_COMMERCE_MCP_ENABLED: '1',
      MCP_OAUTH_SCOPES: 'pivota.checkout pivota.account',
    });
    // Observe the real gateway sessions immediately before dispatch, including any
    // projection by the purchase adapter. Keep the real verifier and handlers.
    const bridge = require('../../src/services/mcpPurchaseIdentity');
    const host = require('../../src/hostCommerceAccess');
    const { withPurchaseIdentity } = bridge;
    const { contextFor } = host;
    let session;
    t.mock.method(bridge, 'withPurchaseIdentity', (context, dispatch) =>
      withPurchaseIdentity(context, verified => { session = verified; return dispatch(verified); }));
    t.mock.method(host, 'contextFor', outcome => (session = contextFor(outcome)));
    const inventories = {
      '/mcp': [
        'cancel_checkout_session', 'complete_checkout_session', 'create_checkout_session', 'create_payment_link',
        'get_alternatives', 'get_checkout_session', 'get_intel', 'get_offers', 'get_order', 'get_product',
        'recommend_products', 'search_catalog', 'update_checkout_session',
      ],
      '/ucp/mcp': [
        'complete_checkout', 'create_checkout', 'get_alternatives', 'get_checkout', 'get_intel', 'get_offers',
        'get_product', 'search_catalog', 'update_checkout',
      ],
      '/commerce/mcp': [
        'compare_offers', 'get_checkout', 'get_live_offer', 'get_order_status', 'prepare_checkout', 'search_products',
      ],
    };
    for (const [path, inventory] of Object.entries(inventories)) {
      for (const grant of [
        { sub: 'mcpguest_fixture', scope: 'pivota.checkout' },
        { sub: 'buyer', scope: 'pivota.checkout' },
        { sub: 'buyer', scope: 'pivota.checkout pivota.account' },
        { sub: 'buyer', scp: ['pivota.checkout', 'pivota.account'] },
      ]) {
        const token = await signToken({ ...grant, client_id: 'fixture', sid: 'same-session' },
          { aud: new URL(path, RESOURCE).href });
        const rpc = async (method, params) => {
          session = undefined;
          const res = await request(app).post(path)
            .set('Accept', 'application/json, text/event-stream').auth(token, { type: 'bearer' })
            .send({ jsonrpc: '2.0', id: 1, method, params }).expect(200);
          assert.equal(session.identity_source, 'mcp_oauth');
          assert.deepEqual(session.oauth_scopes, grant.scp || grant.scope.split(' '));
          assert.ok(Object.isFrozen(session.oauth_scopes));
          assert.doesNotMatch(res.text, /oauth_scopes|mcpguest_fixture/);
          return res.body;
        };
        const menu = await rpc('tools/list', {});
        assert.deepEqual(menu.result.tools.map(tool => tool.name).sort(), inventory, path);
        for (const name of ['request_after_sales', 'exchange_payment_token', 'open_binding_page', 'request_refund']) {
          const body = await rpc('tools/call', { name, arguments: {
            idempotency_key: 'fixture-request', status: { order_id: 'ORD_FIXTURE', requested_action: 'refund' },
          } });
          if (path === '/commerce/mcp') {
            assert.equal(body.error.code, -32602);
            continue;
          }
          assert.equal(body.result.isError, true);
          const { error } = JSON.parse(body.result.content[0].text);
          if (name === 'request_after_sales' && path === '/mcp') {
            assert.equal(error.code, 'OPERATION_NOT_ALLOWED');
            assert.equal(error.detail.reason, 'after_sales_handled_by_store');
          } else {
            assert.equal(error.code, 'UNKNOWN_TOOL');
          }
        }
      }
    }
  });

  it('keeps the private AgenPaz card-page tool off the shared commerce endpoint', async () => {
    // Existing installations may still have the former Accounts pilot's flags.
    const issuer = 'https://api.pivota.cc';
    const audience = 'https://commerce.mcp.pivota.cc/mcp';
    const buyer = 'u_retired_pilot_fixture';
    Object.assign(process.env, {
      BUYER_CARD_ENROLLMENT_ENABLED: 'true',
      BUYER_CARD_ENROLLMENT_UNTIL: String(Math.floor(Date.now() / 1000) + 600),
      BUYER_CARD_ENROLLMENT_USER_SHA256: require('node:crypto').createHash('sha256').update(buyer).digest('hex'),
      AGENPAS_ENABLED: '1', AGENPAS_PUBLIC_BASE_URL: 'https://pay.agenpaz.com',
      MCP_OAUTH_RESOURCE: audience, MCP_OAUTH_AUTHORIZATION_SERVERS: issuer,
      MCP_OAUTH_ISSUERS_JSON: JSON.stringify([{ ...JSON.parse(issuersJson)[0], iss: issuer }]),
    });
    const token = await signToken({ sub: buyer, scope: 'pivota.checkout' }, { iss: issuer, aud: audience });
    const rpc = (method, params) => request(app).post('/mcp')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 1, method, params });
    const menu = await rpc('tools/list', {});
    assert.equal(menu.status, 200);
    assert.ok(!menu.body.result.tools.some(tool => tool.name === 'open_binding_page'));
    const attempt = await rpc('tools/call', {
      name: 'open_binding_page', arguments: { customer_email: 'buyer@example.test' },
    });
    assert.equal(attempt.status, 200);
    assert.equal(attempt.body.result.isError, true);
    assert.match(attempt.body.result.content[0].text, /UNKNOWN_TOOL/);
    assert.doesNotMatch(JSON.stringify(attempt.body), /buyer@example|buyer_url/);
    const page = await request(app).get('/agenpas/card-setup').set('Host', 'pay.agenpaz.com');
    assert.equal(page.status, 404);
  });

  it('rejects an access token minted for a different resource (aud)', async () => {
    const token = await signToken({ sub: 'user-oauth' }, { aud: 'https://elsewhere.example/mcp' });
    const res = await request(app)
      .post('/mcp')
      .set('host', 'agent.test.local')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(res.status, 401);
    assert.match(res.headers['www-authenticate'] || '', /error="invalid_token"/);
  });
});
