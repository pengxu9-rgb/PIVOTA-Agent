'use strict';

const { createPublicKey } = require('node:crypto');
const logger = require('../logger');
const { resolveSigningKeys, publishesJwks } = require('./ucpBuyerAgentProfile');

const FEED_PATH = '/.well-known/ucp-agent-feed';
const COMMON = 'dev.ucp.common.feed';
const CATALOG = 'dev.ucp.shopping.catalog.feed';
const ROOT = 'https://ucp.dev/draft';
// The only capabilities this profile may ever declare: read-only feeds. Adding one is a deliberate edit here,
// never a side effect of the payment or catalog profiles (those keep their own allowlist).
const FEED_CAPABILITIES = Object.freeze([COMMON, CATALOG]);
// The feed capability exists only in the UCP draft. The draft text uses the literal "draft" while the published
// draft schemas expect a date, so the partner's validator decides: UCP_FEED_PROFILE_VERSION may be "draft"
// (default) or a YYYY-MM-DD date, and the backend's feed reader is configured with the same value.
const VERSION_RE = /^(draft|\d{4}-\d{2}-\d{2})$/;

function feedVersion(env) {
  const v = String(env.UCP_FEED_PROFILE_VERSION || 'draft').trim();
  if (!VERSION_RE.test(v)) throw new Error('invalid feed profile version');
  return v;
}

// Platform side. Only a Business advertises config.endpoint.
function buildFeedProfile(env) {
  const url = new URL(env.UCP_FEED_PROFILE_URL);
  if (url.protocol !== 'https:' || env.UCP_FEED_PROFILE_URL !== url.origin + FEED_PATH) {
    throw new Error('invalid feed profile URL');
  }
  // A business verifies our signatures against these keys, so the profile is only served while the base profile
  // also publishes them (UCP_AGENT_PUBLISH_JWKS): never a kid with no key pair behind it.
  if (!publishesJwks({ env })) throw new Error('signing keys are not published');
  const keys = resolveSigningKeys({ env });
  if (!keys.some(k => k.kid === env.UCP_AGENT_SIGNING_KEY_ID) ||
      new Set(keys.map(k => k.kid)).size !== keys.length) throw new Error('invalid feed signing keys');
  for (const key of keys) {
    if (key.use !== 'sig') throw new Error('invalid signing key use');
    createPublicKey({ key, format: 'jwk' });
  }
  const version = feedVersion(env);
  const capabilities = {
    [COMMON]: [{ version, spec: ROOT + '/specification/common/feed', schema: ROOT + '/schemas/common/feed.json' }],
    [CATALOG]: [{
      version, extends: COMMON,
      spec: ROOT + '/specification/shopping/catalog/feed', schema: ROOT + '/schemas/shopping/catalog_feed.json',
    }],
  };
  const names = Object.keys(capabilities);
  if (names.length !== FEED_CAPABILITIES.length || names.some(n => !FEED_CAPABILITIES.includes(n))) {
    throw new Error('feed profile declares a capability outside its allowlist');
  }
  return {
    ucp: {
      version, profile_url: url.href,
      services: {
        'dev.ucp.shopping': [{
          version, transport: 'rest', spec: ROOT + '/specification/overview',
          schema: ROOT + '/services/shopping/rest.openapi.json',
        }],
      },
      capabilities, payment_handlers: {},
    },
    // Both names on purpose: the draft signatures text reads `keys`; the backend feed reader requires the two to
    // be identical, as the base profile publishes them.
    keys, signing_keys: keys,
    agent: { name: 'Pivota', role: 'buyer_agent', completes_payment: false, requested_scopes: names },
  };
}

function serveFeedProfile(req, res, next) {
  if (process.env.UCP_FEED_PROFILE_ENABLED !== '1') return next();
  try {
    const profile = buildFeedProfile(process.env);
    return res.set('Cache-Control', 'public, max-age=300').json(profile);
  } catch (err) {
    logger.error({ err: err?.message || String(err), surface: 'ucp_feed_profile' }, 'UCP feed profile route failed');
    return res.status(503).set('Cache-Control', 'no-store').json({ error: 'feed_profile_unavailable' });
  }
}

module.exports = { FEED_PATH, FEED_CAPABILITIES, serveFeedProfile, buildFeedProfile };
