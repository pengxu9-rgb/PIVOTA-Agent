'use strict';

// Executable architectural guardrails preventing future model-mismatch regressions
// (see docs/PLATFORM_DIRECT_COMMERCE_CONTRACT.md).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const readRepo = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('guardrail 1: candidate generation in catalogNameSearch is decoupled from commerce filters and verification flags', () => {
  const src = readRepo('src/services/catalogNameSearch.js');
  const gateMatch = /const canGenerateSupplemental = Boolean\(([\s\S]*?)\);/.exec(src);
  assert.ok(gateMatch, 'canGenerateSupplemental gate must exist in catalogNameSearch.js');
  const gateBody = gateMatch[1];
  for (const forbidden of ['priceMin', 'priceMax', 'inStockOnly', 'livePriceOn', 'priceFreshnessMode']) {
    assert.equal(
      gateBody.includes(forbidden),
      false,
      `canGenerateSupplemental must NEVER gate candidate generation on ${forbidden}`,
    );
  }
  const bridgeIdx = src.indexOf('englishProjection(');
  assert.ok(bridgeIdx > 0);
  const bridgeHeader = src.slice(Math.max(0, bridgeIdx - 260), bridgeIdx);
  assert.equal(
    bridgeHeader.includes('!livePriceOn'),
    false,
    'englishProjection must not be disabled by livePriceOn',
  );
});

test('guardrail 2: platform-direct readiness succeeds without merchant onboarding across all 5 supply tracks', async () => {
  const { runOfflineMode } = require('../scripts/eval_platform_direct_readiness.cjs');
  const report = await runOfflineMode();
  assert.equal(report.ok, true);
  const bySource = new Map(report.results.map((r) => [r.source, r]));
  for (const source of [
    'shopify_global_catalog',
    'legacy_external_seed',
    'ucp_feed_shopline',
    'ucp_feed_shoplazza',
    'ucp_feed_dhgate',
  ]) {
    const row = bySource.get(source);
    assert.ok(row, `missing platform-direct readiness check for ${source}`);
    assert.equal(row.binding_mode, 'platform_direct', `${source} must use platform_direct binding`);
    assert.equal(row.verified_preview_ready, true, `${source} must pass verified preview readiness`);
    assert.equal(row.preview_item_source, 'cart_link', `${source} must hand off as cart_link`);
  }
});

test('guardrail 3: server.js wires all three UCP platform feeds (Shopline, Shoplazza, DHgate) and preserves platform variant selectors', () => {
  const serverSrc = readRepo('src/server.js');
  assert.match(serverSrc, /recallShopline'\)\.createShoplineSource\(dbModuleForLaneDeadlines\.queryWithBudget\)/);
  assert.match(serverSrc, /recallUcpPlatformFeeds'\)\.createShoplazzaSource\(dbModuleForLaneDeadlines\.queryWithBudget\)/);
  assert.match(serverSrc, /recallUcpPlatformFeeds'\)\.createDhgateSource\(dbModuleForLaneDeadlines\.queryWithBudget\)/);

  const { productLink } = require('../src/services/recallStoredSource');
  assert.equal(
    productLink('shop.example.com', 'https://shop.example.com/products/item?variant=43734829564039')?.source_variant_id,
    '43734829564039',
  );
  assert.equal(
    productLink('shop.myshopline.com', 'https://shop.myshopline.com/products/item?sku=123456789012345678901')?.source_variant_id,
    '123456789012345678901',
  );
  assert.equal(
    productLink('shop.shoplazza.example', 'https://shop.shoplazza.example/products/item?variant=12345678-1234-1234-1234-1234567890ab')?.source_variant_id,
    '12345678-1234-1234-1234-1234567890ab',
  );
});

test('guardrail 4: agent instruction files and PR template stay aligned with the platform-direct contract', () => {
  const contract = readRepo('docs/PLATFORM_DIRECT_COMMERCE_CONTRACT.md');
  assert.match(contract, /Platform-Direct/i);
  assert.match(contract, /does not onboard individual merchants/i);
  assert.match(contract, /SHOPLINE, Shoplazza, DHgate/i);

  for (const docPath of [
    'AGENTS.md',
    'CLAUDE.md',
    '.cursor/rules/platform-direct-commerce.mdc',
    '.github/pull_request_template.md',
  ]) {
    const body = readRepo(docPath);
    assert.match(body, /PLATFORM_DIRECT_COMMERCE_CONTRACT\.md/, `${docPath} must reference docs/PLATFORM_DIRECT_COMMERCE_CONTRACT.md`);
    assert.match(body, /guard:platform-direct|eval_platform_direct_readiness\.cjs/, `${docPath} must reference the readiness guardrail command`);
  }
});

test('guardrail 5: readiness harness hard-refuses charging/mutating purchase tools', () => {
  const harnessSrc = readRepo('scripts/eval_platform_direct_readiness.cjs');
  assert.match(harnessSrc, /name === 'start_purchase'/);
  assert.match(harnessSrc, /name === 'create_order'/);
  assert.match(harnessSrc, /name === 'submit_payment'/);
});
