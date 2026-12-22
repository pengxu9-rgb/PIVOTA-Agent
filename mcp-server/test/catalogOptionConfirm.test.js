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
    for (const suffix of [other, "in " + other]) {
      const { partner } = await both("Lip Tint " + suffix, p);
      assert.equal(partner.catalog_list_price, null, suffix);
      assert.equal(partner.requested_option_confirmed, undefined);
    }
    // Only the whole request counts. With another word it is unconfirmed, as on main.
    const { partner } = await both("Lip Tint " + other + " gift", p);
    assert.equal(partner.catalog_list_price.amount_minor, 1299, other);
    assert.equal(partner.requested_option_confirmed, false, other);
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

test("the buyer's own spelling of this row keeps its price; only another whole listed value withholds it", async () => {
  // [title, row, listed values, kept and confirmed, kept but unconfirmed, withheld]
  const sizes = { Size: ["S", "M", "L", "XL"] };
  for (const [title, row, listed, agree, unconfirmed, withheld] of [
    ["Tee", { Size: "XL" }, sizes, ["extra large", "x large", "x-large", "xl", "XL", "size extra large", "size xl"], [],
      ["large", "l", "size l", "small", "medium"]],
    ["Tee", { Size: "XS" }, { Size: ["XS", "S", "M"] }, ["extra small", "x small", "xs"], [], ["small", "s"]],
    ["Tee", { Size: "XXL" }, { Size: ["L", "XL", "XXL"] }, ["2x large", "xx large", "extra extra large", "xx-large"], [],
      ["extra large", "x large", "large"]],
    ["Tee", { Size: "X-Large" }, { Size: ["Large", "X-Large"] }, ["extra large", "xl"], [], ["large"]],
    ["Jeans", { Size: "Tall L" }, { Size: ["L", "Tall L"] }, ["tall large", "tall l"], [], ["large", "l"]],
    ["Jeans", { Size: "Petite S" }, { Size: ["S", "Petite S"] }, ["petite small"], [], ["small"]],
    ["Tee", { Size: "M" }, { Size: ["S", "M", "L"] }, ["size m", "med", "medium", "size medium"], [], ["size l"]],
    ["Runner", { Size: "9" }, { Size: ["8", "9", "10"] }, ["size 9", "9"], [], ["size 10", "8"]],
    ["Sneaker", { Size: "9" }, { Size: ["8", "9", "US 9"] }, ["9"], [], ["us 9"]],
    ["Ring", { "Ring Size": "7" }, { "Ring Size": ["6", "7", "7.5"] }, ["size 7"], [], ["7.5"]],
    ["Sheet Set", { Size: "Queen" }, { Size: ["Full", "Queen", "King"] }, ["queen size", "queen"], [], ["king", "king size"]],
    ["Sheet Set", { Size: "California King" }, { Size: ["Queen", "King", "California King"] }, ["california king"],
      ["cal king"], ["king"]],
    ["Mug", { Size: "12oz" }, { Size: ["12oz", "16oz"] }, ["12 ounce", "12 oz"], [], ["16 ounce", "16oz"]],
    ["Socks", { Size: "3 Pack" }, { Size: ["1 Pack", "3 Pack", "6 Pack"] }, ["pack of 3", "3-pack"], [], ["pack of 6"]],
    ["Candle", { Pack: "2-Pack" }, { Pack: ["1-Pack", "2-Pack", "3-Pack"] }, ["2 pack", "pack of 2"], [], ["3 pack"]],
    ["Jersey", { Size: "L", Number: "23" }, { Size: ["S", "M", "L"], Number: ["10", "23"] },
      ["23", "#23", "number 23", "l 23", "large #23"], [], ["10", "#10", "number 10", "m 23", "medium"]],
    ["Lip Liner", { Number: "5" }, { Number: ["4", "5", "6"] }, ["5", "#5", "no 5", "number 5", "shade 5"], ["5 gift", "no 5 gift"],
      ["4", "#6", "no 6"]],
    ["Tee", { Color: "Navy" }, { Color: ["Navy", "Navy Stripe"] }, ["navy"], [], ["navy stripe"]],
    ["Tee", { Color: "Jet Black" }, { Color: ["Black", "Jet Black"] }, ["jet black"], [], ["black"]],
    ["Tee", { Color: "Black", Size: "XL" }, { Color: ["Black", "White"], Size: ["L", "XL"] },
      ["black extra large", "black x large", "xl black"], [], ["white xl", "white extra large", "black large"]],
    ["Ring", { Color: "Rose Gold" }, { Color: ["Rose", "Gold", "Rose Gold"] }, ["rose gold"], ["gold rose"], ["rose", "gold"]],
    // Values are whole words, two readings are no reading, and "large" may mean "Large Jar".
    ["Tee", { Color: "Black", Size: "L" }, { Color: ["Black", "Red"], Size: ["S", "L"] }, ["black l"], ["reds"], ["red s", "red"]],
    ["Sheet Set", { Size: "Queen" }, { Size: ["Queen", "Queen Size", "King"] }, ["queen size", "queen"], [], ["king"]],
    ["Candle", { Size: "Large Jar" }, { Size: ["Large", "Large Jar"] }, ["large jar"], ["large"], []],
    ["Hat", { Size: "One Size" }, { Size: ["One Size"] }, ["one size", "in one size", "size one size"], ["one"], []],
    ["Tee", { Size: "One Size" }, { Size: ["One Size", "Plus Size"] }, ["one size"], [], ["plus size", "size plus size"]],
    ["Phone Case", { Model: "iPhone 15 Pro" }, { Model: ["iPhone 15", "iPhone 15 Pro"] }, ["for iphone 15 pro"], [],
      ["iphone 15", "for iphone 15"]],
  ]) {
    const p = listing(title, [row], named(listed));
    for (const [words, price, flag] of [
      ...agree.map(w => [w, 1299, undefined]), ...unconfirmed.map(w => [w, 1299, false]), ...withheld.map(w => [w, null, undefined]),
    ]) {
      const { partner } = await both(title + " " + words, p);
      const label = title + " " + words + " on " + Object.values(row).join("/");
      assert.equal(partner.catalog_list_price?.amount_minor ?? null, price, label);
      assert.equal(partner.requested_option_confirmed, flag, label);
      assert.equal(partner.product_url, url, label);
    }
  }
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

test("reading a request that matches nothing stops early, however many values are listed", { timeout: 5000 }, () => {
  const axes = Array.from({ length: 8 }, (_, i) => "Axis " + i);
  const product = { title: "Tee", brand: "Studio",
    options: axes.map(name => ({ name, values: Array.from({ length: 12 }, (_, k) => ({ label: Array(k + 1).fill("x").join(" ") })) })),
    variants: [{ id: "v1", options: axes.map((name, i) => ({ name, label: "own " + i })) }] };
  const started = Date.now();
  assert.equal(evidence.listingConflict("Tee " + Array(10).fill("x").join(" ") + " y", product, product.variants[0]), false);
  assert.equal(evidence.listingAgrees("Tee x y", product, product.variants[0]), false);
  assert.ok(Date.now() - started < 1000, "took " + (Date.now() - started) + " ms");
});
