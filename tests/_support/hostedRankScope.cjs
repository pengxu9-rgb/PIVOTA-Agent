'use strict';
const { createHash } = require('node:crypto');

// For isolated fixtures only. Freeze the initial grant before simulating
// an unrelated change in the search tester registry.
function scopeFor(grant) {
  const [[tester, issued, expires]] = JSON.parse(grant);
  const digest = createHash('sha256').update(JSON.stringify([
    'shopify-hosted-scope-v1', tester, issued, expires,
  ])).digest('hex');
  return JSON.stringify([[digest, issued, expires, true]]);
}

function rankFixture(nowMs = Date.now()) {
  const now = Math.floor(nowMs / 1000);
  const grant = JSON.stringify([['a'.repeat(64), now - 120, now + 3600, true]]);
  return { MCP_CATALOG_TESTERS_JSON: grant, SHOPIFY_HOSTED_TRIAL_SCOPE_JSON: scopeFor(grant) };
}

module.exports = { scopeFor, rankFixture };
