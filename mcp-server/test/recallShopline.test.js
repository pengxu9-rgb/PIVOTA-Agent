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
