// Release contract for discovery. All fixtures and responses are synthetic.
// A future matcher gets query + input only. Never send intentForComparison or
// expect to a parser, provider, ranking function or production consumer.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import policy from "../../src/findProductsMulti/policy.js";
import affiliate from "../../src/services/recallAffiliate.js";
import { parseUcpItemId, findRealVariant } from "../src/ucpVariantIds.js";
import discovery from "../../src/services/catalogDiscovery.js";
import { matchCatalogProducts } from "../src/federatedCatalogMatch.js";
import { federatedCatalogSurface } from "../src/federatedDiscovery.js";
import { createHostShopifyCatalogClient } from "../src/hostShopifyCatalogClient.js";
import { searchStorefront } from "../src/federatedStorefront.js";
import { catalogItemsOf, createGlobalCatalogServe, globalCatalogServeSurface } from "../src/globalCatalogServeDoor.js";
import { recallServeSurface } from "../src/recallServeDoor.js";
import { DEFER_OVERLAY, verifyShortlist } from "../src/recallLive.js";
import { offerKeyOf, createRecallBroker } from "../src/recallBroker.js";
import { shapeUcpProduct } from "../src/ucpResponseShaper.js";
import { carryPrimaryDecision, primaryAllowsSupplement } from "../src/catalogPrimaryDecision.js";

const cases = JSON.parse(readFileSync(new URL("./fixtures/matching-v2.json", import.meta.url), "utf8"));
const byId = new Map(cases.map(c => [c.id, c]));
const market = "US", currency = "USD", domain = "store.example.com";
const parent = "https://" + domain + "/products/serum";
const title = "Liquid Blush Serum";
const agent = "agent_01abcdeffedcba23";
const globalSource = "shopify_global_catalog", storeSource = "shopify_storefront";
const strict = process.env.MATCH_CONTRACT_STRICT === "1";
const wire = value => JSON.parse(JSON.stringify(value));

function flag(t, on) {
  const name = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const before = process.env[name];
  t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  process.env[name] = on ? "1" : "0";
}

// Keep known failures visible. A fix may remove a failure but no new case,
// source or failure type can be absorbed by the baseline. Strict mode has no exceptions.
function checkGaps(t, actual, allowed) {
  const unexpected = {};
  for (const [name, ids] of Object.entries(actual)) {
    if (ids.length) t.diagnostic(name + " " + ids.join(", "));
    const added = ids.filter(id => strict || !allowed[name]?.includes(id));
    if (added.length) unexpected[name] = added;
  }
  assert.deepEqual(unexpected, {});
}

function validateDecision({ input, intentForComparison, expect: e }) {
  const { witnesses, uniqueMatch, requestedAttributes, view } = e;
  assert.ok(e.reason?.length);
  if (intentForComparison === null || input.sameSnapshot === false) assert.equal(requestedAttributes, "unknown");
  if (requestedAttributes === "not_requested") assert.deepEqual(intentForComparison, {});
  if (e.product === "candidate" && ["unknown", "not_requested", "supported"].includes(requestedAttributes)
      && input.parentLink !== false && !uniqueMatch) assert.equal(view, "parent");
  assert.ok(["parent", "variant", "omit"].includes(view));
  assert.ok(["candidate", "suppressed", "different"].includes(e.product));
  assert.ok(["unknown", "not_requested", "supported", "contradicted", "suppressed", "not_applicable"].includes(requestedAttributes));
  assert.equal(new Set(witnesses).size, witnesses.length);
  assert.equal(witnesses.length > 0, requestedAttributes === "supported");
  for (const id of witnesses) assert.ok(Object.hasOwn(input.rows, id));
  if (input.grantAtProjection === false || input.sellerAllowed === false || input.market === "CA") {
    assert.equal(e.product, "suppressed");
    assert.equal(requestedAttributes, "suppressed");
  }
  if (e.product !== "candidate" || requestedAttributes === "contradicted" || input.parentLink === false) {
    assert.equal(view, "omit");
  }
  assert.equal(view === "variant", uniqueMatch !== null);
  if (uniqueMatch !== null) {
    assert.deepEqual(witnesses, [uniqueMatch]);
    assert.ok(input.axes?.length && input.allSiblings !== false && input.sameSnapshot !== false);
    assert.ok(Object.keys(intentForComparison).length);
    assert.ok(!input.reportedSiblingCount || input.reportedSiblingCount === Object.keys(input.rows).length);
    for (const axis of input.axes) {
      assert.ok(Object.hasOwn(input.rows[uniqueMatch], axis));
      assert.ok(Object.hasOwn(intentForComparison, axis));
    }
  }
}

test("M01–M44 and paired cases separate product, option evidence, uniqueness and visibility", () => {
  assert.equal(byId.size, 60);
  assert.equal(cases.length, byId.size);
  for (let i = 1; i <= 44; i++) assert.ok(byId.has("M" + String(i).padStart(2, "0")));
  for (const c of cases) validateDecision(c);
  for (const id of ["M03", "M11", "M12", "M13", "M14", "M15"]) {
    const original = byId.get(id), explicit = byId.get(id + "b");
    assert.deepEqual(original.input, explicit.input);
    assert.equal(original.expect.requestedAttributes, "unknown");
    assert.equal(explicit.expect.requestedAttributes, "contradicted");
  }
  for (const id of ["M21b", "M29b"]) {
    assert.deepEqual(byId.get(id).input.rows, byId.get("M29").input.rows);
    assert.equal(byId.get(id).expect.uniqueMatch, null);
  }
  assert.equal(byId.get("M29").expect.uniqueMatch, "v1");
  assert.deepEqual(byId.get("M20b").expect, byId.get("M20c").expect);
  assert.deepEqual(byId.get("M35").expect.witnesses, ["v1", "v2"]);
  assert.equal(byId.get("M35").expect.uniqueMatch, null);
});

test("P17 reject deliberately corrupted expectations without invoking the scorer", () => {
  for (const id of ["M21", "M21b", "M29b", "M35", "M36", "M39", "M44c", "M44g"]) {
    const copy = structuredClone(byId.get(id));
    Object.assign(copy.expect, { view: "variant", uniqueMatch: "v1" });
    assert.throws(() => validateDecision(copy), assert.AssertionError, id);
  }
});

function productOf(input) {
  return {
    id: "gid://shopify/Product/123456", title: input.title, brand: "Example",
    variants: Object.entries(input.rows).map(([id, fields]) => {
      const number = 110000 + Number(id.slice(1));
      const { label, ...values } = fields;
      return {
        id: "gid://shopify/ProductVariant/" + number,
        title: label ?? Object.values(values).join(" / "),
        seller: { name: "Store", domain }, url: parent,
        options: Object.entries(values).map(([name, label]) => ({ name, label })),
        price: { amount: number - 109000, currency }, availability: { available: true },
      };
    }),
  };
}

function nativeRow(p) {
  return { title: p.title, brand: p.brand, options: p.options, variants: p.variants.map(v => ({
    id: v.id.split("/").pop(), title: v.title, selected_options: v.options.map(({ name, label }) => ({ name, value: label })),
  })) };
}

// Counterfactual control for every native row, independent of the expected
// label. This models a source explicitly reporting an exhaustive first page
// and one correlated snapshot. It must never replace the stripped-row probe.
function fullNative(row) {
  return { ...row, product_id: "fixture", snapshot_id: "rev-A",
    variants_page_info: { has_previous_page: false, has_next_page: false },
    variants: row.variants.map(v => ({ ...v, snapshot_id: "rev-A" })) };
}

// Only compare observable legacy behavior. A strong native product decision
// can stop search. It does NOT prove a selected variant. A provider's top-level
// price identifies a surviving option. Native rows can include declared seller
// option names. Neither scorer receives fixture completeness or snapshot hints.
function collectGaps(on) {
  const gaps = {};
  const record = (name, id) => (gaps[name] ??= []).push(id);
  for (const { id, input, query, expect: e } of cases) {
    // These decisions belong to policy or projection, outside the three scorers.
    if (e.product === "suppressed" || input.parentLink === false) continue;
    const product = productOf(input);
    const products = [product];
    const shouldShow = e.view !== "omit";
    // Exercise the separately declared product option names when available.
    // Without that wire field a lone L cannot distinguish Size from Size + lost Fit.
    const native = nativeRow(product);
    if (input.axes) native.options = input.axes.map(name => ({ name }));
    const strong = discovery.strongCatalogMatch(query, native);
    if (on && strong && !e.uniqueMatch && e.requestedAttributes !== "not_requested") record("primaryStop", id);
    const observed = discovery.strongCatalogMatch(query, fullNative(native));
    if (e.view === "parent") {
      const legacy = catalogItemsOf(products, { query, market, currency })[0];
      if (legacy?.matched_shopify_variant_id || (legacy?.catalog_list_price && ["M36", "M44b", "M44c", "M44f"].includes(id))) {
        record("legacyUnverified", id);
      }
    }
    if (on && e.uniqueMatch) {
      // A matching sibling must survive on the unverified parent and must
      // stop retrieval on a fully observed control. Test BOTH for each case.
      if (discovery.catalogDecision(query, native) !== "parent") record("unverifiedPrimary", id);
      if (!observed) record("primaryMiss", id);
    }
    for (const source of [storeSource, globalSource]) {
      const [group] = matchCatalogProducts(products, { query, source, market, currency, sellerHost: domain });
      const item = group?.item;
      if (shouldShow && !item) record(source + ".missing", id);
      if (!shouldShow && item && !item.related_format) record(source + ".conflict", id);
      if (item?.catalog_list_price && e.view === "parent") record(source + ".parentPrice", id);
      if (item && e.uniqueMatch) {
        const wanted = product.variants[Object.keys(input.rows).indexOf(e.uniqueMatch)].id;
        if (!item.catalog_variants.some(v => v.shopify_variant_id === wanted)) record(source + ".lostWitness", id);
        if (item.catalog_list_price) assert.deepEqual(item.catalog_variants.map(v => v.shopify_variant_id), [wanted], id);
      }
    }
  }
  return gaps;
}

for (const on of [false, true]) test("legacy scorer gap inventory, general search " + on, t => {
  flag(t, on);
  checkGaps(t, collectGaps(on), {});
});

const shades = () => ({ ...productOf({ title, rows: { v1: { Color: "Fig" }, v2: { Color: "Plum" } } }),
  options: [{ name: "Color", values: [{ label: "Fig" }, { label: "Plum" }] }], variant_count: 2 });
const args = { query: title, market, page_size: 5 };
const context = () => ({ auth_mode: "api_key", agent_id: agent });
const authorize = async (_, [domains]) => ({ rows: domains.map((_, i) => ({ n: i + 1, allowed: true })) });
const response = payload => new Response(JSON.stringify(payload), {
  headers: { "content-type": "application/json", "x-shopify-api-version": "2026-04" },
});

function catalog(products, pagination) {
  return createHostShopifyCatalogClient({
    env: {}, profileUrl: "https://agent.example/profile",
    fetchImpl: async () => response({ result: { structuredContent: { ucp: { status: "success" }, products, pagination } } }),
  }).search;
}

function storeProduct(product, hasNextPage = false) {
  return { id: product.id, title: product.title, vendor: product.brand, handle: "serum",
    onlineStoreUrl: parent, requiresSellingPlan: false, options: product.options,
    variants: { pageInfo: { hasNextPage }, nodes: product.variants.map(v => ({
      id: v.id, title: v.title, availableForSale: true, price: { amount: String(v.price.amount / 100), currencyCode: currency },
      selectedOptions: v.options.map(o => ({ name: o.name, value: o.label })),
    })) } };
}

function storefront(nodes) {
  return request => searchStorefront(request, { fetchImpl: async () => response({ data: {
    products: { nodes }, shop: { id: "gid://shopify/Shop/1", name: "Store", primaryDomain: { host: domain } },
    localization: { country: { isoCode: market, currency: { isoCode: currency } } },
  } }) });
}

test("every positive survives complete Storefront and Global Catalog wire observations", async t => {
  let positives = 0;
  for (const { id, input, query, expect } of cases) {
    if (!expect.uniqueMatch) continue;
    positives++;
    const product = productOf(input);
    product.options = input.axes.map(name => ({ name }));
    product.variants_page_info = { has_next_page: false, has_previous_page: false };
    const wanted = product.variants[Object.keys(input.rows).indexOf(expect.uniqueMatch)].id;
    for (const source of [storeSource, globalSource]) {
      const args = { query, market, currency, sellerHost: domain, source, strictDiscovery: true };
      const rows = source === storeSource ? await storefront([storeProduct(product)])(args)
        : await catalog([product])(args);
      for (const on of [false, true]) {
        flag(t, on);
        const [group] = matchCatalogProducts(rows, args);
        assert.equal(group?.item.matched_shopify_variant_id, wanted, id + "/" + source + "/" + on);
        if (source === globalSource) assert.equal(catalogItemsOf(rows, args)[0].matched_shopify_variant_id, wanted, id);
      }
    }
  }
  assert.equal(positives, 12);
});

function surface(options = {}) {
  const primary = { callTool: async () => ({ success: true, products: [] }) };
  const env = { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent, MCP_FEDERATED_DISCOVERY_AGENT_IDS: agent };
  return federatedCatalogSurface(primary, {
    env, primary, invokeContext: context, isSynthetic: () => false, queryWithheld: () => false,
    queryWithBudget: authorize, search: catalog([shades()]), storefront: storefront([storeProduct(shades())]),
    ...options,
  });
}

function search(s, params = args, user_ref = "fixture") {
  return s.callTool("search_catalog", params, { user_ref }).then(wire);
}

const scoped = { ...args, store_domain: domain };
const ucp = { meta: {}, catalog: { query: title, context: { address_country: market, currency }, filters: { shops: [domain] } } };

// Compose the real wrappers in server.js order. Emulate only the primary's
// verified budget handoff and the remote endpoints. No actual merchant or DB.
async function orderedPath(federated, reverse, query = title) {
  const p = shades();
  if (reverse) p.variants.reverse();
  const calls = [], reads = [];
  const env = { RECALL_SERVE_AGENT_IDS: agent, SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent,
    MCP_FEDERATED_DISCOVERY_AGENT_IDS: federated ? agent : "" };
  const options = { env, invokeContext: context, isSynthetic: () => false, queryWithheld: () => false,
    search: async req => { calls.push(req.strictDiscovery === true ? "strict" : "legacy"); return catalog([p])(req); },
    getLiveReader: () => ({ topK: 2, liveBudgetMs: 100, read: async cards => {
      reads.push(...cards.map(c => c.source_variant_id));
      return [];
    } }),
  };
  let handedOff;
  const primary = { callTool: async (_name, _args, _session, opts) => {
    handedOff = opts?.searchRows?.[DEFER_OVERLAY]?.(true);
    return { success: true, products: [] };
  } };
  const serve = createGlobalCatalogServe(options);
  const legacy = recallServeSurface(globalCatalogServeSurface(primary, { ...options, serve }), options);
  const rankedPrimary = recallServeSurface(primary, { ...options, extraSources: [], requirePrimary: true });
  const out = await search(federatedCatalogSurface(legacy, { ...options, primary, rankedPrimary, queryWithBudget: authorize }), { ...args, query });
  assert.equal(handedOff, true);
  assert.deepEqual(calls, [federated ? "strict" : "legacy"]);
  const rows = federated ? out.shopify_catalog_results : out.results;
  assert.equal(rows.length, 1);
  const item = rows[0];
  assert.equal(item.catalog_variants.length, 2);
  assert.equal(item.product_url, parent);
  assert.equal(item.price ?? item.catalog_list_price ?? null, null);
  assert.ok(!item.variant_id && !item.offer_id && !item.product_id);
  assert.notEqual(item.buy_status, "buyable");
  return { key: offerKeyOf(item, globalSource), reads };
}

for (const on of [false, true]) test("P01/P18 legacy and federated wrapper order, general search " + on, async t => {
  flag(t, on);
  const risk = [];
  for (const reverse of [false, true]) {
    const label = reverse ? "Plum" : "Fig";
    const product = shades();
    if (reverse) product.variants.reverse();
    const [legacyCard] = catalogItemsOf([product]);
    if (legacyCard.catalog_list_price) risk.push(label + "-price");
    const legacy = await orderedPath(false, reverse);
    const current = await orderedPath(true, reverse);
    const requested = await orderedPath(false, reverse, title + " Plum");
    assert.deepEqual(requested.reads, ["110002"]);
    assert.deepEqual((await orderedPath(false, reverse, title + " not Plum")).reads, []);
    assert.deepEqual(current.reads, [], "federated options must not enter the primary shortlist");
    // The helper is also probed independently. The federated path doesn't
    // actually run offerKeyOf on the supplemental item.
    if (legacy.key.includes("variant=")) risk.push(label + "-key");
    assert.ok(legacy.reads.length <= 1);
    if (legacy.reads.some(Boolean)) {
      t.diagnostic(label + " first, legacy shortlist requested " + legacy.reads[0]);
      risk.push(label + "-read");
    }
  }
  checkGaps(t, { implicitSelection: risk }, {});
});

test("P02/P05/P06 exact option past the display cap, no cross-sibling join or duplicate identity", async t => {
  flag(t, true);
  const rows = Object.fromEntries(Array.from({ length: 21 }, (_, i) =>
    ["v" + (i + 1), { Shade: i === 20 ? "#01 Fig" : "#02 Plum" }]));
  const p = productOf({ title, rows });
  const query = title + " #01 Fig";
  for (const reverse of [false, true]) {
    if (reverse) p.variants.reverse();
    for (const store of [false, true]) {
      const s = surface({ search: catalog([p]), storefront: storefront([storeProduct(p)]) });
      const r = await search(s, { ...(store ? scoped : args), query });
      const variants = r.shopify_catalog_results[0].catalog_variants;
      assert.deepEqual(variants.map(v => v.shopify_variant_id), ["gid://shopify/ProductVariant/110021"]);
    }
  }
  const split = productOf(byId.get("M04").input);
  assert.ok(!(await search(surface({ search: catalog([split]) }), { ...args, query })).shopify_catalog_results);
  split.variants[1].id = split.variants[0].id;
  assert.ok(!(await search(surface({ search: catalog([split]) }))).shopify_catalog_results);
});

test("P06/P07/P08 raw omissions cannot prove completeness or uniqueness", async t => {
  flag(t, true);
  const extra = { ...storeProduct(shades(), true), id: "gid://shopify/Product/654321" };
  const mixed = await search(surface({ storefront: storefront([extra, storeProduct(shades())]) }), scoped);
  const invalid = shades();
  invalid.variants[1].price.currency = "CAD";
  const filtered = await search(surface({ search: catalog([invalid]) }), { ...args, query: title + " Fig" });
  const risks = [];
  if (!mixed.metadata.discovery.partial) risks.push("partialStorePage");
  if (!filtered.metadata.discovery.partial) risks.push("filteredGlobalSibling");
  const item = filtered.shopify_catalog_results?.[0];
  assert.ok(item?.catalog_variants.length);
  assert.ok(!JSON.stringify(filtered).includes("Plum"));
  if (item?.catalog_list_price) risks.push("singleSurvivorPrice");
  const onlyPartial = await search(surface({ storefront: storefront([extra]) }), scoped);
  assert.equal(onlyPartial.metadata.discovery.partial, true);
  assert.ok(!onlyPartial.shopify_catalog_results);
  checkGaps(t, { omission: risks }, {});
});

test("catalog-only MCP and UCP return a bound option or the shared parent, including after normalization loss", async () => {
  for (const dialect of ["mcp", "ucp"]) {
    for (const reverse of [true, false]) {
      const product = shades();
      const [fig, plum] = product.variants;
      if (reverse) product.variants.reverse();
      const options = { dialect, invokeContext: context, queryWithheld: () => false,
        env: { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent }, search: catalog([product]) };
      const door = globalCatalogServeSurface({ callTool: async () => ({ success: true, products: [] }) },
        { ...options, serve: createGlobalCatalogServe(options) });
      const call = async query => {
        const params = dialect === "ucp" ? { catalog: { query, context: { address_country: market } } } : { ...args, query };
        return (await search(door, params)).shopify_catalog_results[0];
      };
      assert.equal((await call(title)).catalog_list_price, null);
      const chosen = await call(title + " Plum");
      assert.equal(chosen.matched_shopify_variant_id, plum.id);
      assert.equal(chosen.catalog_list_price.amount_minor, plum.price.amount);
      assert.equal(chosen.variant_id, undefined);
      // Even when the remaining sibling is a literal match, coverage was lost.
      fig.price.currency = "CAD";
      const partial = await call(title + " Plum");
      assert.equal(partial.product_url, parent);
      assert.equal(partial.catalog_list_price, null);
      assert.equal(partial.matched_shopify_variant_id, undefined);
      fig.price.currency = currency;
      product.variant_count = 3;
      assert.equal((await call(title + " Plum")).catalog_list_price, null);
    }
  }
});

test("product pagination and unrelated malformed listings do not erase an intact match", async () => {
  const query = title + " Plum";
  const p = shades(), invalid = shades();
  invalid.id = "gid://shopify/Product/93845";
  for (const [i,v] of invalid.variants.entries()) {
    v.id = "gid://shopify/ProductVariant/" + (220000+i);
    v.url = parent + "-other";
    v.price.currency = "CAD";
  }
  for (const products of [[p], [invalid, p], [p, invalid]]) {
    const search = catalog(products, { has_next_page: true, next_cursor: "next" });
    for (const strictDiscovery of [true, false]) {
      const rows = await search({ query, market, currency, strictDiscovery, includeBrand: true });
      const item = strictDiscovery ? matchCatalogProducts(rows, { query, source: globalSource, market, currency })[0].item
        : catalogItemsOf(rows, { query, market, currency }).find(row => row.product_url === parent);
      assert.equal(item.matched_shopify_variant_id, p.variants[1].id);
      assert.equal(item.catalog_list_price.amount_minor, p.variants[1].price.amount);
    }
  }
});

test("P09 common GTIN does not merge sellers or sibling IDs", async () => {
  const gtin = "1234567890123";
  const one = { gtin, product_url: parent, variant_id: "110001" };
  const two = { ...one, product_url: parent.replace("store.", "other.") };
  const three = { ...one, variant_id: "110002" };
  for (const offers of [[two, three], [three, two]]) {
    const broker = createRecallBroker({ sources: [
      { name: "own_index", primary: true, kind: "stored", search: async () => [one] },
      { name: globalSource, kind: "query_only", search: async () => offers },
    ] });
    const { items } = await broker.recall(args);
    assert.equal(new Set(items.map(i => i.offer_key)).size, 3);
    assert.ok(items.every(i => i.also_from.length === 0 && i.product_group === "gtin:" + gtin));
  }
});

test("P10 stale, partial and reordered live reads", async t => {
  const now = () => 1000;
  const group = ["110001", "110002"].map(variant_id => ({
    item: { source: "own_index", variant_id },
    result: { product_url: parent + "?variant=" + variant_id, merchant_domain: domain },
  }));
  async function verify(transform) {
    const rows = structuredClone(group);
    const received = [];
    const reader = { topK: 2, liveBudgetMs: 100, read: async cards => {
      received.push(...cards.map(c => c.source_variant_id));
      return transform(cards.map((card, i) => ({
        ...card, price_source: "merchant_live", price: 10 + i, price_as_of: new Date(now()).toISOString(),
        live_read: { status: "verified", variant_id: card.source_variant_id, market, checked_at: new Date(now()).toISOString(), variant_in_stock: true },
      })));
    } };
    await verifyShortlist(rows, { broker: { health: () => ({}), noteLiveCheck() {} }, market, now, deadline: 2000, reader });
    assert.deepEqual(received, ["110001", "110002"]);
    return rows.map(r => r.result.price?.amount);
  }
  assert.deepEqual(await verify(cards => cards), [10, 11]);
  assert.deepEqual(await verify(cards => cards.slice(0, 1)), [10, undefined]);
  assert.deepEqual(await verify(cards => {
    cards[0].price_as_of = cards[0].live_read.checked_at = new Date(999).toISOString();
    cards[1].live_read.market = "CA";
    return cards;
  }), [undefined, undefined]);
  // Fault injection at the adapter boundary. Production may preserve order.
  assert.deepEqual(await verify(cards => cards.reverse()), [10, 11]);
  assert.deepEqual(await verify(cards => [cards[0], cards[0]]), [undefined, undefined]);
  assert.deepEqual(await verify(cards => {
    delete cards[0].live_read.variant_id;
    cards[1].live_read.variant_id = "110001";
    return cards;
  }), [undefined, undefined]);
  assert.deepEqual(await verify(cards => {
    cards[0].live_read.host = "other.example";
    cards[1].destination_url += "-other";
    return cards;
  }), [undefined, undefined]);
});

test("P11/P15 both dialects discard late denials and refuse a replay after revocation", async t => {
  flag(t, true);
  for (const dialect of ["mcp", "ucp"]) {
    const params = dialect === "mcp" ? scoped : ucp;
    const env = { MCP_FEDERATED_DISCOVERY_AGENT_IDS: agent, SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent };
    const cached = Object.freeze({ success: true, products: Object.freeze([]) });
    let count = 0, deny = false;
    const s = surface({ dialect, env, primary: { callTool: async () => cached },
      invokeContext: dialect === "ucp" ? context : () => ({ auth_mode: "mcp_oauth", hostedAgentId: () => agent }),
      storefront: async req => {
        count++;
        const data = await storefront([storeProduct(shades())])(req);
        if (deny) delete env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS;
        return data;
      },
    });
    assert.equal((await search(s, params)).shopify_catalog_results.length, 1);
    deny = true;
    await assert.rejects(search(s, params), { name: "ToolValidationError" });
    await assert.rejects(search(s, params), { name: "ToolValidationError" });
    assert.equal(count, 2);
    assert.deepEqual(cached, { success: true, products: [] });
  }
});

test("P11 seller exclusion blocks the scoped adapter before any read and after a policy change", async t => {
  flag(t, true);
  for (const denyAt of [1, 2]) {
    let reads = 0, checks = 0;
    const s = surface({
      queryWithBudget: async (_, [domains]) => {
        checks++;
        return { rows: domains.map((_, i) => ({ n: i + 1, allowed: checks !== denyAt })) };
      },
      storefront: async () => { reads++; return [shades()]; },
    });
    const reply = await search(s, scoped);
    assert.equal(reads, denyAt - 1);
    assert.equal(checks, denyAt);
    assert.doesNotMatch(JSON.stringify(reply), /Fig|Plum|110001|store\.example\.com/);
  }
});

test("P12/P18 keep authorized affiliate output link-only and UCP live-quote-required cards out", async () => {
  const url = parent;
  const env = { MCP_FEDERATED_DISCOVERY_AGENT_IDS: agent, RECALL_SOURCE_AFFILIATE: "on",
    RECALL_AFFILIATE_GRANTS_JSON: JSON.stringify([[agent, "afp_" + "b".repeat(24), "network", "abc", domain, market]]) };
  const link = { source: "affiliate", title, brand: "Example", merchant_domain: domain, product_url: url };
  const raw = {
    ...link, product_key: "pk", merchant_id: "merchant_example", platform: "external_seed",
    source_product_id: "ext_example", serving_eligible: true, active_quarantines: [],
    identity_status: "approved", identity_confidence: 0.95, live_read_enabled: true,
    pdp_seed_route_ok: true, row_has_priced_offer: null, price: 123, variant_id: "private", tracking: "private",
  };
  const affiliateRead = req => affiliate.searchApprovedAffiliate(req, {
    env, queryWithBudget: async () => ({ rows: [raw] }),
  });
  const out = await search(surface({ env, affiliateRead }));
  assert.deepEqual(out.affiliate_catalog_results, [link]);
  const priced = { product_id: "fixture", title, price: 12, currency };
  assert.equal(shapeUcpProduct({ ...priced, commerce_verification: { required: true } }).dropped, "live_quote_required");
  assert.equal(shapeUcpProduct({ ...priced, price: undefined }).dropped, "no_price");
  // A product-grain ID is usable in this dialect. Never send it a fabricated
  // priced parent as a fallback for an unresolved variant.
  const normal = wire(shapeUcpProduct(priced).product);
  assert.deepEqual(parseUcpItemId(normal.variants[0].id), { product_id: priced.product_id });
  const options = { ...priced, variants: [
    { id: "fixture-1", title: "Synthetic" }, { id: "110001", title: "Fig" }, { id: "110002", title: "Plum" },
  ] };
  const choices = wire(shapeUcpProduct(options, { withVariants: true }).product).variants;
  assert.deepEqual(choices.map(v => parseUcpItemId(v.id).variant_id), ["110001", "110002"]);
  for (const v of choices) assert.ok(findRealVariant(options, parseUcpItemId(v.id).variant_id));
  assert.equal(findRealVariant(options, "fixture-1"), null);
});

test("P13/P14 whole values and intent clauses across providers", t => {
  flag(t, true);
  const gap = [];
  const probes = [
    ["negative", "Tee not Blue", "Tee", { Color: "Blue" }, false],
    ["accessory", "Phone X", "Case for Phone X", { Color: "Black" }, false],
    ["scale", "Model Car 1/32", "Model Car 1/24", { Color: "Black" }, false],
    ["leading-zero", "Lip Oil #02", "Lip Oil", { Shade: "#2 Plum" }, true],
    ["width", "Boot US 9 Wide", "Boot", { Size: "US 9 Narrow" }, false],
    ["pack", "Serum 50 ml", "Serum", { Size: "2 x 25 ml" }, false],
    ["unicode", "Lip Oil ＃０２ Fig", "Lip Oil", { Shade: "#02 Fig" }, true],
    ["locale", "Tasse Grün", "Tasse", { Farbe: "Grün" }, true],
    ["alternative", "Tee Red or Blue", "Tee", { Color: "Red" }, true],
    ["name", "Tie Dye Tee Cream", "Tie Dye Tee", { Color: "Cream" }, true],
    ["format", "Serum 50 ml", "Serum", { Size: "50 ml" }, true],
  ];
  for (const source of [storeSource, globalSource]) {
    for (const [id, query, name, fields, wanted] of probes) {
      const product = productOf({ title: name, rows: { v1: fields } });
      const [r] = matchCatalogProducts([product], { query, market, currency, sellerHost: domain, source });
      if (id === "leading-zero") {
        assert.equal(r.item.product_url, parent);
        assert.equal(r.item.catalog_list_price, null);
        assert.deepEqual(r.item.catalog_variants, []);
      }
      if (Boolean(r && !r.item.related_format) !== wanted) gap.push(source + "." + id);
    }
  }
  checkGaps(t, { intent: gap }, {});
});

test("P15 projection veto cannot be reconstructed from a copied public response", t => {
  const denied = { products: [], metadata: { upstream_status: 403 } };
  const projected = carryPrimaryDecision(denied, { products: [], ucp: { status: "success" } });
  assert.equal(primaryAllowsSupplement(projected), false);
  const copy = wire(projected);
  checkGaps(t, { veto: primaryAllowsSupplement(copy) ? ["lostOnCopy"] : [] }, {});
});

test("P16 duplicate buyers consume no extra fetch and an independent buyer can proceed", async t => {
  flag(t, true);
  let release, signal, calls = 0;
  const waiting = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { signal = resolve; });
  const s = surface({ search: async () => {
    if (++calls === 1) { signal(); await waiting; }
    return [shades()];
  } });
  const first = search(s);
  try {
    await entered;
    const duplicate = await search(s);
    assert.equal(duplicate.metadata.discovery.sources.supplemental, "overloaded");
    assert.equal(duplicate.metadata.discovery.partial, true);
    assert.equal(calls, 1);
    assert.equal((await search(s, args, "another")).shopify_catalog_results.length, 1);
  } finally { release(); }
  assert.equal((await first).shopify_catalog_results.length, 1);
  assert.equal(calls, 2);
});

test("P03/P04 observe product policy before evidence reaches a host", async t => {
  flag(t, true);
  const decisions = [];
  for (const id of ["M01", "M03", "M11", "M12", "M13", "M14", "M15", "M21", "M21b", "M29b", "M24", "M05"]) {
    const { input, query, expect } = byId.get(id);
    const { intent, adjustedPayload } = await policy.buildFindProductsMultiContext({
      payload: { search: { query, market } }, metadata: {}, generalCatalogHop: true,
    });
    const row = { ...nativeRow(productOf(input)), product_id: "fixture", currency, price: 12 };
    const run = product => policy.applyFindProductsMultiPolicy({ intent, requestPayload: adjustedPayload,
      rawUserQuery: query, generalCatalogHop: true, metadata: {}, response: { success: true, products: [product], total: 1 } });
    const page = run(row);
    const decision = page.metadata?.search_decision?.catalog_match;
    const complete = run(fullNative(row));
    if (expect.uniqueMatch) {
      assert.equal(page.products?.[0]?.product_id, row.product_id);
      assert.equal(decision, undefined);
      assert.equal(complete.products[0].product_id, row.product_id);
      assert.equal(complete.metadata.search_decision.catalog_match, "named");
    } else {
      if (decision === "named") decisions.push(id + ".named");
      if (decision === "specific_miss") decisions.push(id + ".miss");
      if (!page.products?.length) decisions.push(id + ".hidden");
    }
  }
  checkGaps(t, { policy: decisions }, {});
});

test("P07/P12 variant-only links and unknown axes never establish a safe parent", async t => {
  flag(t, true);
  const risks = [];
  const p = shades();
  for (const v of p.variants) {
    v.url = parent + "?variant=" + v.id.split("/").at(-1) + "&shcgid=abc&shclid=def";
  }
  const result = await search(surface({ search: catalog([p]) }));
  const item = result.shopify_catalog_results?.[0];
  if (item) {
    assert.deepEqual(item.catalog_variants.map(v => v.product_url), p.variants.map(v => v.url));
    if (item.product_url === parent) risks.push("derivedParent");
    else assert.ok(!item.product_url, "do not promote an option link to a parent");
  }
  const incomplete = productOf(byId.get("M42").input);
  incomplete.variants[0].url = parent + "?variant=110001";
  const scopedQuery = { ...args, query: byId.get("M42").query };
  const missing = await search(surface({ search: catalog([incomplete]) }), scopedQuery);
  assert.ok(!missing.shopify_catalog_results);
  const old = productOf(byId.get("M21").input);
  old.variants[0].options[1].name = "Merchant custom field";
  const changed = await search(surface({ search: catalog([old]) }), { ...args, query: "Tee Large" });
  if (changed.shopify_catalog_results?.[0]?.catalog_list_price) risks.push("unknownAxisPrice");
  checkGaps(t, { projection: risks }, {});
});

// Public product words stay in fixtures. The list must never become a
// category allowlist. Each bare code has an independent positive neighbor.
test("P04/P14 untyped code probes retain corroborated options across product families", t => {
  flag(t, true);
  const knownAmbiguous = [
    "Nail Enamel", "Lip Oil", "Lip Crayon", "Lip Butter", "Lip Ink", "Foundation Stick",
    "Concealer Stick", "Blush Stick", "Eyeliner Pencil", "Lip Liner Pencil", "Brow Pomade",
    "Lipstick Matte", "Lipstick Satin", "Eyeshadow Mono", "Lip Gloss Shine", "Lipstick Refill",
    "Liquid Foundation SPF30", "Nail Polish Gel", "Paint", "Yarn", "Ink", "Marker", "Crayon",
    "Fabric Dye", "Face Paint", "Tinted Moisturizer", "Mineral Stick",
  ];
  const observed = { prematureStop: [], ambiguousPrice: [], lostPositive: [] };
  for (const name of [...knownAmbiguous, "Eye Pencil", "Brow Gel"]) {
    const query = name + " #02";
    const ambiguous = productOf({ title: query, rows: { v1: { Color: "Plum" } } });
    const supported = productOf({ title: name, rows: { v1: { Shade: "#02 Plum" } } });
    const positive = query + " Plum";
    if (discovery.strongCatalogMatch(query, nativeRow(ambiguous))) observed.prematureStop.push(name);
    if (discovery.catalogDecision(positive, nativeRow(supported)) !== "parent" ||
        !discovery.strongCatalogMatch(positive, fullNative(nativeRow(supported)))) observed.lostPositive.push("primary/" + name);
    for (const source of [globalSource, storeSource]) {
      const options = { source, market, currency, sellerHost: domain };
      const [a] = matchCatalogProducts([ambiguous], { ...options, query });
      const [b] = matchCatalogProducts([supported], { ...options, query: positive });
      if (a?.item.catalog_list_price) observed.ambiguousPrice.push(source + "/" + name);
      if (!b?.item.catalog_variants.some(v => v.shopify_variant_id === supported.variants[0].id)) {
        observed.lostPositive.push(source + "/" + name);
      }
    }
  }
  checkGaps(t, observed, {});
});
