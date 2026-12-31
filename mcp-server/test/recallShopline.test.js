import { test } from "node:test";
import assert from "node:assert/strict";
import shopline from "../../src/services/recallShopline.js";
import { checkStoredSource } from "./fixtures/recallStoredChecks.js";

const { createShoplineSource } = shopline;
checkStoredSource("shopline", createShoplineSource, { RECALL_SHOPLINE_SOURCE: "granted-copy" });

test("shopline: only an explicitly configured active copy, active merchant, market and admitted brand", async () => {
  const env = { RECALL_SOURCE_SHOPLINE: "on" };
  const calls = [];
  const source = createShoplineSource(async (...args) => { calls.push(args); return { rows: [] }; }, env);
  const request = { query: "10%_off", market: "US" };
  await source.search(request);
  assert.equal(calls.length, 0);
  env.RECALL_SHOPLINE_SOURCE = "granted-copy";
  await source.search(request);
  const [[sql, binds, options]] = calls;
  assert.deepEqual(binds, ["%10\\%\\_off%", "US", "USD", "10%_off", "granted-copy"]);
  assert.equal(options.timeoutMs, source.timeoutMs);
  assert.match(sql, /ORDER BY similarity\(lower\(r.title\), lower\(\$4\)\) DESC[\s\S]*LIMIT 20/);
  assert.match(sql, /p.source = \$5 AND p.mode = 'on'/);
  assert.match(sql, /s.active AND NOT s.merchant_feed/);
  assert.match(sql, /r.snapshot_id = s.snapshot_id/);
  assert.match(sql, /ms.active AND ms.merchant_feed/);
  assert.match(sql, /m.snapshot_id = ms.snapshot_id AND m.merchant_id = r.merchant_id/);
  assert.match(sql, /r.market = \$2.*r.currency = \$3/);
  assert.match(sql, /seller_may_show\(m.seller_domain,[\s\S]*r.body->>'brand'[\s\S]*r.market, NULL\)/);
  assert.doesNotMatch(sql, /price|availability/i);
});

test("shopline: reserves the shopline-us: namespace against legacy global source reads", async () => {
  const env = { RECALL_SOURCE_SHOPLINE: "on", RECALL_SHOPLINE_SOURCE: "shopline-us:chanceai:sandbox" };
  let calls = 0;
  const source = createShoplineSource(async () => { calls++; return { rows: [] }; }, env);
  assert.equal(source.enabled({ query: "tee", market: "US" }), true);
  assert.deepEqual(await source.search({ query: "tee", market: "US" }), []);
  assert.equal(calls, 0);
});

test("shopline: agent-scoped SQL verifies bound profile, per-store freshness under verified roster, and never falls back to global", async () => {
  const agentId = "agent_0123456789abcdef";
  const otherAgent = "agent_fedcba9876543210";
  const binding = {
    agent_id: agentId,
    slug: "chanceai",
    source: "shopline-us:chanceai:sandbox",
    profile_url: "https://ucp.pivota.cc/.well-known/ucp-agent-feed/chanceai",
    market: "US",
    enabled: true,
    max_auth_age_seconds: 3600,
  };
  const env = {
    RECALL_SOURCE_SHOPLINE: "on",
    RECALL_SHOPLINE_AGENT_SCOPED: "on",
    RECALL_SHOPLINE_SOURCE: "granted-copy",
    RECALL_SHOPLINE_AGENT_SOURCES_JSON: JSON.stringify([binding]),
  };
  const calls = [];
  const source = createShoplineSource(async (...args) => { calls.push(args); return { rows: [] }; }, env);
  // Missing context or unrelated agent yields zero queries (no fallback to RECALL_SHOPLINE_SOURCE).
  assert.equal(source.enabled({ query: "tee", market: "US" }), false);
  assert.equal(source.enabled({ query: "tee", market: "US" }, { agentId: otherAgent }), false);
  assert.deepEqual(await source.search({ query: "tee", market: "US" }, { agentId: otherAgent }), []);
  assert.deepEqual(await source.search({ query: "tee", market: "CA" }, { agentId }), []);
  assert.equal(calls.length, 0);

  // Authorized agent queries exact bound source, profile_url, and separate auth age bound.
  assert.equal(source.enabled({ query: "tee", market: "US" }, { agentId }), true);
  await source.search({ query: "red cotton shirt", market: "US" }, { agentId });
  assert.equal(calls.length, 1);
  const [[sql, binds]] = calls;
  assert.deepEqual(binds, [
    "%red cotton shirt%",
    "US",
    "USD",
    "red cotton shirt",
    binding.source,
    binding.profile_url,
    3600,
  ]);
  assert.match(sql, /p\.last_status IN \('published', 'unchanged', 'partial'\)/);
  assert.match(sql, /p\.validators->>'agent_profile' = \$6/);
  assert.match(sql, /\(p\.last_counts->'feeds'->ms\.feed->>'status'\) IN \('published', 'unchanged'\)/);
  assert.match(sql, /jsonb_typeof\(ms\.context->'authorized_feeds'\) = 'array'/);
  assert.match(sql, /\(ms\.context->'authorized_feeds'\) @> to_jsonb\(s\.feed\)/);
  assert.match(sql, /COALESCE\(s\.context->>'last_attempt_failed', 'false'\) <> 'true'/);
  assert.match(sql, /COALESCE\(p\.last_counts->'feeds'->s\.feed->>'status', ''\) <> 'failed'/);
  assert.match(sql, /s\.published_at >= now\(\) - \(\$7::bigint \* interval '1 second'\)/);
  assert.match(sql, /ms\.published_at >= now\(\) - \(\$7::bigint \* interval '1 second'\)/);
  assert.doesNotMatch(sql, /price|availability/i);
});
