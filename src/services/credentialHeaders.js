'use strict';

const channels = new Set(['authorization', 'x-api-key', 'x-agent-api-key']);
const protectedNames = new Set([...channels, 'x-agent-user-jwt', 'x-checkout-token',
  'x-pivota-purchase-oauth', 'x-pivota-buyer-token', 'x-buyer-ref']);

// Do not invoke the lazy headersDistinct getter. Validate both views since
// Node folds duplicate Authorization and proxies may rewrite parsed headers.
function credentialHeaders(req, names = protectedNames) {
  try {
    const parsed = new Map();
    const put = (map, name, value) => {
      if (typeof name !== 'string' || typeof value !== 'string') return false;
      const key = name.toLowerCase();
      if (!names.has(key)) return true;
      if (map.has(key) || !value.trim() || value.includes(',')) return false;
      map.set(key, value);
      return true;
    };
    for (const [key, value] of Object.entries(req.headers ?? {})) {
      if (names.has(key.toLowerCase()) && !put(parsed, key, value)) return null;
    }
    const raw = req.rawHeaders;
    if (raw != null) {
      if (!Array.isArray(raw) || raw.length % 2) return null;
      const wire = new Map();
      for (let i = 0; i < raw.length; i += 2) {
        if (!put(wire, raw[i], raw[i + 1])) return null;
      }
      if (wire.size !== parsed.size || [...wire].some(([k, v]) => parsed.get(k) !== v)) return null;
    }
    // Some transports supply an already-materialized duplicate map.
    const distinct = Object.getOwnPropertyDescriptor(req, 'headersDistinct')?.value;
    if (distinct && [...names].some(k => distinct[k] !== undefined &&
      (!Array.isArray(distinct[k]) || distinct[k].length !== 1 || distinct[k][0] !== parsed.get(k)))) return null;
    return new Set(parsed.keys());
  } catch {
    return null;
  }
}

function invokeCredentials(req) {
  const names = credentialHeaders(req, channels);
  return { ambiguous_credentials: !names || names.size > 1, dual_credentials: names?.size === 2 };
}

module.exports = { credentialHeaders, invokeCredentials };
