import { test } from "node:test";
import assert from "node:assert/strict";
import affiliate from "../../src/services/recallAffiliate.js";
import policy from "../../src/services/catalogTrustPolicy.js";
import upserter from "../../src/services/catalogRowTrustUpserter.js";
import merchants from "../../src/services/testMerchantPolicy.js";
import { checkStoredSource } from "./fixtures/recallStoredChecks.js";

const { createAffiliateSource } = affiliate;
const eligible = {
  product_key: "pk", merchant_id: "merchant_example", platform: "external_seed",
  source_product_id: "ext_example", serving_eligible: true, active_quarantines: [],
  identity_status: "approved", identity_confidence: 0.95, live_read_enabled: true,
  pdp_seed_route_ok: true, row_has_priced_offer: null,
};
checkStoredSource("affiliate", (query, env) => createAffiliateSource(async (...args) => {
  const { rows } = await query(...args);
  return { rows: rows.map((row) => ({ ...eligible, ...row })) };
}, env));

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
    const source = createAffiliateSource(async () => ({ rows: [bad, good] }), { RECALL_SOURCE_AFFILIATE: "on" });
    assert.deepEqual(await source.search({ query: "balm", market: "US" }), [link]);
  });
}

test("affiliate: eligible in-market seller links require a feed stamp but no public price decision", async () => {
  const calls = [];
  const source = createAffiliateSource(async (...args) => { calls.push(args); return { rows: [] }; },
    { RECALL_SOURCE_AFFILIATE: "on" });
  await source.search({ query: "10%_off", market: "US" });
  const [[sql, binds, options]] = calls;
  assert.deepEqual(binds, ["%10\\%\\_off%", "US", "USD", "10%_off"]);
  assert.equal(options.timeoutMs, source.timeoutMs);
  assert.match(sql, /similarity\(lower\(p.title\), lower\(\$4\)\) AS relevance/);
  assert.match(sql, /ORDER BY relevance DESC[\s\S]*LIMIT 20[\s\S]*ORDER BY c.relevance DESC/);
  assert.match(sql, /starts_with\(o.offer_payload->>'validated_at', 'affiliate_feed:'\)/);
  assert.match(sql, /o.offer_payload->>'canonical_url' AS product_url/);
  assert.doesNotMatch(sql, /JOIN catalog_row_trust|\.serving_decision/);
  assert.match(sql, /ips.serving_eligible/);
  assert.match(sql, /external_product_seeds eps_unavailable/);
  assert.match(sql, /transaction_readiness_blocker_v1/);
  assert.match(sql, /o.market = \$2 AND o.currency = \$3/);
  for (const alias of ["p", "s", "o"]) assert.ok(sql.includes(alias + ".suppressed_at IS NULL"));
  assert.match(sql, /p.excluded_by_admission_id IS NULL AND o.excluded_by_admission_id IS NULL/);
  assert.match(sql, /SELECT DISTINCT merchant_domain, brand, market, merchant_id FROM matches/);
  assert.match(sql, /seller_exclusion_for_row\(merchant_domain, brand, market, merchant_id\) IS NULL/);
  assert.match(sql, /ARRAY\[p.merchant_domain, p.brand, p.market, p.merchant_id\]::text\[\] IN/);
  assert.match(sql, /SELECT ARRAY\[merchant_domain, brand, market, merchant_id\]::text\[\] FROM sellers/);
  assert.match(sql, /external_product_id = ANY\(ARRAY\(SELECT source_product_id FROM candidates\)\)/);
  assert.match(sql, /OR attached_product_key = ANY\(ARRAY\(SELECT product_key FROM candidates\)\)/);
  assert.match(sql, /policy_inputs AS MATERIALIZED/);
  assert.match(sql, /NULL::boolean AS row_has_priced_offer/);
  assert.match(sql, /pdp_identity_listing/);
  assert.match(sql, /catalog_source_quarantine/);
  assert.doesNotMatch(sql.replace(/--.*$/gm, ''), /destination_url|merchant_effective_price|list_price|o\.availability/i);
});
