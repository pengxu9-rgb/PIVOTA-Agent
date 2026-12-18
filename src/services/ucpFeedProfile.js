'use strict';

const { createPublicKey } = require('node:crypto');
const { resolveSigningKeys } = require('./ucpBuyerAgentProfile');

const FEED_PATH = '/.well-known/ucp-agent-feed';
const COMMON = 'dev.ucp.common.feed';
const CATALOG = 'dev.ucp.shopping.catalog.feed';
const ROOT = 'https://ucp.dev/draft';

// Platform side. Only a Business advertises config.endpoint.
function buildFeedProfile(env) {
  const url = new URL(env.UCP_FEED_PROFILE_URL);
  if (url.protocol !== 'https:' || env.UCP_FEED_PROFILE_URL !== url.origin + FEED_PATH) {
    throw new Error('invalid feed profile URL');
  }
  const keys = resolveSigningKeys({ env });
  if (!keys.some(k => k.kid === env.UCP_AGENT_SIGNING_KEY_ID) ||
      new Set(keys.map(k => k.kid)).size !== keys.length) throw new Error('invalid feed signing keys');
  for (const key of keys) {
    if (key.use !== 'sig') throw new Error('invalid signing key use');
    createPublicKey({ key, format: 'jwk' });
  }
  const capabilities = {
    [COMMON]: [{ version: 'draft', spec: ROOT + '/specification/common/feed', schema: ROOT + '/schemas/common/feed.json' }],
    [CATALOG]: [{
      version: 'draft', extends: COMMON,
      spec: ROOT + '/specification/shopping/catalog/feed', schema: ROOT + '/schemas/shopping/catalog_feed.json',
    }],
  };
  return {
    ucp: {
      version: 'draft', profile_url: url.href,
      services: {
        'dev.ucp.shopping': [{
          version: 'draft', transport: 'rest', spec: ROOT + '/specification/overview',
          schema: ROOT + '/services/shopping/rest.openapi.json',
        }],
      },
      capabilities, payment_handlers: {},
    },
    keys, signing_keys: keys,
    agent: { name: 'Pivota', role: 'buyer_agent', completes_payment: false, requested_scopes: Object.keys(capabilities) },
  };
}

function serveFeedProfile(req, res, next) {
  if (process.env.UCP_FEED_PROFILE_ENABLED !== '1') return next();
  try {
    const profile = buildFeedProfile(process.env);
    return res.set('Cache-Control', 'public, max-age=300').json(profile);
  } catch {
    return res.status(503).set('Cache-Control', 'no-store').json({ error: 'feed_profile_unavailable' });
  }
}

module.exports = { FEED_PATH, serveFeedProfile, buildFeedProfile };
