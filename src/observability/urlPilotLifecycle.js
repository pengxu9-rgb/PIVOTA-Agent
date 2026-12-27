'use strict';

const { platforms } = require('../services/isolatedUrlPilots');
const { lifecycle } = require('../services/urlPilotTransport');
const { names } = require('../services/urlPurchasePilot');

const notification = 'notifications/initialized';
const knownVersion = value => lifecycle.versions.includes(value) ? value : null;
const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Transport evidence only. Never parse or log a tool payload. The host and an
// independent reviewer still have to establish delivery, identity and price.
function validResponse(out, method, id, review) {
  if (method === notification) return out?.status === 202 && out.body === null;
  const body = out?.body;
  if (out?.status !== 200 || body?.jsonrpc !== '2.0' || body.id !== id || Object.hasOwn(body, 'error')) return false;
  const result = body.result;
  if (!result || typeof result !== 'object' || Array.isArray(result) ||
      (Object.hasOwn(result, 'isError') && result.isError !== false)) return false;
  if (method === 'initialize') return !!knownVersion(result.protocolVersion);
  if (method === 'tools/list') {
    if (review) return Array.isArray(result.tools) && result.tools.length === 1 &&
      result.tools[0]?.name === 'read_storefront_product';
    return Array.isArray(result.tools) && result.tools.length === names.length &&
      names.every(name => result.tools.some(tool => tool?.name === name));
  }
  const content = result.content;
  return Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' &&
    typeof content[0].text === 'string' && content[0].text.length > 0;
}

// Install after auth, transport validation, policy and quota admission. Only a
// server-minted per-request UUID crosses into the log. No host-supplied IDs,
// headers, identity, arguments, URLs, error text or response data.
function observePilotResponse(req, res, profile, log) {
  try {
    if (profile?.isolated !== true || profile.urlPilot !== true || req.syntheticCaller) return;
    const { platform, mode } = profile;
    const review = profile.geminiReview === true;
    if (review) {
      if (mode !== 'gemini_review' || platform !== 'gemini' || profile.readAllowed !== true ||
          profile.checkout !== false || profile.pilot !== false) return;
    } else if (!platforms.includes(platform) || !['url_pilot', 'url_partner'].includes(mode) ||
        profile.pilot !== true || profile.checkout !== true) return;
    const { method, id, params } = req.body;
    const tool = method === 'tools/call' ? params?.name : null;
    if (review && method === 'tools/call' && tool !== 'read_storefront_product') return;
    if (method === 'tools/call' ? !['read_storefront_product', 'prepare_purchase'].includes(tool)
      : !['initialize', notification, 'tools/list'].includes(method)) return;
    const uuid = req.mcpGatewayRequestId;
    if (typeof uuid !== 'string' || !requestId.test(uuid)) return;
    const expected = method === notification ? 202 : 200;
    const header = knownVersion(req.headers['mcp-protocol-version']);
    let version = method === 'initialize' ? null : header;
    let ok = false;
    res.once('finish', () => {
      try {
        const status = res.statusCode;
        log.info({
          event: 'url_pilot_rpc_finished', gateway_request_id: uuid,
          platform, mode, method, tool, decision: 'allow', status,
          protocol_version: version,
          private_no_store: res.getHeader('cache-control') === 'private, no-store',
          response_ok: ok && status === expected,
        }, 'URL pilot RPC finished');
      } catch { /* Observation never changes the response. */ }
    });
    return out => {
      ok = false;
      try {
        if (method === 'initialize') version = knownVersion(out?.body?.result?.protocolVersion);
        ok = validResponse(out, method, id, review);
      } catch { /* Missing or malformed outcomes stay unsuccessful. */ }
    };
  } catch { /* No observer on an unavailable transport. */ }
}

module.exports = { observePilotResponse };
