'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..');
const AGENT_A = 'agent_0123456789abcdef';
const AGENT_B = 'agent_fedcba9876543210';

async function loadModules() {
  const [slim, nameSearch, partnerAnswer, primaryDecision, commerce, remote, ucpArgs, ucpShaper, validation] = await Promise.all([
    import('../mcp-server/src/partnerSlimToolSurface.js'),
    import('../mcp-server/src/partnerNameSearchSurface.js'),
    import('../mcp-server/src/partnerSearchAnswer.js'),
    import('../mcp-server/src/catalogPrimaryDecision.js'),
    import('../mcp-server/src/commerceToolSurface.js'),
    import('../mcp-server/src/remoteMcpAdapter.js'),
    import('../mcp-server/src/ucpArgumentAdapter.js'),
    import('../mcp-server/src/ucpResponseShaper.js'),
    import('../mcp-server/src/toolValidationError.js'),
  ]);
  return { slim, nameSearch, partnerAnswer, primaryDecision, commerce, remote, ucpArgs, ucpShaper, validation };
}

function stripDescriptionsForSchemaComparison(tool) {
  const clone = structuredClone(tool);
  delete clone.description;
  if (clone.inputSchema && clone.inputSchema.properties) {
    for (const prop of Object.values(clone.inputSchema.properties)) {
      if (prop && typeof prop === 'object') delete prop.description;
    }
  }
  return clone;
}

test('partnerSlimToolSurface defaults off, preserves reference identity, and delegates callTool', async () => {
  const { slim, commerce } = await loadModules();
  slim.resetSlimToolSurfaceAllowlistsForTest();

  const innerCalls = [];
  const base = commerce.createCommerceToolSurface({ execute: async () => ({ ok: true }) }, { cache: false });
  const spySurface = {
    get tools() { return base.tools; },
    async callTool(...args) {
      innerCalls.push(args);
      return { passed: true, tool: args[0] };
    },
  };
  const env = {};
  const wrapped = slim.partnerSlimToolSurface(spySurface, {
    env,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    isSynthetic: () => false,
  });

  assert.equal(wrapped.tools, base.tools);
  assert.ok(wrapped.tools.some((t) => t.name === 'create_payment_link'));

  const res = await wrapped.callTool('create_payment_link', { session_id: 's1' }, { agent_id: AGENT_A });
  assert.deepEqual(res, { passed: true, tool: 'create_payment_link' });
  assert.equal(innerCalls.length, 1);
});

test('partnerSlimToolSurface enforces enrollment rules, warns once on invalid entries, and stays off for synthetic/degraded callers', async () => {
  const { slim } = await loadModules();
  slim.resetSlimToolSurfaceAllowlistsForTest();

  const warnings = [];
  const log = { warn: (fields, msg) => warnings.push({ fields, msg }) };
  const sampleTools = [{ name: 'search_catalog', description: 'A very long description. '.repeat(20), inputSchema: { type: 'object', properties: {} } }];
  const inner = { get tools() { return sampleTools; }, async callTool(name) { return { name }; } };

  let env = { PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS: `not_an_agent, ${AGENT_A}` };
  let ctx = { auth_mode: 'api_key', agent_id: AGENT_A };
  let synthetic = false;

  const wrapped = slim.partnerSlimToolSurface(inner, {
    env: () => env,
    invokeContext: () => ctx,
    isSynthetic: () => synthetic,
    log,
  });

  // Invalid entry ignored, valid agent enrolled; warning fires once per distinct raw value.
  assert.notEqual(wrapped.tools, sampleTools);
  assert.notEqual(wrapped.tools, sampleTools);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].fields.ignored, 1);
  assert.equal(warnings[0].fields.kept, 1);

  // Unlisted agent stays off even if sessionContext spoofs an enrolled id.
  ctx = { auth_mode: 'api_key', agent_id: AGENT_B };
  assert.equal(wrapped.tools, sampleTools);
  assert.equal(
    slim.slimToolSurfaceEnabled({
      env,
      invokeContext: () => ctx,
      sessionContext: { agent_id: AGENT_A },
      isSynthetic: () => false,
    }),
    false,
  );

  // Synthetic flag and ctx.synthetic and ctx.auth_degraded stay off even under wildcard '*'.
  env = { PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS: '*' };
  ctx = { auth_mode: 'api_key', agent_id: AGENT_A };
  synthetic = true;
  assert.equal(wrapped.tools, sampleTools);

  synthetic = false;
  ctx = { auth_mode: 'api_key', agent_id: AGENT_A, synthetic: true };
  assert.equal(wrapped.tools, sampleTools);

  ctx = { auth_mode: 'api_key', agent_id: AGENT_A, auth_degraded: true };
  assert.equal(wrapped.tools, sampleTools);

  ctx = { auth_mode: 'api_key', agent_id: AGENT_A, auth_replayed: true };
  assert.equal(wrapped.tools, sampleTools);

  ctx = { auth_mode: 'api_key', agent_id: AGENT_A, ambiguous_credentials: true };
  assert.equal(wrapped.tools, sampleTools);

  ctx = { auth_mode: 'api_key', agent_id: AGENT_A };
  assert.notEqual(wrapped.tools, sampleTools);

  // mcp_oauth requires verified ctx.auth_mode when ctx is present; rejects mismatched sessionContext.
  env = { PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS: 'mcp_oauth' };
  ctx = { auth_mode: 'mcp_oauth' };
  assert.notEqual(wrapped.tools, sampleTools);

  ctx = { auth_mode: 'api_key', agent_id: AGENT_B };
  assert.equal(
    slim.slimToolSurfaceEnabled({
      env,
      invokeContext: () => ctx,
      sessionContext: { identity_source: 'mcp_oauth' },
      isSynthetic: () => false,
    }),
    false,
  );
  assert.equal(
    slim.slimToolSurfaceEnabled({
      env,
      invokeContext: () => null,
      sessionContext: { identity_source: 'mcp_oauth' },
      isSynthetic: () => false,
    }),
    true,
  );
});

test('partnerSlimToolSurface compacts the real createCommerceToolSurface list by >=35%, preserves schema/annotations, removes create_payment_link, and does not mutate shared objects', async () => {
  const { slim, commerce, remote, validation } = await loadModules();
  slim.resetSlimToolSurfaceAllowlistsForTest();

  const innerCalls = [];
  const base = commerce.createCommerceToolSurface({ execute: async () => ({ ok: true }) }, { cache: false });
  const rawToolsSnapshot = structuredClone(base.tools);

  const spySurface = {
    get tools() { return base.tools; },
    async callTool(...args) {
      innerCalls.push(args);
      return { ok: true, tool: args[0] };
    },
  };
  const env = { PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS: AGENT_A };
  const wrapped = slim.partnerSlimToolSurface(spySurface, {
    env,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    isSynthetic: () => false,
  });

  const adapter = remote.createRemoteMcpAdapter(wrapped, {
    allowUnauthenticated: false,
    authenticate: async () => ({ ok: true, sessionContext: { agent_id: AGENT_A } }),
  });

  const listRes = await adapter.handleJsonRpc({
    headers: { authorization: 'Bearer test' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  const slimTools = listRes.body.result.tools;

  // Original shared tool objects remain completely untouched.
  assert.deepEqual(base.tools, rawToolsSnapshot);

  // Legacy create_payment_link removed while every other tool remains intact.
  const expectedNames = rawToolsSnapshot.map((t) => t.name).filter((n) => n !== 'create_payment_link');
  assert.deepEqual(slimTools.map((t) => t.name), expectedNames);

  // Schema structure, annotations, types, required, enums, patterns, and bounds are preserved identically.
  const rawByName = new Map(rawToolsSnapshot.map((t) => [t.name, t]));
  for (const slimTool of slimTools) {
    assert.deepEqual(
      stripDescriptionsForSchemaComparison(slimTool),
      stripDescriptionsForSchemaComparison(rawByName.get(slimTool.name)),
      `schema/annotations changed for ${slimTool.name}`,
    );
  }

  // Deterministic output across repeated reads.
  assert.deepEqual(wrapped.tools, slimTools);

  // Significant character reduction (>=35%) on JSON wire payload.
  const beforeLen = JSON.stringify(rawToolsSnapshot).length;
  const afterLen = JSON.stringify(slimTools).length;
  const reduction = (beforeLen - afterLen) / beforeLen;
  assert.ok(
    reduction >= 0.35,
    `expected >=35% reduction on tools/list, got ${(reduction * 100).toFixed(1)}% (${beforeLen} -> ${afterLen})`,
  );

  // Calling disabled create_payment_link fails closed with ToolValidationError without reaching inner surface.
  await assert.rejects(
    wrapped.callTool('create_payment_link', { session_id: 's1' }, { agent_id: AGENT_A }),
    (err) => err instanceof validation.ToolValidationError && err.code === 'OPERATION_NOT_ALLOWED',
  );
  assert.equal(innerCalls.length, 0);

  // Other tools still delegate through cleanly.
  const searchRes = await wrapped.callTool('search_catalog', { query: 'serum' }, { agent_id: AGENT_A });
  assert.deepEqual(searchRes, { ok: true, tool: 'search_catalog' });
  assert.equal(innerCalls.length, 1);
});

test('partnerSlimToolSurface preserves flag-driven description cues and compacts extra tools deterministically', async () => {
  const { slim } = await loadModules();

  const rec = slim.slimToolDefinition({
    name: 'recommend_products',
    description: `${'Verbose recommendation guidance. '.repeat(25)} For an explicit ingredient exclusion, pass constraints.avoid.`,
    inputSchema: {
      type: 'object',
      properties: {
        constraints: {
          type: 'object',
          description: `${'Constraints details. '.repeat(15)} explicit ingredient exclusion avoid[]`,
        },
      },
    },
  });
  assert.ok(rec.description.includes('constraints.avoid'));
  assert.ok(rec.inputSchema.properties.constraints.description.includes('avoid[]'));

  const offers = slim.slimToolDefinition({
    name: 'get_offers',
    description: `${'Offer prose. '.repeat(35)} variant_id live_read gtin product_url`,
    inputSchema: { type: 'object', properties: {} },
  });
  assert.ok(offers.description.includes('variant_id'));
  assert.ok(offers.description.includes('live_read'));
  assert.ok(offers.description.includes('gtin'));

  const customDesc = [
    'Prepare a storefront purchase by verifying the chosen variant live from the store.',
    'Returns a verified purchase preview without charging anything or opening a checkout session.',
    'This extra trailing sentence adds redundant prose explaining internal retry notes and diagnostics that should be compacted away cleanly.',
  ].join(' ');
  const custom = slim.slimToolDefinition({
    name: 'prepare_purchase',
    description: customDesc,
    inputSchema: {
      type: 'object',
      required: ['product_url'],
      properties: {
        product_url: {
          type: 'string',
          pattern: '^https://',
          description: 'Exact merchant product page URL. Must be a public HTTPS URL from the store with no credentials or local hostnames anywhere.',
        },
      },
    },
  });
  assert.ok(custom.description.length < customDesc.length);
  assert.equal(custom.inputSchema.properties.product_url.pattern, '^https://');
  assert.deepEqual(custom.inputSchema.required, ['product_url']);
});

test('/mcp layering: partnerSearchAnswerSurface stays outermost over partnerSlimToolSurface and partnerNameSearchSurface', async () => {
  const { slim, nameSearch, partnerAnswer } = await loadModules();
  slim.resetSlimToolSurfaceAllowlistsForTest();
  nameSearch.resetNameSearchAllowlistsForTest();

  const innerAnswer = {
    status: 'success',
    success: true,
    products: [],
    metadata: { route_health: { internal: true } },
  };
  const baseSurface = {
    tools: [{ name: 'search_catalog', description: 'Search catalog.', inputSchema: { type: 'object', properties: {} } }],
    async callTool() { return innerAnswer; },
  };

  let env = {};
  const ctx = { auth_mode: 'api_key', agent_id: AGENT_A };
  const hugeRows = Array.from({ length: 60 }, (_, i) => ({
    product_id: `prod_${i}`,
    title: `Hydrating Sunscreen ${i}`,
    price: 25 + i,
    currency: 'USD',
    destination_url: `https://shop.example/products/sunscreen-${i}?utm_campaign=${'x'.repeat(900)}`,
  }));

  const withNameSearch = nameSearch.partnerNameSearchSurface(baseSurface, {
    env: () => env,
    invokeContext: () => ctx,
    isSynthetic: () => false,
    searchByName: async () => ({
      status: 'success',
      success: true,
      products: hugeRows,
      total: hugeRows.length,
      page: 1,
      page_size: hugeRows.length,
      has_more: false,
      metadata: {
        route_health: { internal_leak: true },
        name_search: { engine: 'catalog_name_search_v1', reason: 'ok' },
      },
    }),
  });
  const withSlim = slim.partnerSlimToolSurface(withNameSearch, {
    env: () => env,
    invokeContext: () => ctx,
    isSynthetic: () => false,
  });
  const outermost = partnerAnswer.partnerSearchAnswerSurface(withSlim, { env });

  // Default off: pass-through from nameSearch, then partnerSearchAnswer strips internal metadata.
  const offRes = await outermost.callTool('search_catalog', { query: 'sunscreen', market: 'US' }, { agent_id: AGENT_A });
  assert.deepEqual(offRes.products, []);
  assert.equal(offRes.metadata.route_health, undefined);
  assert.equal(offRes.metadata.name_search, undefined);

  // Enrolled in primary name search + short answers: outermost allowlist and 50,000-char cap apply.
  env = {
    NAME_SEARCH_PRIMARY_AGENT_IDS: AGENT_A,
    PARTNER_SHORT_ANSWERS_AGENT_IDS: AGENT_A,
  };
  const enrolledOutermost = partnerAnswer.partnerSearchAnswerSurface(withSlim, { env });
  const onRes = await enrolledOutermost.callTool('search_catalog', { query: 'sunscreen', market: 'US' }, { agent_id: AGENT_A });
  assert.equal(onRes.metadata.route_health, undefined);
  assert.equal(onRes.metadata.name_search, undefined);
  assert.ok(JSON.stringify(onRes, null, 2).length <= partnerAnswer.ANSWER_MAX_CHARS);
  assert.equal(onRes.products_truncated, true);
  assert.ok(onRes.products.length > 0 && onRes.products.length < hugeRows.length);
});

test('/ucp/mcp name-search bridge translates UCP args, protects shop-scoped and supplement responses, and shapes output to UCP contract', async () => {
  const { nameSearch, primaryDecision, ucpArgs, ucpShaper } = await loadModules();
  nameSearch.resetNameSearchAllowlistsForTest();

  const capturedParams = [];
  let innerResult = {
    ucp: { version: ucpShaper.UCP_RESPONSE_VERSION, status: 'success' },
    products: [],
    pagination: { has_next_page: false },
  };
  const federated = {
    tools: [{ name: 'search_catalog' }],
    async callTool() { return innerResult; },
  };

  let env = {};
  const ctx = { auth_mode: 'api_key', agent_id: AGENT_A };
  const makeBridge = (searchImpl) => ({
    get tools() { return federated.tools; },
    async callTool(toolName, toolArgs, ...rest) {
      if (toolName !== 'search_catalog') return federated.callTool(toolName, toolArgs, ...rest);
      const mode = nameSearch.nameSearchModeFor({ env, invokeContext: () => ctx, isSynthetic: () => false });
      if (mode === 'off') return federated.callTool(toolName, toolArgs, ...rest);
      const ucpFilters = toolArgs?.catalog?.filters;
      if (
        ucpFilters !== undefined &&
        (!ucpFilters || typeof ucpFilters !== 'object' || Array.isArray(ucpFilters) ||
          Object.keys(ucpFilters).some((k) => k !== 'price' && k !== 'available'))
      ) {
        return federated.callTool(toolName, toolArgs, ...rest);
      }
      let nativeArgs = null;
      try {
        nativeArgs = ucpArgs.ucpToNativeToolArgs({ id: 'search_catalog' }, toolArgs);
      } catch {
        nativeArgs = null;
      }
      if (!nativeArgs) return federated.callTool(toolName, toolArgs, ...rest);
      let capturedNative = null;
      const innerBridge = {
        get tools() { return federated.tools; },
        callTool: (_n, _a, ...innerRest) => federated.callTool(toolName, toolArgs, ...innerRest),
      };
      const withNameSearch = nameSearch.partnerNameSearchSurface(innerBridge, {
        env,
        invokeContext: () => ctx,
        isSynthetic: () => false,
        searchByName: async (params) => {
          capturedParams.push(params);
          const nativeRes = await searchImpl(params);
          capturedNative = nativeRes;
          return nativeRes;
        },
      });
      const result = await withNameSearch.callTool(toolName, nativeArgs, ...rest);
      if (!result?.metadata?.name_search) return result;
      const nativeAnswer = capturedNative && typeof capturedNative === 'object' ? capturedNative : result;
      const shaped = ucpShaper.shapeUcpSearchResponse(nativeAnswer, {
        params: { payload: { search: nativeArgs } },
        ucpArgs: toolArgs,
      });
      if (nativeAnswer.status === 'error' || nativeAnswer.success === false) {
        return { ...shaped, ucp: { ...shaped.ucp, status: 'error' } };
      }
      return shaped;
    },
  });

  const bridge = makeBridge(async (params) => ({
    status: 'success',
    success: true,
    products: [{ product_id: 'sig_001', title: `${params.query} Pro`, price: 24.5, currency: 'USD' }],
    total: 1,
    page: 1,
    page_size: 1,
    has_more: false,
    metadata: { name_search: { engine: 'catalog_name_search_v1', reason: 'ok' } },
  }));

  const ucpSearchArgs = {
    meta: {},
    catalog: {
      query: 'Sunscreen',
      context: { address_country: 'US', currency: 'USD' },
      pagination: { limit: 10 },
      filters: { price: { min: 1000, max: 3000 }, available: true },
    },
  };

  // Off: exact same object reference returned.
  assert.equal(await bridge.callTool('search_catalog', ucpSearchArgs), innerResult);
  assert.equal(capturedParams.length, 0);

  // empty_fallback preserves non-empty shopify_catalog_results.
  env = { NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS: AGENT_A };
  innerResult = {
    ucp: { version: ucpShaper.UCP_RESPONSE_VERSION, status: 'success' },
    products: [],
    shopify_catalog_results: [{ title: 'Shopify Match' }],
    pagination: { has_next_page: false },
  };
  assert.equal(await bridge.callTool('search_catalog', ucpSearchArgs), innerResult);
  assert.equal(capturedParams.length, 0);

  // Unadmitted copied UCP envelope (missing carryPrimaryDecision) stays vetoed.
  innerResult = {
    ucp: { version: ucpShaper.UCP_RESPONSE_VERSION, status: 'success' },
    products: [],
    pagination: { has_next_page: false },
  };
  assert.equal(await bridge.callTool('search_catalog', ucpSearchArgs), innerResult);
  assert.equal(capturedParams.length, 0);

  // empty_fallback with carryPrimaryDecision-admitted empty UCP response runs name search with converted major-unit prices and emits exact UCP shape.
  innerResult = primaryDecision.carryPrimaryDecision(
    { status: 'success', success: true, products: [] },
    {
      ucp: { version: ucpShaper.UCP_RESPONSE_VERSION, status: 'success' },
      products: [],
      pagination: { has_next_page: false },
    },
  );
  const fbRes = await bridge.callTool('search_catalog', ucpSearchArgs);
  assert.equal(capturedParams.length, 1);
  assert.deepEqual(capturedParams[0], {
    query: 'Sunscreen',
    market: 'US',
    page: undefined,
    page_size: 10,
    price_min: 10,
    price_max: 30,
    in_stock_only: true,
    merchant_id: undefined,
  });
  assert.equal(fbRes.ucp.version, ucpShaper.UCP_RESPONSE_VERSION);
  assert.equal(fbRes.ucp.status, 'success');
  assert.equal(fbRes.products.length, 1);
  assert.equal(fbRes.products[0].id, 'sig_001');
  assert.deepEqual(fbRes.products[0].price_range.min, { amount: 2450, currency: 'USD' });
  assert.equal(fbRes.pagination.has_next_page, false);
  assert.equal(fbRes.metadata, undefined);
  assert.equal(fbRes.status, undefined);
  assert.equal(fbRes.success, undefined);

  // Shop-scoped UCP call stays on federatedCatalogSurface even under primary mode.
  env = { NAME_SEARCH_PRIMARY_AGENT_IDS: AGENT_A };
  const shopScoped = {
    meta: {},
    catalog: {
      query: 'Sunscreen',
      context: { address_country: 'US' },
      filters: { shops: ['shop.example'] },
    },
  };
  assert.equal(await bridge.callTool('search_catalog', shopScoped), innerResult);
  assert.equal(capturedParams.length, 1);

  // Category-scoped and malformed UCP calls also stay on federatedCatalogSurface under primary mode.
  const categoryScoped = {
    meta: {},
    catalog: {
      query: 'Sunscreen',
      context: { address_country: 'US' },
      filters: { categories: ['skincare'] },
    },
  };
  assert.equal(await bridge.callTool('search_catalog', categoryScoped), innerResult);
  assert.equal(capturedParams.length, 1);

  assert.equal(await bridge.callTool('search_catalog', { bad: true }), innerResult);
  assert.equal(capturedParams.length, 1);

  // Primary error/degraded result projects ucp.status = 'error'.
  const errBridge = makeBridge(async () => { throw new Error('db down'); });
  const errRes = await errBridge.callTool('search_catalog', ucpSearchArgs);
  assert.equal(errRes.ucp.status, 'error');
  assert.deepEqual(errRes.products, []);
  assert.equal(errRes.pagination.has_next_page, false);
});

test('src/server.js mounts partnerNameSearchSurface and partnerSlimToolSurface in the required layers', () => {
  const server = fs.readFileSync(path.join(REPO_ROOT, 'src', 'server.js'), 'utf8');

  const mcpStart = server.indexOf('async function getCommerceRemoteMcpAdapter()');
  const mcpEnd = server.indexOf('async function getCommerceConfirmationActionHandler()');
  assert.ok(mcpStart > 0 && mcpEnd > mcpStart);
  const mcpBlock = server.slice(mcpStart, mcpEnd);

  assert.ok(mcpBlock.includes("import('../mcp-server/src/partnerNameSearchSurface.js')"));
  assert.ok(mcpBlock.includes("import('../mcp-server/src/partnerSlimToolSurface.js')"));
  assert.ok(mcpBlock.includes('const withNameSearch = partnerNameSearchSurface(federated, {'));
  assert.ok(mcpBlock.includes('invokeContext: getInvokeAuthContext,'));
  assert.ok(mcpBlock.includes('isSynthetic: isSyntheticCall,'));
  assert.ok(mcpBlock.includes('const withSlimTools = partnerSlimToolSurface(withNameSearch, {'));
  assert.ok(mcpBlock.includes('const native = recommendServicesSurface(partnerSearchAnswerSurface(withSlimTools), {'));
  assert.ok(mcpBlock.includes('return createRemoteMcpAdapter(native, {'));

  const ucpStart = server.indexOf('async function getCommerceUcpMcpAdapter()');
  const ucpEnd = server.indexOf('async function getCommerceCanonicalExecutor()');
  assert.ok(ucpStart > 0 && ucpEnd > ucpStart);
  const ucpBlock = server.slice(ucpStart, ucpEnd);

  assert.ok(ucpBlock.includes("import('../mcp-server/src/partnerNameSearchSurface.js')"));
  assert.ok(ucpBlock.includes("import('../mcp-server/src/ucpArgumentAdapter.js')"));
  assert.ok(ucpBlock.includes("import('../mcp-server/src/ucpResponseShaper.js')"));
  assert.ok(ucpBlock.includes('partnerNameSearchSurface(innerBridge, {'));
  assert.ok(ucpBlock.includes('invokeContext: getInvokeAuthContext,'));
  assert.ok(ucpBlock.includes('isSynthetic: isSyntheticCall,'));
  assert.ok(ucpBlock.includes('shapeUcpSearchResponse(nativeAnswer, {'));
  assert.ok(ucpBlock.includes("k !== 'price' && k !== 'available'"));
  assert.ok(ucpBlock.includes('createRemoteMcpAdapter(ucpNameSearchSurface, {'));
});
