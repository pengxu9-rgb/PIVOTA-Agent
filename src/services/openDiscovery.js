'use strict';

const express = require('express');
const { createHash } = require('node:crypto');
const { createOpenDiscoveryLimits, ipKey } = require('../guardrails/openDiscoveryLimits');
const { observeOpenDiscovery } = require('../observability/discoveryMetrics');
const { createTokenBucketLimiter } = require('./publicReadRateLimit');
const { settings, identify, RESOURCE, PUBLIC, DIRECTORY, METADATA, SCOPE } = require('./openDiscoveryIdentity');
const { inventory, plan, project } = require('./openDiscoveryTools');

const versions = ['2025-03-26', '2025-06-18', '2025-11-25'];
const core = () => import('../../safety-kernel/src/identity/mcpOAuthResourceServer.js');
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const available = () => process.env.MCP_OPEN_DISCOVERY_ENABLED === '1';
const validId = id => Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 128);
const sendError = (res, status, error) => res.status(status).json({ error });

function createOpenDiscovery({ clientIp, publicEnabled, logger, limits = createOpenDiscoveryLimits(), catalog } = {}) {
  // These local valves protect authentication and the shared counters themselves.
  // They cannot authorize a read if the shared admission store is unavailable.
  const front = createTokenBucketLimiter({ capacity: 40, refillPerSecond: 10 });
  const total = createTokenBucketLimiter({ capacity: 100, refillPerSecond: 40 });
  let reader = catalog;
  function read(request) {
    // When disabled, no database modules or catalog projections are initialized here.
    reader ??= require('./openDiscoveryCatalog').createOpenDiscoveryCatalog({
      queryWithBudget: (...args) => require('../db').queryWithBudget(...args),
    });
    return reader(request);
  }

  function observe(ctx, outcome) {
    try {
      const elapsed = Math.max(0, Date.now() - ctx.start);
      const labels = observeOpenDiscovery(ctx.tier, ctx.tool, outcome, elapsed);
      const client = ctx.clientId && createHash('sha256').update(ctx.clientId).digest('hex').slice(0, 16);
      // No raw URL, buyer, headers, query, product data, or caller-selected names.
      logger?.info({ event: 'open_discovery', ...labels, latency_ms: elapsed,
        ...(client ? { client_hash: client } : {}) }, 'open discovery outcome');
    } catch { /* Monitoring cannot change an access decision. */ }
  }

  async function guard(req, res, tier, next) {
    const ctx = { tier, start: Date.now(), tool: 'protocol', result: 'unavailable' };
    let slot;
    try {
      const ip = clientIp(req);
      const rpc = req.body;
      if (rpc?.method === 'tools/call') ctx.tool = rpc.params?.name;
      if (ctx.tool === 'search_catalog') res.set('Cache-Control', 'private, no-store');
      if (!front.allow(ipKey(ip)) || !total.allow('all')) {
        ctx.result = 'local_pressure';
        res.set('Retry-After', '2');
        return sendError(res, 429, 'rate_limited');
      }
      const signed = tier === 'registered';
      const principal = await identify(req, res.locals.discovery, signed);
      if (!principal) {
        ctx.result = 'unauthorized';
        if (signed) {
          const { buildWwwAuthenticate } = await core();
          res.set('WWW-Authenticate', buildWwwAuthenticate({
            resourceMetadataUrl: res.locals.discovery.origin + METADATA,
            ...(req.headers.authorization ? { error: 'invalid_token' } : {}),
          }) + ', scope="' + SCOPE + '"');
        }
        return sendError(res, 401, 'unauthorized');
      }
      ctx.clientId = principal.clientId;
      // Preserve authentication and local abuse limits, reject unsafe
      // input before shared admission, and don't reflect an arbitrary ID.
      if (ctx.tool === 'search_catalog' &&
          !plan(inventory(signed).find(t => t.name === ctx.tool), rpc.params.arguments)) {
        ctx.result = 'invalid';
        return res.json({ jsonrpc: '2.0', id: null, error: { code: -32602, message: 'Invalid discovery arguments' } });
      }
      slot = await limits.admit({ ip, ...principal, tool: ctx.tool });
      if (!slot.ok) {
        ctx.result = slot.reason;
        res.set('Retry-After', String(slot.retryAfterSec));
        return sendError(res, slot.status, slot.status === 429 ? 'rate_limited' : 'discovery_unavailable');
      }
      await next(ctx);
    } catch {
      ctx.result = 'unavailable';
      if (!res.headersSent) {
        res.set('Retry-After', '2');
        sendError(res, 503, 'discovery_unavailable');
      }
    } finally {
      // Retain capacity through the actual work even if the client disconnects.
      observe(ctx, ctx.result);
      if (slot?.ok) {
        let released = false;
        try { released = await slot.release(); } catch { /* orphan lease expires */ }
        if (!released) observe(ctx, 'release_failed');
      }
    }
  }

  function observePublicAlias(req, res) {
    if (!available()) return;
    const ctx = { tier: 'legacy', tool: req.body?.params?.name || 'protocol', start: Date.now() };
    res.locals.openDiscoveryAlias = ctx;
    res.once('finish', () => observe(ctx, ctx.result ||
      (res.statusCode === 429 ? 'caller_rate' : res.statusCode >= 500 ? 'unavailable'
        : res.statusCode < 400 ? 'ok' : 'denied')));
  }

  async function dispatch(req, res, ctx) {
    const rpc = req.body;
    const reply = body => res.json({ jsonrpc: '2.0', id: validId(rpc?.id) ? rpc.id : null, ...body });
    const reject = (code, message, decision = 'invalid') => {
      ctx.result = decision;
      return reply({ error: { code, message } });
    };
    const initNote = rpc?.method === 'notifications/initialized' && !Object.hasOwn(rpc, 'id');
    if (!record(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string' ||
        (!initNote && !validId(rpc.id)) || (rpc.params !== undefined && !record(rpc.params))) {
      return reject(-32600, 'Invalid request');
    }
    ctx.result = 'ok';
    if (initNote) return res.status(202).end();
    if (rpc.method === 'ping') return reply({ result: {} });
    const list = inventory(ctx.tier === 'registered');
    let value;
    if (rpc.method === 'tools/call') {
      const selected = list.find(t => t.name === rpc.params?.name);
      if (!selected) return reject(-32602, 'Unknown discovery tool', 'denied');
      const request = plan(selected, rpc.params.arguments);
      if (!request) return reject(-32602, 'Invalid discovery arguments');
      try {
        const rows = await read(request);
        value = project(rows, request);
        if (!rows.length) ctx.result = 'empty';
      } catch (err) {
        ctx.result = ['57014', 'DB_BUDGET_ACQUIRE_TIMEOUT', 'DB_BUDGET_QUERY_TIMEOUT'].includes(err?.code)
          ? 'catalog_timeout' : 'catalog_error';
        return reply({ result: { isError: true,
          content: [{ type: 'text', text: 'Catalog temporarily unavailable. No product result was established.' }],
          structuredContent: { error_code: 'CATALOG_UNAVAILABLE', retriable: true } } });
      }
    } else if (!['initialize', 'tools/list'].includes(rpc.method)) {
      return reject(-32601, 'Method not found', 'denied');
    }

    // Reuse MCP negotiation, response formatting and sandbox marks, with no
    // commerce executor, buyer context or source adapters reachable here.
    const { createRemoteMcpAdapter } = await import('../../mcp-server/src/remoteMcpAdapter.js');
    const adapter = createRemoteMcpAdapter({ tools: list, callTool: async () => value }, {
      allowUnauthenticated: true, resolveSessionContext: () => ({}),
      supportedProtocolVersions: versions, protocolVersion: '2025-06-18',
      serverInfo: { name: 'pivota-discovery', version: '1.0.0' },
      formatResult: answer => ({
        content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer,
      }),
    });
    const out = await adapter.handleJsonRpc({ body: rpc });
    if (out.body?.result?.isError || out.body?.error) ctx.result = 'catalog_error';
    return res.status(out.status).json(out.body);
  }

  function mount(app) {
    function gate(req, res, next) {
      const cfg = settings();
      const signed = req.path.toLowerCase().replace(/\/+$/, '') === RESOURCE;
      // This isolated parser runs before the general middleware. Include
      // refusals, challenges and invalid JSON in the same header policy.
      res.set({
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        'Strict-Transport-Security': 'max-age=31536000', 'Referrer-Policy': 'no-referrer',
      });
      if (!cfg || req.headers.host?.toLowerCase() !== cfg.host ||
          (!signed && req.path.toLowerCase().replace(/\/+$/, '') === PUBLIC && !publicEnabled())) {
        return sendError(res, 404, 'not_found');
      }
      if (req.headers.origin !== undefined && req.headers.origin !== cfg.origin) return sendError(res, 403, 'forbidden');
      if (req.originalUrl.includes('?')) return sendError(res, 400, 'query_parameters_not_supported');
      res.locals.discovery = cfg;
      next();
    }
    app.get(DIRECTORY, gate, (_req, res) => {
      const c = res.locals.discovery;
      res.json({ name: 'Pivota Discovery', ...(publicEnabled() ? { anonymous_endpoint: c.origin + PUBLIC } : {}),
        resource: c.resource, resource_metadata: c.origin + METADATA, authorization_server: c.issuer,
        registration_endpoint: c.base + '/oauth/discovery/register', scope: SCOPE,
        grant_types: ['authorization_code', 'refresh_token'], code_challenge_methods: ['S256'], purchasing: false });
    });
    app.get(METADATA, gate, async (_req, res) => {
      const c = res.locals.discovery;
      try {
        const { buildProtectedResourceMetadata } = await core();
        res.json(buildProtectedResourceMetadata({ resource: c.resource, authorizationServers: [c.issuer],
          scopesSupported: [SCOPE], resourceName: 'Pivota Discovery' }));
      } catch { sendError(res, 503, 'discovery_unavailable'); }
    });
    const parser = express.json({ limit: '32kb', inflate: false, strict: true });
    for (const [path, tier] of [[RESOURCE, 'registered'], [PUBLIC, 'anonymous']]) {
      app.post(path, gate, (req, res) => {
        if (req.headers['mcp-protocol-version'] !== undefined && !versions.includes(req.headers['mcp-protocol-version'])) {
          return sendError(res, 400, 'unsupported_protocol');
        }
        if (!req.is('application/json')) return sendError(res, 415, 'json_required');
        return parser(req, res, error => {
          if (error) {
            observe({ tier, tool: 'protocol', start: Date.now() }, 'invalid');
            return sendError(res, [413, 415].includes(error.status) ? error.status : 400, 'invalid_body');
          }
          return guard(req, res, tier, ctx => dispatch(req, res, ctx));
        });
      });
      app.all(path, gate, (_req, res) => res.set('Allow', 'POST').sendStatus(405));
    }
  }
  return { mount, observePublicAlias };
}

module.exports = { createOpenDiscovery };
