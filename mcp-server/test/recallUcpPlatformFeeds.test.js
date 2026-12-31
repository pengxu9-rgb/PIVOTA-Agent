import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ucpFeeds from "../../src/services/recallUcpPlatformFeeds.js";
import { checkStoredSource } from "./fixtures/recallStoredChecks.js";

const { createShoplazzaSource, createDhgateSource } = ucpFeeds;

checkStoredSource("shoplazza", createShoplazzaSource, { RECALL_SHOPLAZZA_SOURCE: "shoplazza-copy" });
checkStoredSource("dhgate", createDhgateSource, { RECALL_DHGATE_SOURCE: "dhgate-copy" });

test("server.js wires Shoplazza and DHgate UCP recall sources beside Shopline", () => {
  const serverPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/server.js");
  const src = fs.readFileSync(serverPath, "utf8");
  assert.match(src, /recallUcpPlatformFeeds'\)\.createShoplazzaSource\(dbModuleForLaneDeadlines\.queryWithBudget\)/);
  assert.match(src, /recallUcpPlatformFeeds'\)\.createDhgateSource\(dbModuleForLaneDeadlines\.queryWithBudget\)/);
});

for (const [name, factory, flag, sourceEnvKey] of [
  ["shoplazza", createShoplazzaSource, "RECALL_SOURCE_SHOPLAZZA", "RECALL_SHOPLAZZA_SOURCE"],
  ["dhgate", createDhgateSource, "RECALL_SOURCE_DHGATE", "RECALL_DHGATE_SOURCE"],
]) {
  test(`${name}: requires explicit source env and enforces active snapshot, merchant, market, currency, and seller_may_show`, async () => {
    const env = { [flag]: "on" };
    const calls = [];
    const source = factory(async (...args) => { calls.push(args); return { rows: [] }; }, env);
    await source.search({ query: "usb_hub%10", market: "US" });
    assert.equal(calls.length, 0);

    for (const wrong of ['shopline-us:private', 'SHOPLINE-US:private', 'shopline-copy',
      name === 'dhgate' ? 'shoplazza-copy' : 'dhgate-copy', {}, '']) {
      env[sourceEnvKey] = wrong;
      await source.search({ query: 'usb hub', market: 'US' });
      assert.equal(calls.length, 0);
    }
    env[sourceEnvKey] = `${name}-us-prod`;
    await source.search({ query: "usb_hub%10", market: "US" });
    assert.equal(calls.length, 1);
    const [[sql, binds, options]] = calls;
    assert.deepEqual(binds, ["%usb\\_hub\\%10%", "US", "USD", "usb_hub%10", `${name}-us-prod`]);
    assert.equal(options.timeoutMs, source.timeoutMs);
    assert.match(sql, /p\.source = \$5 AND p\.mode = 'on'/);
    assert.match(sql, /s\.active AND NOT s\.merchant_feed/);
    assert.match(sql, /ms\.active AND ms\.merchant_feed/);
    assert.match(sql, /seller_may_show\(m\.seller_domain,/);
  });
}
