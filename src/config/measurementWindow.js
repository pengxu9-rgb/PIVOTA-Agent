'use strict';

// The image carries a single reviewed UTC interval. No dynamic configuration,
// account IDs or request data. A stale revision also expires without a deploy.
const plan = Object.freeze(require('./measurementWindow.json'));
const DAY = 86_400_000;
const HOSTED = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_RELEVANCE_SHADOW';
const PRICE = 'RECO_OLD_PRICE_WITHHOLD';

function startOf(window) {
  if (!window || typeof window !== 'object' || Object.keys(window).length !== 3 ||
      !['production', 'staging'].includes(window.environment) ||
      !['hosted-relevance', 'recommendation-prices'].includes(window.measurement) ||
      typeof window.startsAt !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:00Z$/.test(window.startsAt)) return NaN;
  const start = Date.parse(window.startsAt);
  return Number.isFinite(start) && new Date(start).toISOString() === window.startsAt.replace('Z', '.000Z')
    ? start : NaN;
}

function active(window, env, now) {
  const start = startOf(window);
  if (!Number.isFinite(now) || !(now >= start && now < start + DAY)) return null;
  if (!env || env.PIVOTA_ENV !== window.environment || env.K_SERVICE !== 'gateway' ||
      !/^gateway-[0-9]+-[a-z0-9]+$/.test(env.K_REVISION || '')) return null;
  // Even an explicit off or a malformed legacy setting vetoes a new window.
  // Operators must first reconcile the two independent, existing controls.
  if (env[HOSTED] !== undefined || env[PRICE] !== undefined ||
      String(env.RECO_LIVE_PRICE_MODE || '').trim().toLowerCase() === 'withhold') return null;
  if (window.measurement === 'hosted-relevance') {
    const ids = env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS;
    if (env.MCP_CATALOG_OAUTH_TESTERS_ONLY !== '1' || typeof ids !== 'string' ||
        !ids.trim() || ids.includes(',') || env.SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID ||
        ['RANK', 'STORE_READ', 'TRANSACTION', 'DISCOVERY_RANK', 'MODEL_GUARD']
          .some(key => env['SHOPIFY_GLOBAL_CATALOG_HOSTED_' + key] === '1')) return null;
    // The caller still requires the existing, currently authorized hosted result.
  }
  return window.measurement;
}

function measuring(name, env) {
  return plan.measurement === name && active(plan, env, Date.now()) === name;
}

module.exports = { active, measuring, startOf };
