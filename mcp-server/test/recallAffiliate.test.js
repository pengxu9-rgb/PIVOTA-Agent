import { test } from "node:test";
import assert from "node:assert/strict";
import affiliate from "../../src/services/recallAffiliate.js";
import policy from "../../src/services/catalogTrustPolicy.js";
import upserter from "../../src/services/catalogRowTrustUpserter.js";
import merchants from "../../src/services/testMerchantPolicy.js";
import { checkStoredSource } from "./fixtures/recallStoredChecks.js";

const { createAffiliateSource, searchApprovedAffiliate } = affiliate;
const agent = "agent_0123456789abcdef";
const program = "afp_" + "a".repeat(24);
const enrollment = {
  MCP_FEDERATED_DISCOVERY_AGENT_IDS: agent,
  RECALL_AFFILIATE_GRANTS_JSON: JSON.stringify(["shop.example", "global.oliveyoung.com"].map(domain =>
    [agent, program, "impact", "007", domain, "US"])),
};
const granted = { ...enrollment, RECALL_SOURCE_AFFILIATE: "on" };
const eligible = {
  product_key: "pk", merchant_id: "merchant_example", platform: "external_seed",
  source_product_id: "ext_example", serving_eligible: true, active_quarantines: [],
  identity_status: "approved", identity_confidence: 0.95, live_read_enabled: true,
  pdp_seed_route_ok: true, row_has_priced_offer: null,
};
checkStoredSource("affiliate", (query, env) => createAffiliateSource(async (...args) => {
  const { rows } = await query(...args);
  return { rows: rows.map((row) => ({ ...eligible, ...row })) };
}, env, () => agent), enrollment);

for (const [name, fields, decision, reason] of [
  ["review_required", { review_required: true }, "shadow", "IDENTITY_REVIEW_REQUIRED_LIVE_READ"],
  ["identity conflict", { identity_status: "conflict" }, "blocked", "IDENTITY_CONFLICT"],
  ["test merchant", { merchant_id: merchants.TEST_MERCHANT_IDS[0] }, "blocked", "TEST_MERCHANT_EXCLUDED"],
  ["coverage", { identity_confidence: null }, "shadow", "IDENTITY_CONFIDENCE_NULL"],
  ["manual override", { override_id: "hold", override_active: true, override_action_type: "force_review_required" },
    "shadow", "IDENTITY_REVIEW_REQUIRED_LIVE_READ"],
  ["duplicate", { row_is_elected_canonical: false }, "shadow", "NON_CANONICAL_DUPLICATE"],
]) {
  test("affiliate applies the catalog policy for " + name, async () => {
    const link = { title: "Balm", merchant_domain: "shop.example", product_url: "https://shop.example/items/1" };
    const good = { ...eligible, ...link };
    const bad = { ...good, ...fields, product_url: "https://shop.example/items/2" };
    const actual = policy.deriveTrust(upserter.rowToPolicyInputs(bad, [], new Date()));
    assert.equal(actual.serving_decision, decision);
    assert.ok(actual.serving_reason_codes.includes(reason));
    const source = createAffiliateSource(async () => ({ rows: [bad, good] }), granted, () => agent);
    assert.deepEqual(await source.search({ query: "balm", market: "US" }), [link]);
  });
}

test("affiliate: eligible in-market seller links require a feed stamp but no public price decision", async () => {
  const calls = [];
  const source = createAffiliateSource(async (...args) => { calls.push(args); return { rows: [] }; },
    granted, () => agent);
  await source.search({ query: "10%_off", market: "US" });
  const [[sql, binds, options]] = calls;
  assert.deepEqual(binds.slice(0, 4), ["%10\\%\\_off%", "US", "USD", "10%_off"]);
  assert.equal(options.timeoutMs, source.timeoutMs);
  assert.match(sql, /similarity\(lower\(p.title\), lower\(\$4\)\) AS relevance/);
  assert.match(sql, /ORDER BY relevance DESC[\s\S]*LIMIT 20[\s\S]*ORDER BY c.relevance DESC/);
  assert.deepEqual(JSON.parse(binds[4])[0], { program_id: program, network: "impact", advertiser_id: "007", domain: "shop.example" });
  assert.match(sql, /JOIN affiliate_programs r/);
  assert.match(sql, /r.live_at IS NOT NULL/);
  assert.match(sql, /r.software_publishers_allowed = 'allowed' AND r.revenue_share_allowed = 'allowed'/);
  assert.match(sql, /r.publisher_id_links_live IS TRUE/);
  assert.match(sql, /r.merchant_domains::jsonb @>/);
  assert.match(sql, /o.offer_payload->'affiliate_binding' =/);
  assert.match(sql, /o.offer_payload->>'validated_at' = 'affiliate_feed:'/);
  assert.match(sql, /o.offer_payload->>'canonical_url' AS product_url/);
  assert.doesNotMatch(sql, /JOIN catalog_row_trust|\.serving_decision/);
  assert.match(sql, /ips.serving_eligible/);
  assert.match(sql, /external_product_seeds eps_unavailable/);
  assert.match(sql, /transaction_readiness_blocker_v1/);
  assert.match(sql, /o.market = \$2 AND o.currency = \$3/);
  for (const alias of ["p", "s", "o"]) assert.ok(sql.includes(alias + ".suppressed_at IS NULL"));
  assert.match(sql, /p.excluded_by_admission_id IS NULL AND o.excluded_by_admission_id IS NULL/);
  assert.match(sql, /SELECT DISTINCT merchant_domain, brand, market, merchant_id, product_merchant_id FROM matches/);
  assert.match(sql, /seller_exclusion_for_row\(merchant_domain, brand, market, merchant_id\) IS NULL/);
  assert.match(sql, /ARRAY\[p.merchant_domain, p.brand, p.market, p.merchant_id, p.product_merchant_id\]::text\[\] IN/);
  assert.match(sql, /SELECT ARRAY\[merchant_domain, brand, market, merchant_id, product_merchant_id\]::text\[\] FROM sellers/);
  assert.match(sql, /external_product_id = ANY\(ARRAY\(SELECT source_product_id FROM candidates\)\)/);
  assert.match(sql, /OR attached_product_key = ANY\(ARRAY\(SELECT product_key FROM candidates\)\)/);
  assert.match(sql, /policy_inputs AS MATERIALIZED/);
  assert.match(sql, /NULL::boolean AS row_has_priced_offer/);
  assert.match(sql, /pdp_identity_listing/);
  assert.match(sql, /catalog_source_quarantine/);
  assert.doesNotMatch(sql.replace(/--.*$/gm, ''), /destination_url|merchant_effective_price|list_price|o\.availability/i);
});

const params = { agentId: agent, market: "US", currency: "USD", query: "Balm", limit: 3 };
const entitled = { ...eligible, title: "Balm", brand: "Fruit", merchant_domain: "shop.example",
  product_url: "https://shop.example/products/balm?utm_campaign=tracking&variant=12345678",
  price: 777, network: "secret", tracking: "private", variant_id: "feed:private" };

test("federation excludes unbound agents and ungranted scopes without touching the DB", async () => {
  const noDb = () => assert.fail("unexpected database call");
  const legacy = createAffiliateSource(noDb, granted);
  assert.equal(legacy.enabled(params), false);
  assert.deepEqual(await legacy.search(params), []);
  for (const env of [
    {}, { ...granted, RECALL_SOURCE_AFFILIATE: "ON" }, { ...granted, PIVOTA_ENV: "sandbox" },
    { ...granted, MCP_FEDERATED_DISCOVERY_AGENT_IDS: "*" }, { ...granted, RECALL_AFFILIATE_GRANTS_JSON: "{" },
    { ...granted, RECALL_AFFILIATE_GRANTS_JSON: JSON.stringify([[agent, program, "impact", "*", "shop.example", "US"]]) },
  ]) assert.deepEqual(await searchApprovedAffiliate(params, { env, queryWithBudget: noDb }), []);
  for (const changes of [{ agentId: undefined }, { agentId: "agent_1111111111111111" }, { market: "CA", currency: "CAD" },
    { market: "ZZ" }, { currency: "CAD" }, { query: "" }, { limit: 0 }, { signal: AbortSignal.abort() }]) {
    assert.deepEqual(await searchApprovedAffiliate({ ...params, ...changes }, { env: granted, queryWithBudget: noDb }), []);
  }
});

test("federation emits only canonical public links and drops tracking, action URLs and feed SKUs", async () => {
  const rows = ["orders/123", "cart/x", "checkout", "%63heckouts/id", "admin/user", "session/user", "payment/id",
    "out/data", "login", "redirect/somewhere"].map(part => ({ ...entitled, product_url: "https://shop.example/" + part }));
  rows.push(entitled, { ...entitled, product_url: "https://shop.example/products/another" });
  const queryWithBudget = async () => ({ rows });
  const shown = await searchApprovedAffiliate({ ...params, limit: 1 }, { env: granted, queryWithBudget });
  assert.deepEqual(shown, [{ source: "affiliate", title: "Balm", brand: "Fruit", merchant_domain: "shop.example",
    product_url: "https://shop.example/products/balm" }]);
});

test("a DB error stays an error, an aborted call cannot emit a late link", async () => {
  await assert.rejects(searchApprovedAffiliate(params, { env: granted,
    queryWithBudget: async () => { throw new Error("timeout"); } }), /timeout/);
  const controller = new AbortController();
  const queryWithBudget = async () => { controller.abort(); return { rows: [entitled] }; };
  assert.deepEqual(await searchApprovedAffiliate({ ...params, signal: controller.signal },
    { env: granted, queryWithBudget }), []);
});

test("an entitlement revoked while querying drops the entire late response", async () => {
  const env = { ...granted };
  const queryWithBudget = async () => { env.RECALL_AFFILIATE_GRANTS_JSON = "[]"; return { rows: [entitled] }; };
  assert.deepEqual(await searchApprovedAffiliate(params, { env, queryWithBudget }), []);
});
