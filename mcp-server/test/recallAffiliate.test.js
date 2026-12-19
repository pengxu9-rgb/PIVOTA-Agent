import { test } from "node:test";
import assert from "node:assert/strict";
import affiliate from "../../src/services/recallAffiliate.js";
import { checkStoredSource } from "./fixtures/recallStoredChecks.js";

const { createAffiliateSource } = affiliate;
checkStoredSource("affiliate", createAffiliateSource);

test("affiliate: eligible in-market seller links require a feed stamp but no public price decision", async () => {
  const calls = [];
  const source = createAffiliateSource(async (...args) => { calls.push(args); return { rows: [] }; },
    { RECALL_SOURCE_AFFILIATE: "on" });
  await source.search({ query: "10%_off", market: "US" });
  const [[sql, binds, options]] = calls;
  assert.deepEqual(binds, ["%10\\%\\_off%", "US", "USD"]);
  assert.equal(options.timeoutMs, source.timeoutMs);
  assert.match(sql, /starts_with\(o.offer_payload->>'validated_at', 'affiliate_feed:'\)/);
  assert.match(sql, /o.offer_payload->>'canonical_url' AS product_url/);
  assert.doesNotMatch(sql, /catalog_row_trust|serving_decision/);
  assert.match(sql, /ips.serving_eligible/);
  assert.match(sql, /external_product_seeds eps_unavailable/);
  assert.match(sql, /transaction_readiness_blocker_v1/);
  assert.match(sql, /o.market = \$2 AND o.currency = \$3/);
  for (const alias of ["p", "s", "o"]) assert.ok(sql.includes(alias + ".suppressed_at IS NULL"));
  assert.match(sql, /p.excluded_by_admission_id IS NULL AND o.excluded_by_admission_id IS NULL/);
  assert.match(sql, /seller_exclusion_for_row\(o.source_domain, p.brand, o.market, o.merchant_id\) IS NULL/);
  assert.doesNotMatch(sql, /destination_url|price|availability/i);
});
