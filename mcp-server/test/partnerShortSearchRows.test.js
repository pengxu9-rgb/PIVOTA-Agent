import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createCommerceToolSurface } from "../src/commerceToolSurface.js";
import { createRemoteMcpAdapter } from "../src/remoteMcpAdapter.js";
import {
  ANSWER_MAX_CHARS,
  INGREDIENTS_NOTE,
  partnerSearchAnswerSurface,
  shouldUseShortRows,
} from "../src/partnerSearchAnswer.js";

const RAW = JSON.parse(readFileSync(new URL("./fixtures/live_search_raw.json", import.meta.url), "utf8"));

test("shouldUseShortRows defaults off and activates only for named agent_id, mcp_oauth, or *", () => {
  assert.equal(shouldUseShortRows({ agent_id: "ag_1" }, {}), false);
  assert.equal(
    shouldUseShortRows({ agent_id: "ag_1" }, { PARTNER_SHORT_ANSWERS_AGENT_IDS: "ag_2, ag_3" }),
    false,
  );
  assert.equal(
    shouldUseShortRows({ agent_id: "ag_2" }, { PARTNER_SHORT_ANSWERS_AGENT_IDS: "ag_2, ag_3" }),
    true,
  );
  assert.equal(
    shouldUseShortRows(
      { identity_source: "mcp_oauth" },
      { PARTNER_SHORT_ANSWERS_AGENT_IDS: "mcp_oauth" },
    ),
    true,
  );
  assert.equal(shouldUseShortRows({}, { PARTNER_SHORT_ANSWERS_AGENT_IDS: "*" }), true);
});

test("20-product captured search shrinks from >140 KB to <50 KB for enrolled agents while staying untouched for unenrolled agents", async () => {
  const twenty = Array.from({ length: 20 }, (_, i) => {
    const base = structuredClone(RAW.products[i % RAW.products.length]);
    return {
      ...base,
      product_id: `prod_${i}`,
      price: 24 + i,
      currency: "USD",
      destination_url: `https://www.glowshop.example/products/niacinamide-serum-${i}?pvt_click_id=clk_${i}&utm_source=pivota&variant=998877`,
      pdp_ingredients_raw: "Water, Niacinamide, Glycerin, Panthenol",
      variants: [
        { variant_id: "111", title: "30 ml", price: 24 + i, currency: "USD" },
        { variant_id: "222", title: "60 ml", price: 38 + i, currency: "USD" },
      ],
    };
  });
  const envelope = { ...RAW, products: twenty, results: twenty };
  const baseSurface = createCommerceToolSurface({ execute: async () => structuredClone(envelope) }, { cache: false });
  const env = { PARTNER_SHORT_ANSWERS_AGENT_IDS: "ag_short" };
  const wrapped = partnerSearchAnswerSurface(baseSurface, { env });

  const callAs = async (agentId) => {
    const adapter = createRemoteMcpAdapter(wrapped, {
      allowUnauthenticated: false,
      authenticate: async () => ({ ok: true, sessionContext: { agent_id: agentId } }),
    });
    const { body } = await adapter.handleJsonRpc({
      headers: { authorization: "Bearer test" },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_catalog", arguments: { query: "niacinamide serum", market: "US", page_size: 20 } },
      },
    });
    assert.notEqual(body.result.isError, true);
    return body.result.content[0].text;
  };

  const fullText = await callAs("ag_legacy");
  const shortText = await callAs("ag_short");

  assert.ok(fullText.length > 100_000, `expected legacy 20-row payload >100 KB, got ${fullText.length}`);
  assert.ok(shortText.length <= ANSWER_MAX_CHARS, `expected compact payload <= ${ANSWER_MAX_CHARS}, got ${shortText.length}`);
  assert.ok(shortText.length < 35_000, `expected compact payload <35 KB, got ${shortText.length}`);

  const parsedShort = JSON.parse(shortText);
  assert.equal(parsedShort.products.length, 20);
  assert.equal(parsedShort.products_note, INGREDIENTS_NOTE);
  assert.equal(parsedShort.products[0].product_url, "https://www.glowshop.example/products/niacinamide-serum-0");
  assert.equal(parsedShort.products[0].merchant_domain, "www.glowshop.example");
  assert.deepEqual(parsedShort.products[0].option_names, ["30 ml", "60 ml"]);
  assert.equal(parsedShort.products[0].seed_data, undefined);
});
