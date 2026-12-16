'use strict';

// Called by the backend only after authentication, merchant vetoes and replay.
// Only two fixed metadata GETs. Never follow a discovered endpoint or build a cart.
const { timingSafeEqual } = require('node:crypto');
const { protocolReader } = require('./merchantProtocolDiscovery');

function discoveryHandler({ env = process.env, transport, now } = {}) {
  const read = protocolReader({ env, transport, now });
  return async ({ headers, body }) => {
    const secret = env.AGENPAZ_DISCOVERY_KEY;
    const given = headers?.['x-internal-key'];
    if (!secret || secret.length < 32) return { status: 404 };
    if (typeof given !== 'string' || Buffer.byteLength(secret) !== Buffer.byteLength(given)
      || !timingSafeEqual(Buffer.from(secret), Buffer.from(given))) return { status: 401 };
    if (typeof body?.preview !== 'boolean' || Object.keys(body).length !== 2) return { status: 400 };
    return read(body.host, body.preview);
  };
}

module.exports = { discoveryHandler };
