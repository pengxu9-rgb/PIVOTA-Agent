'use strict';

const { isSandbox } = require('../config/platform');
const { credentialHeaders } = require('./credentialHeaders');
const policy = require('./mcpPlatformPolicy');
const { modes } = require('./urlPurchasePilot');

// One adapter serves multiple registrations. Pass this immutable policy per
// request only, after authentication. Never derive it from the RPC or headers.
const lifecycle = Object.freeze({
  versions: Object.freeze(['2025-03-26', '2025-06-18', '2025-11-25']),
  ping: true,
});

// GET and DELETE have no RPC and need no identity lookup. Only change the
// method refusal on a deployment with an explicit, valid URL registration.
function configured(env = process.env) {
  if (!isSandbox(env) && require('./geminiReview').registration(env)) return true;
  if (!isSandbox(env) && require('./isolatedUrlPilots').registrations(env).size) return true;
  const raw = env.MCP_AGENT_ROLLOUT_JSON;
  if (isSandbox(env) || typeof raw !== 'string' || Buffer.byteLength(raw) > 32768) return false;
  try {
    const rows = JSON.parse(raw);
    return Array.isArray(rows) && rows.length <= 65 && rows.some(row =>
      Array.isArray(row) && modes.includes(row[2]) && modes.includes(policy.profile(row[0], env).mode));
  } catch { return false; }
}

const originNames = new Set(['origin']);
const versionNames = new Set(['mcp-protocol-version']);

function originAllowed(req, resource) {
  const names = credentialHeaders(req, originNames);
  if (!names) return false;
  if (!names.has('origin')) return true;
  const origin = req.headers.origin;
  try {
    const server = new URL(resource);
    return server.protocol === 'https:' && !server.username && !server.password && origin === server.origin;
  } catch { return false; }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Refusals must happen before tool policy, quota accounting and a possible
// heartbeat. An invalid request is never a tool result or an echoed object.
function refusal(req, resource) {
  if (!originAllowed(req, resource)) return 403;
  const rpc = req.body;
  if (!object(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string' || !rpc.method ||
      Object.hasOwn(rpc, 'result') || Object.hasOwn(rpc, 'error') ||
      (Object.hasOwn(rpc, 'params') && !object(rpc.params))) return 400;
  const names = credentialHeaders(req, versionNames);
  // ChatGPT can probe a newer server/discover before using initialize. That
  // method has no authority and still gets the normal method-not-found reply.
  if (!names || (names.has('mcp-protocol-version') && rpc.method !== 'server/discover' &&
      !lifecycle.versions.includes(req.headers['mcp-protocol-version']))) return 400;
  if (rpc.method === 'notifications/initialized') return Object.hasOwn(rpc, 'id') ? 400 : null;
  if (!Object.hasOwn(rpc, 'id') || !(typeof rpc.id === 'string' || Number.isSafeInteger(rpc.id))) return 400;
  return null;
}

module.exports = { lifecycle, configured, originAllowed, refusal };
