'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const SCAN_DIRS = Object.freeze([
  '.github/workflows',
  'src',
  'mcp-server',
  'safety-kernel',
  'routes',
  'services',
]);

const RETIRED_PROD_RAILWAY_HOSTS = Object.freeze([
  'pivota-agent-production.up.railway.app',
  'web-production-fedb.up.railway.app',
  'pivota-backend-production.up.railway.app',
]);

// Exact line allowlist for intentionally retained references. Every entry must still match so
// obsolete entries cannot silently accumulate; any NEW occurrence in these files still fails.
const ALLOWED_LINES = Object.freeze([
  {
    file: '.github/workflows/production-deploy-promote.yml',
    exact: "# workflow only ever talked to `pivota-agent-production.up.railway.app`, which still auto-deploys",
    reason: 'Historical comment explaining why the push trigger was removed (#2100).',
  },
  {
    file: '.github/workflows/production-deploy-promote.yml',
    exact: "PROD_SMOKE_BASE_URL: ${{ vars.PIVOTA_AGENT_PROD_INVOKE_BASE_URL || vars.COMMERCE_CORE_PROD_SMOKE_BASE_URL || 'https://pivota-agent-production.up.railway.app' }}",
    reason: 'Manual workflow_dispatch promote workflow intentionally targets the Railway app, not Cloud Run (lines 3-26).',
  },
  {
    file: 'src/config/sandbox.js',
    exact: "'web-production-fedb.up.railway.app',",
    reason: 'REFUSED_EXACT_HOSTS denylist entry preventing sandbox calls to the retired Railway backend (pinned by tests/partner_sandbox_config.node.test.cjs).',
  },
  {
    file: 'src/services/externalSeedImageCache.js',
    exact: "'web-production-fedb.up.railway.app',",
    reason: 'Add-only SAFE_ORIGINAL_IMAGE_HOSTS migration entry for already-persisted image URLs (pinned by tests/services/external_seed_image_cache_hosts.test.js).',
  },
  {
    file: 'src/services/externalSeedImageCache.js',
    exact: "'pivota-agent-production.up.railway.app',",
    reason: 'Add-only SAFE_ORIGINAL_IMAGE_HOSTS migration entry for already-persisted image URLs (pinned by tests/services/external_seed_image_cache_hosts.test.js).',
  },
  {
    file: 'src/services/auroraSurfaceHostGuard.js',
    exact: '*     pivota-agent-production.up.railway.app   128   the real lane',
    reason: 'Historical 2026-08-18..20 edge-log measurement comment.',
  },
  {
    file: 'mcp-server/README.md',
    exact: '`https://pivota-agent-production.up.railway.app/mcp` on 2026-08-13.)',
    reason: 'Historical migration note recording the 2026-08-13 move to commerce.mcp.pivota.cc/mcp.',
  },
]);

function walkFiles(absDir, out = []) {
  if (!fs.existsSync(absDir)) return out;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(absDir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test('no unexpected retired production Railway URLs remain in gateway runtime, workflows, or packages', () => {
  const matchedAllowlist = new Set();
  const allowByKey = new Map(
    ALLOWED_LINES.map((entry, idx) => [`${entry.file}\0${entry.exact}`, idx]),
  );
  const violations = [];

  for (const relDir of SCAN_DIRS) {
    const absDir = path.join(ROOT, relDir);
    for (const absFile of walkFiles(absDir)) {
      const buf = fs.readFileSync(absFile);
      if (buf.includes(0)) continue;
      const relFile = path.relative(ROOT, absFile).split(path.sep).join('/');
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const hit = RETIRED_PROD_RAILWAY_HOSTS.find((host) => line.includes(host));
        if (!hit) continue;
        const key = `${relFile}\0${line.trim()}`;
        if (allowByKey.has(key)) {
          matchedAllowlist.add(allowByKey.get(key));
          continue;
        }
        violations.push(`${relFile}:${i + 1} (${hit}): ${line.trim()}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found unexpected retired production Railway host reference(s):\n${violations.join('\n')}`,
  );

  const staleAllowlist = ALLOWED_LINES
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ idx }) => !matchedAllowlist.has(idx))
    .map(({ entry }) => `${entry.file}: ${entry.exact}`);

  assert.deepEqual(
    staleAllowlist,
    [],
    `Remove stale allowlist entries from tests/no_retired_prod_railway_urls.node.test.cjs:\n${staleAllowlist.join('\n')}`,
  );
});
