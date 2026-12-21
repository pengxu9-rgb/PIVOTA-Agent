// A source can lose an option, or return one row of many. Neither may raise
// confidence. Products follow Shopify's documented search shape, in which
// product options are inferred and "might not always be present".
import test from "node:test";
import assert from "node:assert/strict";
import evidence from "../../src/services/catalogOptionEvidence.js";
import { provenId } from "../src/catalogOptionProof.js";
import { matchCatalogProducts } from "../src/federatedCatalogMatch.js";
import { catalogItemsOf } from "../src/globalCatalogServeDoor.js";
import { createHostShopifyCatalogClient } from "../src/hostShopifyCatalogClient.js";

const market = "US", currency = "USD", source = "shopify_global_catalog";
const url = "https://store.example/products/item";
const ended = { variants_page_info: { has_next_page: false, has_previous_page: false } };
const named = axes => ({ options: Object.entries(axes).map(([name, values]) => ({
  name, ...(values ? { values: values.map(label => ({ label })) } : {}) })) });
const listing = (title, rows, extra = {}) => ({ id: "gid://shopify/Product/77", title, brand: "Studio",
  variants: rows.map((o, i) => ({
    id: "gid://shopify/ProductVariant/" + (100001 + i), title: Object.values(o).join(" / "), url,
    seller: { name: "Studio", domain: "store.example" }, price: { amount: 1299 + i, currency },
    availability: { available: true }, options: Object.entries(o).map(([name, label]) => ({ name, label })),
  })), ...extra });

async function both(query, product) {
  const { search } = createHostShopifyCatalogClient({ env: {}, profileUrl: "https://agent.example/profile",
    fetchImpl: async () => Response.json({ result: { structuredContent: { ucp: { status: "success" }, products: [product] } } }) });
  const partner = catalogItemsOf(await search({ query, market, currency, includeBrand: true }), { query, market, currency })[0];
  const rows = await search({ query, market, currency, strictDiscovery: true });
  return { partner, federated: matchCatalogProducts(rows, { query, source, market, currency })[0]?.item };
}
const first = "gid://shopify/ProductVariant/100001";

test("a dropped Fit option is never a confirmed match, whichever way the size is written", async () => {
  for (const size of ["L", "Large"]) {
    for (const [extra, confirmed] of [
      [{ ...ended, ...named({ Size: ["L"] }) }, true],
      [{ ...ended, ...named({ Size: null }) }, true],
      [{ ...ended, ...named({ Size: ["L"], Fit: ["Youth"] }) }, false],
      [ended, false], [{ ...ended, options: [] }, false], [{ ...ended, options: null }, false], [{}, false],
    ]) {
      const { partner, federated } = await both("Tee " + size, listing("Tee", [{ Size: "L" }], extra));
      for (const item of [partner, federated]) {
        assert.equal(item.matched_shopify_variant_id, confirmed ? first : undefined, size + JSON.stringify(extra));
        if (item.observed_shopify_variant_id) assert.equal(item.variant_coverage, "unknown");
      }
      assert.equal(provenId(partner), confirmed ? "100001" : null);
      // Losing the confirmation must not lose the listing.
      assert.equal(partner.product_url, url);
      assert.equal(partner.catalog_list_price.amount_minor, 1299);
    }
  }
});

test("a listed value on no returned row proves missing siblings", async () => {
  const rows = [{ Color: "Plum" }], q = "Lip Tint Plum";
  const all = await both(q, listing("Lip Tint", rows, { ...ended, ...named({ Color: ["Plum"] }) }));
  const some = await both(q, listing("Lip Tint", rows, { ...ended, ...named({ Color: ["Plum", "Coral"] }) }));
  for (const k of ["partner", "federated"]) {
    assert.equal(all[k].matched_shopify_variant_id, first);
    assert.equal(some[k].matched_shopify_variant_id, undefined);
    assert.equal(some[k].observed_shopify_variant_id, first);
  }
});

test("a value the seller lists elsewhere withholds this row's price without any color vocabulary", async () => {
  // Deliberately includes words no fixed list would hold.
  for (const other of ["Coral", "Teal", "Nude", "Grey", "Zzyzx Dusk", "Rose Gold", "#07 Mauve"]) {
    const p = listing("Lip Tint", [{ Color: "Plum" }], named({ Color: ["Plum", other] }));
    for (const suffix of [other, "in " + other, other + " gift"]) {
      const { partner } = await both("Lip Tint " + suffix, p);
      assert.equal(partner.catalog_list_price, null, suffix);
      assert.equal(partner.requested_option_confirmed, undefined);
    }
    assert.equal((await both("Lip Tint Plum", p)).partner.catalog_list_price.amount_minor, 1299);
    assert.equal((await both("Lip Tint", p)).partner.catalog_list_price.amount_minor, 1299);
  }
  // The row's own longer value wins over a shorter one listed beside it.
  const gold = listing("Ring", [{ Color: "Rose Gold" }], named({ Color: ["Rose", "Gold", "Rose Gold"] }));
  assert.equal((await both("Ring Rose Gold", gold)).partner.catalog_list_price.amount_minor, 1299);
  // An uncertain code spelling is not a conflict.
  const code = listing("Lip Oil", [{ Shade: "#2 Plum" }], named({ Shade: ["#2 Plum", "#3 Fig"] }));
  assert.equal((await both("Lip Oil #02", code)).partner.catalog_list_price.amount_minor, 1299);
  assert.equal((await both("Lip Oil #3 Fig", code)).partner.catalog_list_price, null);
});

test("a kept sole listing says when it does not confirm the request", async () => {
  const p = listing("Lip Tint", [{ Color: "Plum" }]);
  for (const suffix of ["Coral", "Teal", "for dry lips", "gift", "Plum gift", "Plum or Fig"]) {
    const { partner } = await both("Lip Tint " + suffix, p);
    assert.equal(partner.catalog_list_price.amount_minor, 1299, suffix);
    assert.equal(partner.requested_option_confirmed, false, suffix);
    assert.equal(partner.observed_shopify_variant_id, undefined);
  }
  for (const query of ["Lip Tint", "Studio Lip Tint", "Lip Tint Plum", "Lip Tint in Plum", "lip gloss"]) {
    const { partner } = await both(query, p);
    assert.equal(partner.catalog_list_price.amount_minor, 1299, query);
    assert.equal(Object.hasOwn(partner, "requested_option_confirmed"), false, query);
  }
});

test("removing evidence never adds a confirmed match", () => {
  const values = { Color: ["Plum", "Coral", "Teal"], Size: ["S", "M", "L"], Fit: ["Youth", "Adult"], Finish: ["Matte", "Satin"] };
  let seed = 11, confirmed = 0;
  const pick = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const chosen = (query, p) => {
    const choice = evidence.assess(query, p)?.choice;
    return choice && evidence.coverage(p) === "complete" && evidence.confirmable(p) ? choice.id : null;
  };
  for (let n = 0; n < 4000; n++) {
    const axes = Object.keys(values).slice(pick(3)).slice(0, 1 + pick(3)), rows = new Map();
    for (let i = 0; i <= pick(4); i++) {
      const o = Object.fromEntries(axes.map(a => [a, values[a][pick(values[a].length)]]));
      rows.set(JSON.stringify(o), o);
    }
    const list = [...rows.values()], wanted = list[pick(list.length)];
    const query = "Tee " + axes.slice(0, 1 + pick(axes.length)).map(a => wanted[a]).join(" ");
    const full = listing("Tee", list, { variant_count: list.length,
      ...named(Object.fromEntries(axes.map(a => [a, [...new Set(list.map(o => o[a]))]]))) });
    const before = chosen(query, full);
    confirmed += Boolean(before);
    const lost = axes.at(-1), damaged = [
      p => p.variants.forEach(v => { v.options = v.options.filter(o => o.name !== lost); }),
      p => { delete p.options; p.variants.forEach(v => { v.options = v.options.filter(o => o.name !== lost); }); },
      p => { delete p.options; }, p => p.variants.pop(), p => { p.variants.pop(); delete p.variant_count; },
      p => { p.variants[0].options[0].label = ""; },
    ];
    for (const [i, damage] of damaged.entries()) {
      const p = structuredClone(full);
      damage(p);
      const after = p.variants.length ? chosen(query, p) : null;
      assert.ok(after === null || after === before, [n, i, query].join(" "));
    }
  }
  assert.ok(confirmed > 500, "the property must exercise real matches: " + confirmed);
});
