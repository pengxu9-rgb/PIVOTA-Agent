'use strict';

const { createPublicKey } = require('node:crypto');
const logger = require('../logger');
const { resolveSigningKeys, publishesJwks } = require('./ucpBuyerAgentProfile');

const FEED_PATH = '/.well-known/ucp-agent-feed';
const AGENT_FEED_PATH = `${FEED_PATH}/:slug`;
const AGENT_SLUG_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const MAX_AGENT_PROFILES_BYTES = 32768;
const MAX_AGENT_PROFILES = 64;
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

function feedVersion(env, override) {
  const v = String((override !== undefined && override !== null && override !== '' ? override : env.UCP_FEED_PROFILE_VERSION) || 'draft').trim();
  if (!VERSION_RE.test(v)) throw new Error('invalid feed profile version');
  return v;
}

function validateKeys(keys, expectedKid) {
  if (!Array.isArray(keys) || !keys.length) throw new Error('invalid feed signing keys');
  if (!expectedKid || !keys.some(k => k.kid === expectedKid) ||
      new Set(keys.map(k => k.kid)).size !== keys.length) throw new Error('invalid feed signing keys');
  for (const key of keys) {
    if (key.d !== undefined) throw new Error('signing key contains private material');
    if (key.use !== 'sig') throw new Error('invalid signing key use');
    createPublicKey({ key, format: 'jwk' });
  }
  return keys;
}

function buildFeedDocument({ profileUrl, expectedPath, version, keys, agent }) {
  const url = new URL(profileUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.port
      || url.search || url.hash || profileUrl !== url.origin + expectedPath) {
    throw new Error('invalid feed profile URL');
  }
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
    agent: { ...agent, role: 'buyer_agent', completes_payment: false, requested_scopes: names },
  };
}

// Platform side. Only a Business advertises config.endpoint.
function buildFeedProfile(env) {
  // A business verifies our signatures against these keys, so the profile is only served while the base profile
  // also publishes them (UCP_AGENT_PUBLISH_JWKS): never a kid with no key pair behind it.
  if (!publishesJwks({ env })) throw new Error('signing keys are not published');
  const keys = validateKeys(resolveSigningKeys({ env }), env.UCP_AGENT_SIGNING_KEY_ID);
  const version = feedVersion(env);
  return buildFeedDocument({
    profileUrl: env.UCP_FEED_PROFILE_URL,
    expectedPath: FEED_PATH,
    version,
    keys,
    agent: { name: 'Pivota' },
  });
}

function parseAgentFeedProfiles(env = process.env) {
  const raw = env?.UCP_AGENT_FEED_PROFILES_JSON;
  if (raw === undefined || raw === null || String(raw).trim() === '') return new Map();
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_AGENT_PROFILES_BYTES) {
    throw new Error('invalid agent feed profiles config');
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('invalid agent feed profiles json'); }
  if (!Array.isArray(parsed) || parsed.length > MAX_AGENT_PROFILES) {
    throw new Error('invalid agent feed profiles list');
  }
  const bySlug = new Map();
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('invalid agent feed profile entry');
    }
    const slug = entry.slug;
    if (typeof slug !== 'string' || !AGENT_SLUG_RE.test(slug)) {
      throw new Error('invalid agent feed profile slug');
    }
    if (bySlug.has(slug)) {
      throw new Error('duplicate agent feed profile slug');
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
      throw new Error('invalid agent feed profile enabled flag');
    }
    bySlug.set(slug, entry);
  }
  return bySlug;
}

function resolveAgentKeys(entry, env) {
  const hasOwnKeys = entry.public_jwk !== undefined || entry.public_jwks !== undefined;
  if (hasOwnKeys) {
    const rawKeys = entry.public_jwks !== undefined
      ? (Array.isArray(entry.public_jwks) ? entry.public_jwks : null)
      : [entry.public_jwk];
    if (!rawKeys || !rawKeys.length) throw new Error('invalid agent signing keys');
    const keys = resolveSigningKeys({ signingKeys: rawKeys });
    if (keys.length !== rawKeys.length) throw new Error('invalid agent signing keys');
    const kid = typeof entry.key_id === 'string' && entry.key_id.trim()
      ? entry.key_id.trim()
      : (rawKeys.length === 1 && typeof rawKeys[0]?.kid === 'string' ? rawKeys[0].kid.trim() : '');
    return validateKeys(keys, kid);
  }
  const kid = typeof entry.key_id === 'string' && entry.key_id.trim()
    ? entry.key_id.trim()
    : env.UCP_AGENT_SIGNING_KEY_ID;
  return validateKeys(resolveSigningKeys({ env }), kid);
}

function buildAgentFeedProfile(slug, env = process.env) {
  if (typeof slug !== 'string' || !AGENT_SLUG_RE.test(slug)) {
    throw new Error('invalid agent feed profile slug');
  }
  const registry = parseAgentFeedProfiles(env);
  const entry = registry.get(slug);
  if (!entry || entry.enabled !== true) {
    const err = new Error('agent feed profile not enabled');
    err.code = 'AGENT_FEED_PROFILE_NOT_FOUND';
    throw err;
  }
  if (!publishesJwks({ env })) throw new Error('signing keys are not published');
  if (typeof entry.profile_url !== 'string' || !entry.profile_url.trim()) {
    throw new Error('missing agent feed profile URL');
  }
  const displayName = entry.display_name === undefined
    ? 'Pivota'
    : (typeof entry.display_name === 'string' && entry.display_name.trim() && entry.display_name.trim().length <= 120
      && !/[\x00-\x1f\x7f]/.test(entry.display_name)
      ? entry.display_name.trim()
      : null);
  if (!displayName) throw new Error('invalid agent display name');
  const keys = resolveAgentKeys(entry, env);
  const version = feedVersion(env, entry.version);
  return buildFeedDocument({
    profileUrl: entry.profile_url,
    expectedPath: `${FEED_PATH}/${slug}`,
    version,
    keys,
    agent: { name: displayName, slug },
  });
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

function serveAgentFeedProfile(req, res, next) {
  if (process.env.UCP_AGENT_FEED_PROFILES_ENABLED !== '1') return next();
  const slug = typeof req?.params?.slug === 'string' ? req.params.slug : '';
  if (!AGENT_SLUG_RE.test(slug)) return next();
  try {
    const registry = parseAgentFeedProfiles(process.env);
    const entry = registry.get(slug);
    if (!entry || entry.enabled !== true) return next();
    const profile = buildAgentFeedProfile(slug, process.env);
    return res.set('Cache-Control', 'public, max-age=300').json(profile);
  } catch (err) {
    logger.error({ err: err?.message || String(err), surface: 'ucp_agent_feed_profile' }, 'UCP agent feed profile route failed');
    return res.status(503).set('Cache-Control', 'no-store').json({ error: 'feed_profile_unavailable' });
  }
}

module.exports = {
  FEED_PATH,
  AGENT_FEED_PATH,
  AGENT_SLUG_RE,
  FEED_CAPABILITIES,
  serveFeedProfile,
  serveAgentFeedProfile,
  buildFeedProfile,
  buildAgentFeedProfile,
  parseAgentFeedProfiles,
};
