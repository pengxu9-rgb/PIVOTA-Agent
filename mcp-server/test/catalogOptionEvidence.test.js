// Two distinct exercises. The pure comparator receives the declared schema
// and complete observation contract. Wire tests supply only serialized vendor
// responses. Never pass expected decisions or the comparison intent as input.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import evidence from "../../src/services/catalogOptionEvidence.js";
import discovery from "../../src/services/catalogDiscovery.js";
import { incompleteCatalog } from "../src/catalogOptionProof.js";
import { matchCatalogProducts } from "../src/federatedCatalogMatch.js";
import { catalogItemsOf } from "../src/globalCatalogServeDoor.js";
import { createHostShopifyCatalogClient } from "../src/hostShopifyCatalogClient.js";
import { searchStorefront } from "../src/federatedStorefront.js";
import policy from "../../src/findProductsMulti/policy.js";

const cases = JSON.parse(readFileSync(new URL("./fixtures/matching-v2.json", import.meta.url)));
const market = "US", currency = "USD", sellerHost = "store.example";
const page = "https://" + sellerHost + "/products/tee";
const query = "Tee Large";

function typed(input) {
  const variants = Object.entries(input.rows).map(([id, fields]) => {
    const { label: title, ...rest } = fields;
    return { id, title, options: Object.entries(rest).map(([name, label]) => ({ name, label })) };
  });
  return { title: input.title, model: input.model, options: input.axes, variants, complete: input.allSiblings,
    coherent: input.sameSnapshot, variant_count: input.reportedSiblingCount };
}

test("all 55 candidate comparisons preserve witnesses, uncertainty and uniqueness under permuted inputs", () => {
  // Four policy denials and one unrelated product are outside comparison.
  const candidates = cases.filter(c => c.expect.product === "candidate");
  assert.equal(candidates.length, 55);
  for (const { id, input, query, expect } of candidates) {
    for (const reverse of [false, true]) {
      const p = typed(input);
      if (reverse) for (const v of p.variants.reverse()) v.options.reverse();
      const result = evidence.assess(query, p);
      assert.equal(result?.status, expect.requestedAttributes, id);
      assert.deepEqual(result.witnesses.map(v => v.id).sort(), [...expect.witnesses].sort(), id);
      assert.equal(result.choice?.id ?? null, expect.uniqueMatch, id);
    }
  }
});

const variant = (id, name, value) => ({
  id: "gid://shopify/ProductVariant/" + id, title: value, seller: { name: "Studio", domain: sellerHost }, url: page,
  options: [{ name, label: value }], price: { amount: 1299, currency }, availability: { available: true },
});
const product = () => ({ id: "gid://shopify/Product/456", title: "Tee", brand: "Studio",
  options: [{ name: "Size" }], variants: [variant(100001, "Size", "L")] });

async function fetchRows(source, row) {
  if (source === "shopify_global_catalog") {
    const client = createHostShopifyCatalogClient({ env: {}, profileUrl: "https://agent.example/profile",
      fetchImpl: async () => Response.json({ result: { structuredContent: {
        products: [row], ucp: { status: "success" }, pagination: { has_next_page: true },
      } } }) });
    return client.search({ query, market, currency, strictDiscovery: true });
  }
  return searchStorefront({ query, market, currency, sellerHost }, { fetchImpl: async (_, init) => {
    assert.match(JSON.parse(init.body).query, /options\s*\{\s*name/);
    return Response.json({ data: {
      localization: { country: { isoCode: market, currency: { isoCode: currency } } },
      shop: { id: "gid://shopify/Shop/7", primaryDomain: { host: sellerHost }, name: "Studio" },
      products: { nodes: [{ id: row.id, title: row.title, options: row.options, handle: "tee", vendor: "Studio",
        onlineStoreUrl: page, requiresSellingPlan: false, variants: { pageInfo: { hasNextPage: false },
          nodes: row.variants.map(v => ({ id: v.id, title: v.title, availableForSale: true,
            price: { amount: "12.99", currencyCode: currency },
            selectedOptions: v.options.map(o => ({ name: o.name, value: o.label })) })) } }] },
    } }, { headers: { "x-shopify-api-version": "2026-04" } });
  } });
}

test("both real adapters preserve independently declared Fit and fail closed on missing alias schema", async () => {
  for (const source of ["shopify_global_catalog", "shopify_storefront"]) {
    for (const options of [[{ name: "Size" }], [{ name: "Size" }, { name: "Fit" }], undefined, [], null]) {
      const row = { ...product(), variant_count: 1, options };
      const rows = await fetchRows(source, row);
      const [group] = matchCatalogProducts(rows, { query, source, market, currency, sellerHost });
      assert.equal(group.item.product_url, page);
      const native = { title: row.title, options, product_id: "tee", snapshot_id: "a", variant_count: 1,
        variants: [{ id: "L", snapshot_id: "a", selected_options: [{ name: "Size", value: "L" }] }] };
      const supported = options?.length === 1;
      assert.equal(discovery.strongCatalogMatch(query, native), supported);
      assert.equal(group.item.matched_shopify_variant_id, supported ? row.variants[0].id : undefined);
      assert.equal(group.item.catalog_list_price?.amount_minor, supported ? 1299 : undefined);
      assert.equal(catalogItemsOf(rows, { query, market, currency })[0].matched_shopify_variant_id,
        supported && source === "shopify_global_catalog" ? row.variants[0].id : undefined);
    }
  }
});

test("same product split across observations cannot establish a unique option", () => {
  const first = product(), other = { ...product(), variants: [variant(100002, "Size", "S")] };
  for (const rows of [[first, other], [other, first]]) {
    const groups = matchCatalogProducts(rows, { query, source: "shopify_global_catalog", market, currency });
    assert.equal(groups[incompleteCatalog], true);
    const [result] = groups;
    assert.equal(result.item.catalog_list_price, null);
    assert.equal(result.item.matched_shopify_variant_id, undefined);
    assert.ok(catalogItemsOf(rows, { query, currency }).every(r => !r.matched_shopify_variant_id));
  }
});

test("raw count, pagination and split handles block leads even outside the transport adapters", () => {
  const other = { ...variant(100002, "Size", "L"), url: page + "-other" };
  for (const extra of [{ variant_count: 101 }, { variants_page_info: { has_next_page: true } },
    { variants_page_info: { next_cursor: "next" } }, { variants: [...product().variants, other] }]) {
    const row = { ...product(), ...extra };
    const groups = matchCatalogProducts([row], { query, source: "shopify_global_catalog", market, currency });
    assert.equal(groups[incompleteCatalog], true);
    assert.ok(groups.length);
    const items = catalogItemsOf([row], { query, currency });
    assert.ok(items.length);
    for (const item of [...groups.map(g => g.item), ...items]) {
      assert.equal(item.matched_shopify_variant_id, undefined);
      assert.equal(item.catalog_list_price, null);
    }
    assert.equal(discovery.strongCatalogMatch(query, row), false);
  }
});

test("a matching sibling never rescues X-Large or X-Small for the smaller requested size", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED", prior = process.env[flag];
  t.after(() => { if (prior === undefined) delete process.env[flag]; else process.env[flag] = prior; });
  for (const enabled of ["0", "1"]) {
    process.env[flag] = enabled;
    for (const size of ["Large", "Small"]) {
      const exact = variant(100001, "Size", size), wrong = variant(100002, "Size", "X-" + size);
      for (const variants of [[exact, wrong], [wrong, exact]]) {
        for (const source of ["shopify_global_catalog", "shopify_storefront"]) {
          const rows = await fetchRows(source, { ...product(), variant_count: 2, variants });
          const [group] = matchCatalogProducts(rows,
            { query: "Tee " + size, source, market, currency, sellerHost });
          assert.equal(group.item.matched_shopify_variant_id, exact.id);
          assert.deepEqual(group.item.catalog_variants.map(v => v.shopify_variant_id), [exact.id]);
        }
      }
    }
  }
});

test("whole roles and values include seller-defined labels, never size substrings or computed equivalents", () => {
  for (const [role, wanted, offered, yes] of [
    ["Shoe Size","US 9","US 9",true], ["Shoe Size","US 9","UK 9",false],
    ["Shoe Size","US 9","US 9 Wide",false], ["Type","Regular","Regular",true],
    ["Title","Plum","Plum",true], ["Strap Drop","Short","Short",true],
    ["Size","Large","XL",false], ["Size","Small","X-Small",false], ["Size","Large","Youth L",false],
    ["Size","50ml","50 ml / 1.7oz",true], ["Size","50ml","50 ml / 100 ml",false],
    ["Size","50ml","2 x 25 ml",false], ["Size","50ml","1.7 fl oz",false],
    ["Shade","#02 Plum","Plum #02",true], ["Shade","#02 Plum","Plum #2",false],
    ["Shade","#02 Plum","Plum #02 Refill",false], ["Color","Red","Red / White",false],
    ["Color","Red or Blue","Red",false], ["Color","not Red","Red",false],
  ]) {
    const p = { ...product(), options: [{ name: role }], variants: [variant(100001,role,offered)] };
    const result = evidence.assess("Tee " + wanted, p);
    assert.equal(Boolean(result?.choice), yes, JSON.stringify([role,wanted,offered]));
  }
});

test("apparel audience in a delimited size does not suppress a parent or relax independent exclusions", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED", prior = process.env[flag];
  t.after(() => { if (prior === undefined) delete process.env[flag]; else process.env[flag] = prior; });
  process.env[flag] = "1";
  const query = "Tee #02 L";
  const { intent, adjustedPayload } = await policy.buildFindProductsMultiContext({
    payload: { search: { query, market } }, metadata: {}, generalCatalogHop: true,
  });
  function run(title, overrides = {}, generalCatalogHop = true) {
    const row = { product_id: "fixture", title: "Tee #02", price: 14, currency, variants: [{ title }], ...overrides };
    return policy.applyFindProductsMultiPolicy({ intent, requestPayload: adjustedPayload,
      rawUserQuery: query, generalCatalogHop, metadata: {}, response: { success: true, total: 1, products: [row] } });
  }
  const title = "Black / Adult / L";
  const parent = run(title);
  assert.equal(parent.products.length, 1);
  assert.equal(parent.metadata.search_decision.catalog_match, undefined);
  assert.equal(run(title, {}, false).products.length, 0);
  for (const blocked of ["Adult", "Black / Adult / S", "Black / Adult / Novelty", "Lingerie / Adult / L", "Black / Adult / L / Bra"]) {
    assert.equal(run(blocked).products.length, 0, blocked);
  }
  for (const field of ["title","description","product_type","tags","category"]) {
    for (const term of ["Adult","Intimates","Sexual Wellness","BDSM","Vibrator","Bridal Corset"]) {
      assert.equal(run(title, { [field]: field === "tags" ? [term] : term }).products.length, 0, field + term);
    }
  }
});

test("provider evidence stays with the response, market, source and exact siblings", async () => {
  for (const source of ["shopify_storefront", "shopify_global_catalog"]) {
    const args = { source, query, market, currency, sellerHost };
    const read = () => fetchRows(source, { ...product(), variant_count: 1 });
    const resolve = (rows, changes = {}) => matchCatalogProducts(rows, { ...args, ...changes })[0]?.item;
    const rows = await read();
    assert.equal(resolve(rows).matched_shopify_variant_id, rows[0].variants[0].id);
    assert.equal(resolve(rows, { source: source === "shopify_storefront" ? "shopify_global_catalog" :
      "shopify_storefront" }).matched_shopify_variant_id, undefined);
    for (const copy of [structuredClone(rows), JSON.parse(JSON.stringify(rows)), [{ ...rows[0] }]]) {
      Object.assign(copy[0], { variant_count: 1, complete: true, coherent: true, snapshot_id: "A" });
      assert.equal(resolve(copy).catalog_list_price, null);
      assert.equal(catalogItemsOf(copy, args)[0].matched_shopify_variant_id, undefined);
    }
    const other = await read();
    rows[0].variants[0] = other[0].variants[0];
    assert.equal(resolve(rows).catalog_list_price, null);
    other[0].variants[0].price.amount++;
    assert.equal(resolve(other).catalog_list_price, null);
    const current = await read();
    assert.equal(catalogItemsOf(current, { ...args, market: "CA" })[0].matched_shopify_variant_id, undefined);
  }
});

test("Global Catalog distinguishes a direct informational observation from a proven choice", async () => {
  const source = "shopify_global_catalog";
  const args = { query, market, currency, source };
  for (const changes of [
    {}, { variant_count: "1" }, { variant_count: 2 }, { variant_count: 1, variants_page_info: { has_next_page: true } },
    { variants_page_info: { has_next_page: false } }, { variant_count: 1, variants_page_info: { has_next_page: false, next_cursor: "x" } },
    { variant_count: 1, snapshot_id: "new", variants: [{ ...product().variants[0], snapshot_id: "old" }] },
  ]) {
    const rows = await fetchRows(source, { ...product(), ...changes });
    const results = matchCatalogProducts(rows, args);
    assert.equal(results[incompleteCatalog], true);
    assert.equal(results[0].item.catalog_list_price, null);
    assert.equal(results[0].item.catalog_variants[0].shopify_variant_id, product().variants[0].id);
    const legacy = catalogItemsOf(rows, args)[0];
    assert.equal(legacy.matched_shopify_variant_id, undefined);
    if (Object.keys(changes).length === 0) {
      assert.equal(legacy.observed_shopify_variant_id, product().variants[0].id);
      assert.equal(legacy.variant_coverage, "unknown");
      assert.equal(legacy.catalog_list_price.amount_minor, 1299);
      assert.equal((await import("../src/catalogOptionProof.js")).provenId(legacy), null);
    } else {
      assert.equal(legacy.catalog_list_price, null);
      assert.equal(legacy.observed_shopify_variant_id, undefined);
    }
    assert.equal(legacy.catalog_variants[0].catalog_list_price.amount_minor, 1299);
  }
  const rows = await fetchRows(source, { ...product(), variants_page_info: { has_next_page: false, has_previous_page: false } });
  assert.equal(matchCatalogProducts(rows, args)[0].item.matched_shopify_variant_id, product().variants[0].id);
});

test("native mapped options require source coverage, unique IDs, one observation and stock", () => {
  const blue = { variant_id: "b", options: { Color: "Blue" }, snapshot_id: "one" };
  const red = { variant_id: "r", options: { Color: "Red" }, snapshot_id: "one" };
  const row = { product_id: "shirt", title: "Tee", snapshot_id: "one", variant_count: 2, variants: [blue, red] };
  const decide = extra => discovery.catalogDecision("Tee Red", { ...row, ...extra });
  assert.equal(decide({}), "named");
  assert.equal(decide({ variants: [red, blue] }), "named");
  for (const change of [{ variants: [red] }, { variants_incomplete: true }, { snapshot_id: undefined },
    { variant_count: undefined }, { variant_count: 1 }, { variants_page_info: { has_next_page: true } },
    { offers: [{ variant_id: "r", availability: { in_stock: false } }] },
    ...[{ snapshot_id: "two" }, { snapshot_id: undefined }, { product_id: "other" }, { merchant_id: "other" },
      { availability: "sold_out" }, { variant_id: "b" }].map(x => ({ variants: [blue, { ...red, ...x }] }))]) {
    assert.equal(decide(change), "parent", JSON.stringify(change));
  }
});

test("each seller retains a sole informational listing without a live selection", async () => {
  const source = "shopify_global_catalog";
  const second = { ...variant(100002, "Size", "M"), seller: { name: "Other", domain: "other.example" },
    url: "https://other.example/products/tee" };
  const rows = await fetchRows(source, { ...product(), variant_count: 2, variants: [...product().variants, second] });
  const items = catalogItemsOf(rows, { query: "Tee", market, currency });
  assert.deepEqual(items.map(i => i.product_url), [page, second.url]);
  assert.ok(items.every(i => i.catalog_list_price.amount_minor === 1299 && !i.matched_shopify_variant_id));
});

test("a malformed duplicate removed before scoring cannot leave an apparently complete product", async () => {
  const source = "shopify_global_catalog", args = { source, market, currency, query };
  const intact = { ...product(), variant_count: 1 };
  const duplicate = { id: intact.id, variants: null };
  for (const strictDiscovery of [false, true]) {
    for (const products of [[intact], [intact, duplicate], [duplicate, intact]]) {
      const client = createHostShopifyCatalogClient({ env: {}, profileUrl: "https://agent.example/profile",
        fetchImpl: async () => Response.json({ result: { structuredContent: {
          ucp: { status: "success" }, products,
        } } }) });
      const rows = await client.search({ ...args, includeBrand: true, strictDiscovery });
      assert.equal(rows.length, 1);
      const projected = strictDiscovery ? matchCatalogProducts(rows, args)[0].item : catalogItemsOf(rows, args)[0];
      assert.equal(projected.product_url, page);
      assert.equal(projected.matched_shopify_variant_id, products.length === 1 ? intact.variants[0].id : undefined);
      assert.equal(projected.catalog_list_price?.amount_minor, products.length === 1 ? 1299 : undefined);
    }
  }
});

test("incompatible measurements, ambiguous ounces and non-merchandise options never bind", async () => {
  for (const [role, value, ask] of [["Size","50 ml / 5 g","50 ml"], ["Volume","50 ml / 5 g","50 ml / 5 g"],
    ["Deposit","Standard","Standard"], ["Subscription","Monthly","Monthly"],
    ["Warranty","1 Year","1 Year"], ["Type","Refundable Deposit","Refundable Deposit"]]) {
    const row = { ...product(), options: [{name:role}], variants:[variant(100001,role,value)], variant_count: 1 };
    assert.equal(evidence.assess("Tee " + ask,row).choice, null);
    const rows = await fetchRows("shopify_global_catalog", row);
    const [legacy] = catalogItemsOf(rows, {query:"Tee " + ask, market, currency});
    assert.equal(legacy.matched_shopify_variant_id, undefined);
    assert.equal(legacy.observed_shopify_variant_id, undefined);
  }
  const pair = [variant(100001,"Size","30 g / 1 oz"),variant(100002,"Size","30 ml / 1 fl oz")];
  for (const variants of [pair, [...pair].reverse()]) {
    assert.equal(evidence.assess("Tee 1 oz", {...product(),variants}).choice, null);
    assert.equal(evidence.assess("Tee 30 ml", {...product(),variants}).choice.id, pair[1].id);
  }
});

test("plain multi-option wire responses retain unique information but cannot start a live read", async () => {
  const source = "shopify_global_catalog";
  const { provenId } = await import("../src/catalogOptionProof.js");
  const wanted = variant(100001, "Color", "Red"), other = variant(100002, "Color", "Blue");
  for (const variants of [[other, wanted], [wanted, other]]) {
    const rows = await fetchRows(source, { ...product(), options: undefined, variants });
    const args = { source, query: "Tee Red", market, currency };
    const [item] = catalogItemsOf(rows,args);
    const grouped = matchCatalogProducts(rows,args)[0].item;
    for (const result of [item, grouped]) {
      assert.equal(result.observed_shopify_variant_id, wanted.id);
      assert.equal(result.matched_shopify_variant_id, undefined);
      assert.equal(result.catalog_variants[0].shopify_variant_id, wanted.id);
      assert.equal(provenId(result), null);
    }
    assert.equal(catalogItemsOf(structuredClone(rows),args)[0].observed_shopify_variant_id, undefined);
    assert.equal(catalogItemsOf(rows,{...args,market:"CA"})[0].observed_shopify_variant_id, undefined);
  }
});

test("sole listing retains informational attribution for ordinary trailing words", async () => {
  for (const [title, suffix] of [["Lip Tint","under $20"],["Lip Tint","review"],["Vitamin C Serum","30ml"],["Tote","bag"]]) {
    const row = {...product(), title, options:undefined, variants:[{...variant(100001,"Title","Default Title"), options:[]}]};
    const [item] = catalogItemsOf([row], {query:title+" "+suffix,market,currency});
    assert.equal(item.product_url,page);
    assert.equal(item.catalog_list_price.amount_minor,1299);
    assert.equal(item.catalog_available,true);
    assert.equal(item.matched_shopify_variant_id,undefined);
  }
});

test("sole observed listing only withholds the lead on a real option conflict", async () => {
  const { provenId } = await import("../src/catalogOptionProof.js");
  for (const [title, name, value, keep, withhold] of [
    ["Lip Tint", "Shade", "Plum", ["gift", "for dry lips", "in Plum", "shade Plum", "travel size", "30 ml", "Plum refill"], ["in Berry", "shade Orchid", "Fig"]],
    ["Runner", "Size", "US 9", ["size US 9", "in size US 9", "9", "for men", "wide", "size guide", "size chart"], ["size US 9.5", "US 10"]],
    ["Tee", "Size", "XL", ["Extra Large", "X-Large", "XL for men", "gift", "size inclusive"], ["Large", "size L"]],
    ["Runner", "Shoe Size", "US 9", ["2024", "2026", "US 9 2024", "size inclusive"], ["US 10", "size 10", "10", "size 2024"]],
    ["Coin Cell", "Size", "2016", ["2016", "size 2016"], ["2032", "2025", "size 2032"]],
    ["Coin Cell", "Size", "1632", ["1632"], ["2032", "2016"]],
    ["Lamp", "Finish", "Color Changing Glossy", ["color changing glossy", "finish color changing glossy", "Glossy Lamp"], ["finish matte"]],
    ["Lamp", "Style", "Color Changing 2 Pack", ["color changing 2 pack"], ["3 pack"]],
    ["Tee", "Size", "L", ["size inclusive", "size inclusive L", "size inclusive gift"], ["size inclusive XL", "size inclusive size XL"]],
    ["Tee", "Color", "Blue", ["color changing", "color changing gift", "colour changing blue"], ["color changing red"]],
    ["Tee", "Size", "One Size", ["size L", "size Large", "size inclusive"], []],
    ["Tee", "Color", "Gray", ["grey", "in the colour grey", "color changing"], ["green", "dark grey"]],
    ["Tee", "Colour", "Grey", ["gray", "in the color gray", "colour changing"], ["red", "green"]],
    ["Tee", "Color", "Dark Grey", ["dark gray", "Gray"], ["light grey", "White"]],
    ["Tee", "Color", "Navy", ["blue", "color blue"], ["red", "light blue"]],
    ["Tee", "Color", "Blue", ["navy", "colour navy"], ["grey", "dark green"]],
    ["Palette", "Shade", "#02 Grey", ["#02 Gray", "gray"], ["#03 Gray", "#02 Red"]],
    ["Tee", "Style", "Dark Grey", ["style dark grey", "style dark gray"], ["style light grey"]],
    ["Tee", "Style", "Grey", ["style grey", "in the style gray"], ["style black"]],
    ["Tee", "Finish", "Gray", ["finish grey", "finish gray"], ["finish black", "matte"]],
    ["Tee", "Type", "Heather Grey", ["type heather grey", "type heather gray"], ["type heather blue"]],
    ["Tee", "Material", "Grey", ["material grey", "material gray"], ["material wool"]],
    ["Tee", "Color", "Cream", ["L", "size Large", "in the colour Cream"], ["in the color Black", "Metallic"]],
    ["Serum", "Volume", "50 ml / 1.7 fl oz", ["50ml", "1.7 fl oz", "gift set"], ["30ml", "0.5 fl oz"]],
    ["Palette", "Shade", "#02 Fig", ["#02", "Fig", "Fig #02", "#02 Fig 2 Pack"], ["#03 Fig", "#02 Plum", "Plum"]],
    ["Palette", "Style", "Pack of 2", ["2 Pack", "set for gifting"], ["Pack of 8", "Refill"]],
    ["Runner", "Width", "Extra Wide", ["Extra Wide", "size US 9"], ["Wide", "Regular"]],
  ]) {
    for (const totals of [{}, { variant_count: 1 }]) {
      const v = variant(100001, name, value);
      v.url += "?variant=100001&shcgid=c&shclid=t";
      const rows = await fetchRows("shopify_global_catalog", { ...product(), title, ...totals, options: [{name}], variants:[v] });
      for (const suffix of [...keep, ...withhold]) {
        const query = title + " " + suffix;
        const [item] = catalogItemsOf(rows, {query,market,currency});
        const visible = keep.includes(suffix);
        assert.equal(item.catalog_list_price?.amount_minor, visible ? 1299 : undefined, query);
        assert.equal(item.catalog_available, visible ? true : null, query);
        assert.equal(item.product_url, visible ? v.url : undefined, query);
        assert.equal(item.shclid, visible ? "t" : undefined, query);
        assert.equal(item.catalog_variants[0].product_url, v.url);
        if (!evidence.assess(query, rows[0])?.choice) {
          assert.equal(item.matched_shopify_variant_id, undefined);
          assert.equal(item.observed_shopify_variant_id, undefined);
          assert.equal(provenId(item), null);
        }
      }
    }
  }
});

test("color spelling preserves the sole listing without selecting a variant or hiding a size conflict", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED", prior = process.env[flag];
  t.after(() => { if (prior == null) delete process.env[flag]; else process.env[flag] = prior; });
  const v = variant(100001, "Color", "Gray");
  v.options.push({ name: "Size", label: "L" });
  const source = "shopify_global_catalog";
  const { provenId } = await import("../src/catalogOptionProof.js");
  // A product claim is only set aside when no value on the listing prints it.
  const claim = variant(100001, "Color", "Pink");
  claim.options.push({ name: "Finish", label: "Matte Color Changing" });
  const [glow] = catalogItemsOf(await fetchRows(source, { ...product(), options: undefined, variants: [claim] }),
    { query: "Tee Matte Color Changing", market, currency });
  assert.equal(glow.catalog_list_price?.amount_minor, 1299);
  for (const enabled of ["0", "1"]) {
    process.env[flag] = enabled;
    const rows = await fetchRows(source, { ...product(), options: undefined, variant_count: 1, variants: [v] });
    const listing = query => catalogItemsOf(rows, {query, market, currency})[0];
    for (const suffix of ["Grey L", "L Grey"]) {
      const query = "Tee " + suffix;
      const item = listing(query);
      assert.equal(item.catalog_list_price.amount_minor, 1299);
      assert.equal(item.observed_shopify_variant_id, undefined);
      assert.equal(item.matched_shopify_variant_id, undefined);
      assert.equal(provenId(item), null);
      assert.equal(evidence.assess(query, rows[0]).choice, null);
    }
    for (const suffix of ["Grey 2024", "2024 Grey", "Grey L 2024", "Grey size inclusive", "color changing L"]) {
      assert.equal(listing("Tee " + suffix).catalog_list_price?.amount_minor, 1299, suffix);
    }
    for (const suffix of ["Grey XL", "XL Grey", "Blue L", "Grey size inclusive XL", "color changing XL"]) {
      assert.equal(listing("Tee " + suffix).catalog_list_price, null, suffix);
    }
    // An exact match is proof only when the seller also named its options.
    assert.equal(provenId(listing("Tee Gray L")), null);
    const declared = await fetchRows(source, { ...product(), options: [{ name: "Color" }, { name: "Size" }], variant_count: 1, variants: [v] });
    for (const [asked, proof] of [["Gray L", "100001"], ["Grey L", null]]) {
      const query = "Tee " + asked, [item] = catalogItemsOf(declared, { query, market, currency });
      assert.equal(provenId(item), proof);
      assert.equal(Object.hasOwn(item, "requested_option_confirmed"), false);
    }
    assert.equal(rows[0].variants[0].options[0].label, "Gray");
  }
});

test("a matching dimension cannot erase a color or size conflict in either order", async () => {
  const v = variant(100001, "Color", "Black");
  v.options.push({ name: "Size", label: "L" });
  const rows = await fetchRows("shopify_global_catalog", { ...product(), options: undefined, variants: [v] });
  for (const suffix of ["White L", "L White", "Black XL", "XL Black", "Black size XL", "in the color White"]) {
    const [item] = catalogItemsOf(rows, {query: "Tee " + suffix, market, currency});
    assert.equal(item.catalog_list_price, null, suffix);
    assert.equal(item.catalog_available, null, suffix);
    assert.equal(item.catalog_variants[0].catalog_list_price.amount_minor, 1299);
  }
});

test("approved catalog adapters share weak subject matching without option or brand expansion", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED", prior = process.env[flag];
  t.after(() => { if (prior == null) delete process.env[flag]; else process.env[flag] = prior; });
  for (const source of ["shopify_global_catalog", "shopify_storefront"]) {
    for (const [query,title,visible] of [
      ["running shoes","Trail Sneakers",true], ["couch","Sofa",true], ["dress","Dresses",true],
      ["boots","Boot",true], ["backpacks","Rucksack",true], ["t-shirt","Tee",true],
      ["dress","Dresser",false], ["couch","Sofa Cover",false], ["sneakers","Running Shoe Cleaner",false],
      ["running shoes","Sneaker Laces",false], ["couch #02","Sofa",false], ["green couch","Blue Sofa",false],
      ["battery","Case for Batteries",false], ["not sneakers","Running Shoe",false],
      ["sofa","Desk",false], ["couch XL","Sofa",false],
    ]) {
      const rows = await fetchRows(source, { ...product(), title, variant_count: 1, variants:[variant(100001,"Size","L")] });
      const args = { source, query, market, currency, sellerHost };
      process.env[flag] = "0";
      assert.equal(matchCatalogProducts(rows,args).length,0,query);
      process.env[flag] = "1";
      const results = matchCatalogProducts(rows,args);
      assert.equal(results.length, Number(visible), source + "/" + query + "/" + title);
      if (!visible) continue;
      const {item} = results[0];
      assert.equal(item.catalog_list_price, null);
      assert.equal(item.matched_shopify_variant_id, undefined);
      assert.equal(item.observed_shopify_variant_id, undefined);
      assert.equal(item.product_url, page);
      assert.equal(matchCatalogProducts(rows,{...args,brand:"Other"}).length,0);
      assert.equal(matchCatalogProducts(rows,{...args,sellerHost:"other.example"}).length,0);
    }
  }
});
