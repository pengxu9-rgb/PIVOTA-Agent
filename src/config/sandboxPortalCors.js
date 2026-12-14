'use strict';

const { isSandbox, agentApiKeyFormatOk } = require('./sandbox');

const PORTAL_ORIGINS = new Set(['https://developer.pivota.cc', 'https://agents.pivota.cc']);
const HEADERS = ['content-type', 'x-agent-api-key'];

// The portal runs on two branded hosts. Neither belongs in the gateway-wide,
// credentialed allowlist. Each sandbox path enforces its own methods and headers.
function brandedSandbox(req) {
  return /^sandbox\.mcp\.pivota\.cc(?::443)?$/i.test(req.headers.host || '') && isSandbox();
}

function portalOrigin(origin) {
  return PORTAL_ORIGINS.has(origin);
}

function matches(req) {
  return portalOrigin(req.headers.origin) && req.path === '/mcp' && brandedSandbox(req);
}

// Called before the general CORS policy. POST gets no browser access until
// express.json has parsed the tool call and searchOnly has checked it.
function preflight(req, res, next) {
  if (req.method !== 'OPTIONS') return next();
  const requested = String(req.headers['access-control-request-headers'] || '')
    .toLowerCase().split(',').map(name => name.trim());
  if (req.headers['access-control-request-method'] === 'POST' &&
      HEADERS.every(h => requested.includes(h)) && requested.every(h => HEADERS.includes(h))) {
    res.set('Access-Control-Allow-Origin', req.headers.origin);
    res.set('Access-Control-Allow-Methods', 'POST');
    res.set('Access-Control-Allow-Headers', 'Content-Type, X-Agent-API-Key');
  }
  return res.sendStatus(204);
}

function searchOnly(req, res, next) {
  if (!matches(req)) return next();
  const rpc = req.body;
  if (req.headers.cookie || req.headers.authorization || req.headers['x-agent-user-jwt'] ||
      !agentApiKeyFormatOk(req.headers['x-agent-api-key']) || !req.is('application/json') ||
      rpc?.jsonrpc !== '2.0' || rpc.method !== 'tools/call' || rpc.params?.name !== 'search_catalog') {
    return res.sendStatus(403);
  }
  // Format is only a prerequisite. The regular MCP handler still authenticates the key.
  res.set('Access-Control-Allow-Origin', req.headers.origin);
  return next();
}

module.exports = { matches, preflight, searchOnly, brandedSandbox, portalOrigin };
