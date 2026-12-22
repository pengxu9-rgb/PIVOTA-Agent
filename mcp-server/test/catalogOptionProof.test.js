import assert from "node:assert/strict";
import test from "node:test";
import { incompleteCatalog, observeProduct, provenId } from "../src/catalogOptionProof.js";
import { catalogItemsOf } from "../src/globalCatalogServeDoor.js";
import { shapeUcpProduct } from "../src/ucpResponseShaper.js";
import { verifyShortlist } from "../src/recallLive.js";

const parent = "https://store.example/products/tee";
const product = (variants) => ({ id: "gid://shopify/Product/44", brand: "Studio", title: "Tie Dye Tee", variants,
  options: [{ name: "Color" }, { name: "Size" }] });
function variant(n, color, size) {
  const id = "gid://shopify/ProductVariant/" + n;
  const track = "shcgid=cat&shclid=c" + n;
  return {
    id, source_id: id + "?" + track, seller: { domain: "store.example" },
    url: parent + "?variant=" + n + "&" + track, title: color + " / " + size,
    price: { amount: n - 99000, currency: "USD" }, availability: { available: n === 100002 },
    options: [{ name: "Color", label: color }, { name: "Size", label: size }],
  };
}
const pair = () => [variant(100001, "Cream", "X-Large"), variant(100002, "Metallic", "Large")];
const exact = "Studio Tie Dye Tee Large Metallic";
function project(rows, query = exact) {
  const p = product(rows);
  observeProduct(p, { ...p, variants_page_info: { has_next_page: false, has_previous_page: false },
    variants: rows.map(v => ({ id: v.source_id })) },
  { source: "shopify_global_catalog", market: "US", currency: "USD" });
  return catalogItemsOf([p], { query, market: "US", currency: "USD" })[0];
}
function unselected(row) {
  assert.equal(provenId(row), null);
  assert.equal(row.matched_shopify_variant_id, undefined);
  assert.equal(row.catalog_list_price, null);
  assert.equal(row.catalog_available, null);
  assert.equal(row.shclid, undefined);
  assert.equal(row.product_url, undefined);
}

test("a literal multi-axis request binds one tracked option regardless of order, without minting purchase fields", () => {
  for (const rows of [pair(), pair().reverse()]) {
    const match = project(rows);
    const wanted = pair()[1];
    assert.equal(provenId(match), "100002");
    assert.equal(match.matched_shopify_variant_id, wanted.source_id);
    assert.equal(match.product_url, wanted.url);
    assert.equal(match.shclid, "c100002");
    assert.equal(match.catalog_available, true);
    assert.equal(match.catalog_list_price.amount_minor, 1002);
    assert.equal(match.variant_id, undefined);
    assert.equal(shapeUcpProduct({ ...match, product_id: "sku", price: 19, currency: "USD" }).product, undefined);
    for (const suffix of ["", " Large", " Metallic", " Cream Large", " Metallic X-Large", " not Metallic Large"]) {
      unselected(project(rows, "Tie Dye Tee" + suffix));
    }
    assert.equal(provenId(project(rows, "Tie Dye Tee Cream X-Large")), "100001");
  }
});

test("coverage, identity and option schema must survive normalization", () => {
  for (const mutate of [
    v => v.options.pop(), v => v.options[0].name = "Custom", v => v.options[0].name = "Size",
    v => v.price.currency = "CAD", v => v.seller_product_id = "gid://shopify/Product/45",
    v => v.url = parent + "?variant=100002", v => v.source_id = pair()[1].source_id,
    v => v.options = pair()[1].options, v => v.id = pair()[1].id,
  ]) {
    const rows = pair();
    mutate(rows[0]);
    unselected(project(rows));
  }
  const p = product(pair());
  for (const products of [[p, structuredClone(p)], [Object.assign({}, p, { [incompleteCatalog]: true })]]) {
    unselected(catalogItemsOf(products, { query: exact, currency: "USD" })[0]);
  }
  const unknown = pair();
  for (const v of unknown) v.options[0].name = "Merchant custom field";
  unselected(project(unknown));
});

test("a matching or conflicting option after the display cap still counts", () => {
  const rows = Array.from({ length: 22 }, (_, i) => variant(100100 + i, "Blue " + i, "Small"));
  rows.push(pair()[1]);
  const item = project(rows);
  assert.equal(item.catalog_variants.length, 20);
  assert.equal(provenId(item), "100002");
  rows.push(variant(100900, "Metallic", "Large"));
  unselected(project(rows));
});

test("a serialized, transplanted or edited option cannot start a live check", async () => {
  const item = project(pair());
  // Without a named option all shown ones are read, on the same terms.
  const open = project(pair(), "Tie Dye Tee");
  const [first, second] = open.catalog_variants;
  const other = "https://shop.example.com/products/other?variant=100001";
  const opened = [JSON.parse(JSON.stringify(open)), { ...open, source: "affiliate" }, { ...open, merchant_domain: "other.example.com" },
    { ...open, commerce_suppressed: true }, { ...open, catalog_variants: [first] }, { ...open, catalog_variants: [first, second, { ...second, shopify_variant_id: "gid://shopify/ProductVariant/100003" }] },
    { ...open, catalog_variants: [{ ...first, product_url: other }, second] },
    { ...open, catalog_variants: [{ ...first, shopify_variant_id: "gid://shopify/ProductVariant/999999" }, second] }];
  // One option that cannot be read (no usable id, a subscription link) leaves its sibling unread too.
  const noId = pair().map(v => ({ ...v, url: parent }));
  noId[0].id = noId[0].source_id = "gid://shopify/ProductVariant/x1";
  const subscription = pair();
  subscription[0].url += "&selling_plan=7";
  opened.push(project(noId, "Tie Dye Tee"), project(subscription, "Tie Dye Tee"));
  const inputs = [...opened, JSON.parse(JSON.stringify(item)), { ...item, matched_shopify_variant_id: pair()[0].source_id },
    { ...item, product_url: parent + "-other" }, { ...item, catalog_variants: [] },
    { ...item, source: "affiliate" }];
  for (const [rows, expected] of [[inputs, []], [[open], ["100001", "100002"]], [[item], ["100002"]]]) {
    const reads = [];
    // One search per row, so that no limit hides a read.
    for (const row of rows) await verifyShortlist([{ item: row, result: { product_url: row.product_url,
      merchant_domain: row.merchant_domain, catalog_variants: row.catalog_variants.map(v => ({ ...v })) } }], {
      now: () => 1000, deadline: 2000, market: "US", broker: { health: () => ({}), noteLiveCheck() {} },
      reader: { topK: 10, liveBudgetMs: 100, read: async cards => { reads.push(...cards.map(c => c.source_variant_id)); return []; } },
    });
    assert.deepEqual(reads, expected);
  }
});

test("a complete sole listing retains its informational fields without inventing option evidence", () => {
  const single = pair()[0];
  const row = project([single], "Tie Dye Tee");
  assert.equal(row.product_url, single.url);
  assert.equal(row.shclid, "c100001");
  assert.equal(row.catalog_available, false);
  assert.equal(row.catalog_list_price.amount_minor, 1001);
  assert.equal(row.matched_shopify_variant_id, undefined);
  assert.equal(provenId(row), null);
  const p = product([single]);
  p.title = null;
  assert.equal(catalogItemsOf([p])[0].title, single.title);
});

test("different option pages remain visible as choices without a default", () => {
  for (const page of [parent + "-blue", parent + "/", parent.replace("store.", "www.store."), parent.replace("/products", "/en/products")]) {
    const rows = pair();
    rows[1].url = rows[1].url.replace(parent, page);
    const item = project(rows);
    unselected(item);
    assert.deepEqual(item.catalog_variants.map(v => v.product_url), rows.map(v => v.url));
  }
});
