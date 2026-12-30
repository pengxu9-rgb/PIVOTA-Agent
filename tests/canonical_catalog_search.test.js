/**
 * Unit tests for `src/services/canonicalCatalogSearch.js` (Phase 7b Step 1).
 *
 * The helper takes a node-pg-style `query(sql, params)` function via
 * dependency injection. Tests substitute a mock `query` and assert that the
 * generated SQL + params match the expected shape for various inputs.
 *
 * Live-DB sanity check is intentionally OUT OF SCOPE for this Step 1 test
 * file. Run `node tests/_manual/canonical_catalog_search_live.js` against
 * prod (or staging) DATABASE_URL to verify the SQL actually returns rows
 * — that script lives next to this file and is not part of CI.
 */

'use strict';

const {
  fetchCanonicalChainRows,
  mainlineLaneConfig,
  __internal,
} = require('../src/services/canonicalCatalogSearch');

function makeMockQuery(rows = []) {
  const calls = [];
  const fn = jest.fn(async (sql, params) => {
    calls.push({ sql, params });
    return { rows };
  });
  fn.calls = calls;
  return fn;
}

function expectSellerFilter(sql) {
  expect(sql).toMatch(/p\.merchant_id IN \(\s+SELECT seller\.merchant_id FROM catalog_merchants seller\s+WHERE LOWER\(COALESCE\(seller\.merchant_name, ''\)\) LIKE \$2\s+\)/);
  expect(sql).not.toMatch(/OR LOWER\(COALESCE\(m\.merchant_name, ''\)\) LIKE \$2/);
}

describe('canonicalCatalogSearch.fetchCanonicalChainRows', () => {
  test.each(['%', '%%'])('keeps empty-name matches for a percent-only pattern %s', async (text) => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: text, deps: { query } });
    const { sql, params } = query.calls[0];
    expect(sql).toMatch(/OR LOWER\(COALESCE\(m\.merchant_name, ''\)\) LIKE \$2/);
    expect(sql).not.toContain('FROM catalog_merchants seller');
    expect(params[1]).toBe(`%${text}%`);
  });

  test.each(['RoSe', 'Ro%e', '_', "O'Brien"])('binds seller search %s and keeps the rank join', async (text) => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: text, deps: { query } });
    const { sql, params } = query.calls[0];
    expectSellerFilter(sql);
    expect(params[1]).toBe(`%${text.toLowerCase()}%`);
    expect(sql).toContain('LEFT JOIN catalog_merchants m ON m.merchant_id = p.merchant_id');
    expect(sql).toMatch(/LOWER\(COALESCE\(m\.merchant_name, ''\)\)\s+=\s+\$1\s+THEN\s+90/);
  });

  test('explicit stock scope requires affirmative offer evidence', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'lipstick',
      includeSkuOffers: true,
      offerScope: { markets: ['SG'], inStockOnly: true, currency: 'SGD' },
      deps: { query },
    });
    const { sql } = query.calls[0];
    expect(sql).toContain("IN ('instock', 'available', 'true')");
    expect(sql).toContain('WHEN o.inventory_quantity IS NOT NULL THEN o.inventory_quantity > 0');
    expect(sql).toContain('END) IS TRUE');
    expect(sql).not.toContain('o.inventory_quantity IS NULL OR o.inventory_quantity > 0');
  });

  test('returns [] for empty query without hitting the DB', async () => {
    const query = makeMockQuery([{ product_key: 'should not appear' }]);
    const out = await fetchCanonicalChainRows({ query: '   ', deps: { query } });
    expect(out).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  test('throws when deps.query is missing', async () => {
    await expect(
      fetchCanonicalChainRows({ query: 'lipstick', deps: {} }),
    ).rejects.toThrow(/deps\.query is required/);
  });

  test('passes lowered exact query, like-pattern, candidate_limit, row_limit as $1..$4', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'Lipstick',
      limit: 12,
      deps: { query },
    });
    const { params, sql } = query.calls[0];
    expect(params[0]).toBe('lipstick');
    expect(params[1]).toBe('%lipstick%');
    expect(typeof params[2]).toBe('number');
    expect(typeof params[3]).toBe('number');
    expect(params[2]).toBeGreaterThanOrEqual(__internal.CANDIDATE_LIMIT_MIN);
    expect(params[2]).toBeLessThanOrEqual(__internal.CANDIDATE_LIMIT_MAX);
    expect(params[3]).toBeGreaterThanOrEqual(__internal.ROW_LIMIT_MIN);
    expect(params[3]).toBeLessThanOrEqual(__internal.ROW_LIMIT_MAX);
    expect(sql).toMatch(/FROM catalog_products p/);
    expect(sql).not.toMatch(/LEFT JOIN catalog_skus s ON s\.product_key = c\.product_key/);
    expect(sql).not.toMatch(/LEFT JOIN catalog_offers o\s+ON o\.sku_key = s\.sku_key/);
    expect(sql).toMatch(/p\.pivota_signature_id/);
    expect(sql).toMatch(/p\.pivota_canonical_url/);
  });

  test('filters source-unavailable external-seed catalog rows before canonical recall', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'fenty',
      deps: { query },
    });
    const { sql } = query.calls[0];

    // ADR-009: the source-unavailable suppression gates on platform, not the
    // legacy merchant_id='external_seed' bucket, so merch_obs_ seeds are covered.
    expect(sql).toMatch(/AND NOT \(\s*COALESCE\(p\.platform, ''\) = 'external_seed'/);
    expect(sql).not.toMatch(/AND NOT \(\s*p\.merchant_id = 'external_seed'/);
    expect(sql).toMatch(/source_unavailable_v1,status/);
    expect(sql).toMatch(/external_seed\.source_unavailable\.v1/);
    expect(sql).toMatch(/transaction_readiness_blocker_v1,status/);
    expect(sql).toMatch(/FROM external_product_seeds eps_unavailable/);
  });

  test('market filter gates external seeds by platform, not legacy merchant_id (ADR-009)', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'sunscreen',
      marketId: 'US',
      deps: { query },
    });
    const { sql, params } = query.calls[0];

    // The market filter must exempt only NON-external-seed (Path A) rows via
    // platform — a merchant_id check let merch_obs_ external seeds skip the
    // per-market filter (KR seed leaking into US recall). COALESCE keeps
    // NULL-platform connected rows on the Path A (pass-through) side.
    expect(sql).toMatch(/COALESCE\(p\.platform, ''\) <> 'external_seed'/);
    expect(sql).not.toMatch(/p\.merchant_id != 'external_seed'/);
    expect(sql).toMatch(/pdp_scope = 'multi_merchant_canonical'/);
    expect(sql).toMatch(/eps\.market =/);
    expect(params).toContain('US');
  });

  test('omits merchant clause when merchantId not provided', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'lipstick',
      deps: { query },
    });
    const { sql, params } = query.calls[0];
    expect(sql).not.toMatch(/AND p\.merchant_id = \$\d+/);
    expect(params).toHaveLength(4);
  });

  test('adds merchant clause and binds merchantId when provided', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'lipstick',
      merchantId: 'merch_abc',
      deps: { query },
    });
    const { sql, params } = query.calls[0];
    expect(params).toHaveLength(5);
    expect(params[4]).toBe('merch_abc');
    expect(sql).toMatch(/AND p\.merchant_id = \$5/);
  });

  test('adds category exact-leaf + descendant WHERE and score when categoryPathPrefix provided', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'lipstick',
      categoryPathPrefix: 'beauty/makeup/lip/',
      categoryMode: 'category_browse',
      deps: { query },
    });
    const { sql, params } = query.calls[0];
    expect(params).toHaveLength(6);
    expect(params[4]).toBe('beauty/makeup/lip');
    expect(params[5]).toBe('beauty/makeup/lip/%');
    expect(sql).toMatch(/p\.category_path = \$5 OR p\.category_path LIKE \$6/);
    expect(sql).toMatch(/THEN 90 ELSE 0 END/);
  });

  test('categoryPathPrefix without categoryMode throws — the mode switch must be declared', async () => {
    // Contract pin at the SOURCE, not at a caller. Passing a prefix flips
    // this helper from query-text recall to category BROWSE: the text
    // predicate is dropped from the WHERE clause entirely (the
    // `AND $2::text IS NOT NULL` bind-keeper stands in for it). An
    // undeclared prefix is exactly the 2026-07-31 skincare release-gate
    // regression (PR #1889) — the ingredient lane passed a prefix believing
    // it narrowed text recall. The helper now rejects that shape so the NEXT
    // caller cannot reintroduce it; caller-side fixes cannot pin this.
    const query = makeMockQuery([]);
    await expect(
      fetchCanonicalChainRows({
        query: 'niacinamide serum',
        categoryPathPrefix: 'beauty/skincare/treat/',
        deps: { query },
      }),
    ).rejects.toThrow(/categoryMode: 'category_browse'/);
    expect(query).not.toHaveBeenCalled();
  });

  test('categoryMode without a prefix degrades to text recall (no throw, no category predicate)', async () => {
    // Browse intent with no resolvable bucket is a legitimate runtime state
    // (callers resolve the prefix dynamically and often get null). It must
    // fall through to text mode rather than throw or leak a category arm.
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'niacinamide serum',
      categoryPathPrefix: null,
      categoryMode: 'category_browse',
      deps: { query },
    });
    const { sql, params } = query.calls[0];
    expect(sql).not.toMatch(/p\.category_path = \$\d+/);
    expect(sql).not.toMatch(/\$2::text IS NOT NULL/);
    // Title arm immediately followed by the brand arm — that adjacency exists
    // only in textWhereClause (the rank-v2 CASE arm also contains a bare
    // `title LIKE $2`, so a bare match would not discriminate the modes).
    expect(sql).toMatch(
      /LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$2\s+OR LOWER\(COALESCE\(p\.brand, ''\)\) LIKE \$2/,
    );
    expect(params).toHaveLength(4);
  });

  test('text mode (no prefix) keeps the text WHERE arms — recall matches the query, not a bucket', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'niacinamide serum',
      deps: { query },
    });
    const { sql, params } = query.calls[0];
    expect(sql).toMatch(
      /LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$2\s+OR LOWER\(COALESCE\(p\.brand, ''\)\) LIKE \$2/,
    );
    expect(sql).not.toMatch(/\$2::text IS NOT NULL/);
    // 08P01 pin, same idiom as the sibling bind-integrity tests: every $n
    // referenced in the SQL resolves to a supplied param.
    const maxBind = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    expect(maxBind).toBe(params.length);
  });

  test('combines merchantId + categoryPathPrefix on $5/$6 in order', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'lipstick',
      merchantId: 'merch_abc',
      categoryPathPrefix: 'beauty/makeup/lip/',
      categoryMode: 'category_browse',
      deps: { query },
    });
    const { sql, params } = query.calls[0];
    expect(params).toHaveLength(7);
    expect(params[4]).toBe('merch_abc');
    expect(params[5]).toBe('beauty/makeup/lip');
    expect(params[6]).toBe('beauty/makeup/lip/%');
    expect(sql).toMatch(/AND p\.merchant_id = \$5/);
    expect(sql).toMatch(/p\.category_path = \$6 OR p\.category_path LIKE \$7/);
  });

  test('vertical search adds visible_option_labels + ingredient_ids OR clauses', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'niacinamide',
      verticalSearch: true,
      deps: { query },
    });
    const { sql } = query.calls[0];
    expect(sql).toMatch(/visible_option_labels AS TEXT/);
    expect(sql).toMatch(/ingredient_ids AS TEXT/);
    expect(sql).toMatch(/THEN 20 ELSE 0 END/);
    expect(sql).toMatch(/THEN 15 ELSE 0 END/);
  });

  test('vertical search OFF omits the option-label / ingredient branches', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'lipstick',
      deps: { query },
    });
    const { sql } = query.calls[0];
    expect(sql).not.toMatch(/visible_option_labels AS TEXT/);
    expect(sql).not.toMatch(/THEN 20 ELSE 0 END/);
  });

  test('rank score includes Phase 6 multi_merchant_canonical +200 bonus', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', deps: { query } });
    const { sql } = query.calls[0];
    expect(sql).toMatch(/p\.pdp_scope = 'multi_merchant_canonical'/);
    expect(sql).toMatch(/THEN 200 ELSE 0 END/);
  });

  test('neutrality: outer SELECT does NOT boost internal_merchant offers', async () => {
    // P0.3 firewall — ownership is not a ranking signal. The old +10
    // internal_merchant boost was removed (matches pivota-backend).
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', includeSkuOffers: true, deps: { query } });
    const { sql } = query.calls[0];
    expect(sql).not.toMatch(/THEN 10 ELSE 0 END AS rank_score/);
    expect(sql).toMatch(/c\.rank_score AS rank_score/);
  });

  // The sku/offer fan-out branch joined SUPPRESSED offers while the best_offer LATERAL in the same
  // function has always filtered them. Measured on prod 2026-08-05: 32.9% of offers are suppressed and
  // 7,208 of those still carry a positive price + currency, with suppression_reason values of
  // step5_test_rig_retirement / demo_retired_2026_07 / source_currency_or_channel_defect. The row mapper
  // reads price straight off the joined row, so such a row winning the ordering priced a result off
  // retired test-rig, retired demo, or currency-defective data.
  // Helper: the sku/offer LATERAL body for the includeSkuOffers:true branch. It
  // picks the best offer of ONE listing (listing_offer); the served-listing
  // LATERAL around it compares listings of the product on the same key.
  const skuOfferLateralOf = (sql) => {
    const m = sql.match(/LEFT JOIN LATERAL \(([\s\S]*?)\) listing_offer ON TRUE/);
    expect(m).not.toBeNull();
    return m[1];
  };

  test('sku/offer LATERAL excludes suppressed offers', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', includeSkuOffers: true, deps: { query } });
    expect(skuOfferLateralOf(query.calls[0].sql)).toMatch(/o\.suppressed_at IS NULL/);
  });

  test('sku/offer LATERAL excludes suppressed skus (same defect one join up)', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', includeSkuOffers: true, deps: { query } });
    expect(skuOfferLateralOf(query.calls[0].sql)).toMatch(/s\.suppressed_at IS NULL/);
  });

  test('the sku/offer LATERAL is LEFT ... ON TRUE — the outer query has NO where at all', async () => {
    // The invariant this has always protected: a product with no live/priced
    // sku+offer must KEEP its row (with NULL offer columns) and be judged by
    // the serving gate, rather than being silently deleted by an INNER join.
    // Under the old bare joins that meant "no predicate in an outer WHERE";
    // under the LATERAL it means LEFT ... ON TRUE, with every predicate living
    // INSIDE the subquery, where it selects the best offer instead of filtering
    // the product away.
    //
    // An earlier version guarded this with `if (whereIdx !== -1) expect(...)`.
    // The outer template can never emit a WHERE, so the branch never ran and the
    // test could only pass — an inert assertion behind a green tick, in the very
    // test cited as the safety argument. It asserts unconditionally now.
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', includeSkuOffers: true, deps: { query } });
    const { sql } = query.calls[0];
    expect(sql).toMatch(/LEFT JOIN LATERAL \(/);
    expect(sql).toMatch(/\) listing_offer ON TRUE/);
    // The served-listing LATERAL is an inner join, which is only safe because
    // its pool ALWAYS contains the recalled row itself (the product_key arm is
    // an OR, not a conjunct): it chooses among listings, it never removes one.
    const served = sql.slice(sql.indexOf(') listing_offer ON TRUE'), sql.indexOf(') served ON TRUE'));
    expect(served).toMatch(/WHERE p\.product_key = c\.product_key\s+OR \(/);
    // Nothing after the LATERAL may re-filter on the offer/sku aliases: an outer
    // `WHERE o.currency IS NOT NULL` would INNER-join just as effectively.
    const afterLateral = sql.slice(sql.indexOf(') served ON TRUE'));
    expect(sql.indexOf(') served ON TRUE')).toBeGreaterThan(0);
    expect(afterLateral).not.toMatch(/\bWHERE\b/);
  });

  // ONE ROW PER PRODUCT. This branch used to be a bare pair of LEFT JOINs that
  // fanned out to one row per (product, sku, offer) while the row mapper builds
  // one product per ROW — 15,961 rows for 9,289 serving-eligible products on
  // prod 2026-08-05, with 727 products served at multiple distinct prices at
  // once. Re-introducing the fan-out must fail here.
  test('sku/offer LATERAL collapses to ONE row per product', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', includeSkuOffers: true, deps: { query } });
    const { sql } = query.calls[0];
    expect(skuOfferLateralOf(sql)).toMatch(/LIMIT 1/);
    // The bare fan-out joins must not come back.
    expect(sql).not.toMatch(/LEFT JOIN catalog_skus s\s+ON/);
    expect(sql).not.toMatch(/LEFT JOIN catalog_offers o\s+ON/);
  });

  test('no recency tie-break on sku/offer — that is what sorted price-less rows first', async () => {
    // `ORDER BY ... s.updated_at DESC, o.updated_at DESC`, with Postgres DESC
    // defaulting to NULLS FIRST, put a sku carrying NO offer AHEAD of the same
    // product's priced rows. Both consuming lanes take the first row per
    // product, so the price-less row won: 2,816 products on prod 2026-08-05 had
    // an unpriced first row while a priced row existed further down.
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', includeSkuOffers: true, deps: { query } });
    const { sql } = query.calls[0];
    expect(sql).not.toMatch(/s\.updated_at DESC/);
    expect(sql).not.toMatch(/o\.updated_at DESC/);
  });

  test('sku/offer LATERAL selects only PRICED offers, cheapest first', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', includeSkuOffers: true, deps: { query } });
    const lateral = skuOfferLateralOf(query.calls[0].sql);
    // Same buyable-price expression as services/pricedOfferSql and the
    // offer-only best_offer LATERAL: amount and currency from ONE row.
    expect(lateral).toMatch(/COALESCE\(o\.merchant_effective_price, o\.list_price\) > 0/);
    expect(lateral).toMatch(/o\.currency IS NOT NULL/);
    expect(lateral).toMatch(/ORDER BY[\s\S]*COALESCE\(o\.merchant_effective_price, o\.list_price\) ASC/);
    // Deterministic final tie-break so equal prices cannot reshuffle per call.
    expect(lateral).toMatch(/o\.offer_id ASC/);
  });

  test('at equal price a real variant sku beats the synthetic ::canonical sku, before offer_id', async () => {
    // Every retailer-lane product carries a `<pk>::canonical` sku (source_variant_id = product key) next
    // to its real variant skus, each with an offer at the same price. offer_id is a hash, so without this
    // term the synthetic id won about half the ties and live price verification reported variant_missing.
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', includeSkuOffers: true, deps: { query } });
    const lateral = skuOfferLateralOf(query.calls[0].sql);
    const price = lateral.indexOf('COALESCE(o.merchant_effective_price, o.list_price) ASC');
    const realFirst = lateral.search(
      /CASE WHEN s\.sku_key LIKE '%::canonical' OR s\.source_variant_id IS NULL OR s\.source_variant_id = s\.product_key\s+OR s\.source_variant_id = 'default' OR s\.source_variant_id LIKE '%-default'\s+THEN 1 ELSE 0 END ASC/,
    );
    const offerId = lateral.indexOf('o.offer_id ASC');
    expect(price).toBeGreaterThan(-1);
    expect(realFirst).toBeGreaterThan(price);     // a tie-break only: price still decides first
    expect(offerId).toBeGreaterThan(realFirst);   // and it runs before the hashed offer_id
  });

  test('sku/offer LATERAL prefers the caller market when one is supplied', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'lipstick', includeSkuOffers: true, marketId: 'us', deps: { query },
    });
    const { sql, params } = query.calls[0];
    const lateral = skuOfferLateralOf(sql);
    const m = lateral.match(/CASE WHEN upper\(coalesce\(o\.market, ''\)\) = \$(\d+) THEN 0 ELSE 1 END,/);
    expect(m).not.toBeNull();
    expect(params[Number(m[1]) - 1]).toBe('US');
  });

  test('default eligibility gates on serving_eligible (buyable)', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', deps: { query } });
    const { sql } = query.calls[0];
    expect(sql).toMatch(/ips\.serving_eligible = TRUE/);
    expect(sql).not.toMatch(/ips\.index_eligible = TRUE/);
  });

  test("eligibility:'index_eligible' gates on the OFFER-FREE citable column", async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', eligibility: 'index_eligible', deps: { query } });
    const { sql } = query.calls[0];
    expect(sql).toMatch(/ips\.index_eligible = TRUE/);
    expect(sql).not.toMatch(/ips\.serving_eligible = TRUE/);
  });

  test('unknown eligibility falls back to serving_eligible (injection-safe)', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', eligibility: 'DROP TABLE x', deps: { query } });
    const { sql } = query.calls[0];
    expect(sql).toMatch(/ips\.serving_eligible = TRUE/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  test('tokenMatch OFF (default) adds no token clause — buyable SQL unchanged', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'hair butter for damaged hair', deps: { query } });
    const { sql, params } = query.calls[0];
    expect(sql).not.toMatch(/\) >= \d+\)/); // no token-overlap threshold
    expect(params).toHaveLength(4); // only $1..$4, no token binds
  });

  test('tokenMatch ON adds token-overlap WHERE + rank + binds for multi-token query', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'hair butter for damaged hair',
      tokenMatch: true,
      deps: { query },
    });
    const { sql, params } = query.calls[0];
    // overlap threshold in WHERE + a *25 token rank bonus
    expect(sql).toMatch(/\) >= 2\)/);
    expect(sql).toMatch(/\* 25\)/);
    // tokens: hair, butter, damaged ("for" is a stopword, dup "hair" deduped)
    expect(params).toContain('%hair%');
    expect(params).toContain('%butter%');
    expect(params).toContain('%damaged%');
    expect(params).not.toContain('%for%');
  });

  test('tokenMatch ON with a single significant token adds no token clause', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'anuko', tokenMatch: true, deps: { query } });
    const { sql, params } = query.calls[0];
    expect(sql).not.toMatch(/\) >= \d+\)/);
    expect(params).toHaveLength(4);
  });

  test('buyable tokenMatch lane (serving_eligible) keeps merchant_name + source_product_id + plain overlap', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'hair butter for damaged hair',
      tokenMatch: true, // default eligibility = serving_eligible
      deps: { query },
    });
    const { sql } = query.calls[0];
    // The buyable form retains seller and source_product_id matches,
    // token clause is the plain arithmetic threshold (no any-token superset guard)
    expectSellerFilter(sql);
    expect(sql).toMatch(/OR LOWER\(COALESCE\(p\.source_product_id, ''\)\) LIKE \$2/);
    expect(sql).toMatch(/OR \(\([^]*?\) >= 2\)/);
    expect(sql).not.toMatch(/AND \(\([^]*?\) >= 2\)\)/); // no sargable AND-recheck wrapper
  });

  test('citable tokenMatch lane (index_eligible) is sargable: drops merchant_name/source_product_id, adds any-token guard', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'hair butter for damaged hair',
      tokenMatch: true,
      eligibility: 'index_eligible',
      deps: { query },
    });
    const { sql, params } = query.calls[0];
    // the two non-sargable OR-arms are gone from the text WHERE
    expect(sql).not.toMatch(/OR LOWER\(COALESCE\(m\.merchant_name, ''\)\) LIKE \$2/);
    expect(sql).not.toContain('FROM catalog_merchants seller');
    expect(sql).not.toMatch(/OR LOWER\(COALESCE\(p\.source_product_id, ''\)\) LIKE \$2/);
    // token clause is now (any-token superset) AND (exact overlap >= minTokens)
    expect(sql).toMatch(/AND \(\([^]*?\) >= 2\)\)/);
    // same token binds as the plain form — no extra params, exact-match semantics
    expect(params).toContain('%hair%');
    expect(params).toContain('%butter%');
    expect(params).toContain('%damaged%');
    // the eligibility gate flips to the index_eligible column
    expect(sql).toMatch(/ips\.index_eligible = TRUE/);
    // merchant_name is still available for the rank bonus (only the WHERE arm dropped)
    expect(sql).toMatch(/LOWER\(COALESCE\(m\.merchant_name, ''\)\)\s+=\s+\$1\s+THEN\s+90/);
  });

  test('sargableTextWhere opts the buyable tokenMatch lane into the sargable text WHERE (recall_doc arm on)', async () => {
    // Class 5 closure for the strict ingredient-direct leg: the plain buyable
    // form scans all serving-eligible products through the
    // index_pipeline_state nested loop and post-filters (prod EXPLAIN
    // 2026-08-04: 3.2-3.9s); the sargable shape flips it to a trigram
    // BitmapOr (0.7-1.5s) with prod-verified identical rows on
    // vitamin c serum / salicylic acid serum / niacinamide (and the bare
    // single-token ingredients) — parity that requires the recall_doc arm,
    // hence the flag below.
    process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH = 'enabled';
    try {
      const query = makeMockQuery([]);
      await fetchCanonicalChainRows({
        query: 'vitamin c serum',
        tokenMatch: true,
        verticalSearch: true,
        sargableTextWhere: true, // default eligibility = serving_eligible
        deps: { query },
      });
      const { sql } = query.calls[0];
      // still the buyable population
      expect(sql).toMatch(/ips\.serving_eligible = TRUE/);
      // non-sargable OR-arms gone from the text WHERE
      expect(sql).not.toMatch(/OR LOWER\(COALESCE\(m\.merchant_name, ''\)\) LIKE \$2/);
      expect(sql).not.toContain('FROM catalog_merchants seller');
      expect(sql).not.toMatch(/OR LOWER\(COALESCE\(p\.source_product_id, ''\)\) LIKE \$2/);
      // the sku/vertical OR-EXISTS recall arms (sw/sv) are excluded too — one
      // OR-EXISTS disjunct pushes the whole disjunction off the bitmap path
      // (prod EXPLAIN: 6.9s with them kept, worse than the plain form); the
      // recall_doc arm covers their recall while the flag is on
      expect(sql).not.toMatch(/FROM catalog_skus sw/);
      expect(sql).not.toMatch(/FROM catalog_skus sv/);
      // the compensating recall_doc arm is actually present
      expect(sql).toMatch(/p\.recall_doc LIKE ANY/);
      // token clause is the sargable (any-token superset) AND (overlap >= N) form
      expect(sql).toMatch(/AND \(\([^]*?\) >= 2\)\)/);
      // the verticalSearch RANK arms survive: sku identity (sx) and the
      // visible_option_labels / ingredient_ids score arms (ss/si) — projection
      // subplans that carry the SKU-ingredient signal without blocking the bitmap
      expect(sql).toMatch(/FROM catalog_skus sx/);
      expect(sql).toMatch(/FROM catalog_skus ss/);
      expect(sql).toMatch(/FROM catalog_skus si/);
    } finally {
      delete process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH;
    }
  });

  test('sargableTextWhere falls back to the plain WHERE when the recall_doc arm is off', async () => {
    // Without the recall_doc arm the sargable rewrite would LOSE recall: with
    // CANONICAL_CATALOG_RECALL_DOC_MATCH disabled, prod row-diff on bare
    // "glycerin" showed 22/25 rows recalled ONLY by the sku/vertical EXISTS
    // arms (catalog_skus.ingredient_ids is populated for part of the catalog,
    // and single-significant-token queries get no tokenWhere compensation).
    // The buyable opt-in therefore only takes effect while the flag is on;
    // flag-off keeps the complete plain clause.
    delete process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH;
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'glycerin toner',
      tokenMatch: true,
      verticalSearch: true,
      sargableTextWhere: true,
      deps: { query },
    });
    const { sql } = query.calls[0];
    // full plain clause intact, including the sku/vertical recall arms
    expectSellerFilter(sql);
    expect(sql).toMatch(/OR LOWER\(COALESCE\(p\.source_product_id, ''\)\) LIKE \$2/);
    expect(sql).toMatch(/FROM catalog_skus sw/);
    expect(sql).toMatch(/FROM catalog_skus sv/);
    // tokenWhere stays in its plain (non-sargable) form
    expect(sql).toMatch(/OR \(\([^]*?\) >= 2\)/);
    expect(sql).toMatch(/ips\.serving_eligible = TRUE/);
  });

  test('citable sargable lane does not depend on the recall_doc flag (index_eligible)', async () => {
    // The flag gate is scoped to the buyable sargableTextWhere opt-in only:
    // citable callers never pass verticalSearch, so their rewrite drops no
    // live recall and must keep working with the flag off.
    delete process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH;
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'hair butter for damaged hair',
      tokenMatch: true,
      eligibility: 'index_eligible',
      deps: { query },
    });
    const { sql } = query.calls[0];
    expect(sql).not.toMatch(/OR LOWER\(COALESCE\(m\.merchant_name, ''\)\) LIKE \$2/);
    expect(sql).not.toContain('FROM catalog_merchants seller');
    expect(sql).toMatch(/AND \(\([^]*?\) >= 2\)\)/);
    expect(sql).toMatch(/ips\.index_eligible = TRUE/);
  });

  test('sargableTextWhere without tokenMatch does not rewrite (full buyable clause intact)', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'vitamin c serum',
      sargableTextWhere: true, // tokenMatch OFF -> no sargable lane
      deps: { query },
    });
    const { sql } = query.calls[0];
    expectSellerFilter(sql);
    expect(sql).toMatch(/OR LOWER\(COALESCE\(p\.source_product_id, ''\)\) LIKE \$2/);
    expect(sql).toMatch(/ips\.serving_eligible = TRUE/);
  });

  test('citable non-tokenMatch lane keeps the full clause (index_eligible alone does not rewrite)', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'lipstick',
      eligibility: 'index_eligible', // tokenMatch OFF
      deps: { query },
    });
    const { sql } = query.calls[0];
    // without tokenMatch the sargable rewrite must NOT engage — full clause intact
    expectSellerFilter(sql);
    expect(sql).toMatch(/OR LOWER\(COALESCE\(p\.source_product_id, ''\)\) LIKE \$2/);
    expect(sql).toMatch(/ips\.index_eligible = TRUE/);
  });

  test('keeps product-level catalog rows on the default recall path', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', deps: { query } });
    const { sql } = query.calls[0];
    expect(sql).toMatch(/NULL::text\s+AS sku_key/);
    expect(sql).toMatch(/NULL::text\s+AS offer_id/);
    expect(sql).toMatch(/COALESCE\(m\.merchant_id, p\.merchant_id\) AS merchant_id/);
  });

  test('can include SKU and offer rows for offer-aware callers', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', includeSkuOffers: true, deps: { query } });
    const { sql } = query.calls[0];
    // Sku and offer columns are surfaced through the collapsing LATERAL, which
    // correlates on the product and joins the offer to its own sku.
    const lateral = skuOfferLateralOf(sql);
    expect(lateral).toMatch(/FROM catalog_skus s/);
    expect(lateral).toMatch(/JOIN catalog_offers o\s+ON o\.sku_key = s\.sku_key/);
    expect(lateral).toMatch(/WHERE s\.product_key = p\.product_key/);
    // The columns callers actually read off the row — all from the ONE served listing.
    expect(sql).toMatch(/served\.sku_image_url/);
    expect(sql).toMatch(/served\.currency/);
    expect(sql).toMatch(/served\.merchant_effective_price/);
  });

  test('returns the rows array as-is from the underlying query', async () => {
    const fakeRows = [
      { product_key: 'a', offer_id: 'o1', rank_score: 290 },
      { product_key: 'b', offer_id: 'o2', rank_score: 280 },
    ];
    const query = makeMockQuery(fakeRows);
    const out = await fetchCanonicalChainRows({ query: 'lipstick', deps: { query } });
    expect(out).toBe(fakeRows);
  });

  test('limit param bounds row_limit between ROW_LIMIT_MIN and ROW_LIMIT_MAX', async () => {
    const query = makeMockQuery([]);
    // Tiny limit
    await fetchCanonicalChainRows({ query: 'lipstick', limit: 1, deps: { query } });
    expect(query.calls[0].params[3]).toBe(__internal.ROW_LIMIT_MIN);
    // Huge limit
    await fetchCanonicalChainRows({ query: 'lipstick', limit: 10000, deps: { query } });
    expect(query.calls[1].params[3]).toBe(__internal.ROW_LIMIT_MAX);
  });

  test('non-numeric limit falls back to DEFAULT_LIMIT', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', limit: 'xyz', deps: { query } });
    // DEFAULT_LIMIT (12) * ROW_LIMIT_MULTIPLIER (6) = 72, above ROW_LIMIT_MIN (50) so it wins.
    // Asserted as a LIVE number rather than as ROW_LIMIT_MIN: pinning it to the clamp would hold for any
    // row multiplier <= 4 and quietly stop noticing multiplier changes, which is what an earlier draft of
    // this test did.
    expect(query.calls[0].params[3]).toBe(72);
    // candidate_limit at the default depth is MIN-pinned (12 * 4 = 48 > 25), asserted so the candidate
    // side of the default path is not blind.
    expect(query.calls[0].params[2]).toBe(48);
  });

  // The over-fetch multipliers decide how much work this query does. Measured on prod 2026-08-05 the
  // beauty direct-recall lane asked for limit=48 and got 192 candidates / 288 rows to serve ~48-67
  // products, with the query costing 1.9-5.5s (60-98% of that lane). Both stages ORDER BY rank_score
  // DESC before their cap, so a smaller multiplier drops the lowest-ranked rows.
  test('over-fetch multipliers scale candidate_limit and row_limit off the caller limit', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', limit: 48, deps: { query } });
    // $3 = candidate_limit, $4 = row_limit. These are the SHIPPED defaults; a change here is a change to
    // how deep every canonical recall lane looks, so it should have to be made deliberately.
    expect(query.calls[0].params[2]).toBe(192); // 48 * 4
    expect(query.calls[0].params[3]).toBe(288); // 48 * 6
  });

  test('over-fetch multipliers are tunable without a deploy', async () => {
    process.env.CANONICAL_CHAIN_CANDIDATE_MULTIPLIER = '2';
    process.env.CANONICAL_CHAIN_ROW_MULTIPLIER = '3';
    jest.resetModules();
    try {
      // eslint-disable-next-line global-require
      const reloaded = require('../src/services/canonicalCatalogSearch');
      const query = makeMockQuery([]);
      await reloaded.fetchCanonicalChainRows({ query: 'lipstick', limit: 48, deps: { query } });
      expect(query.calls[0].params[2]).toBe(96);
      expect(query.calls[0].params[3]).toBe(144);
    } finally {
      delete process.env.CANONICAL_CHAIN_CANDIDATE_MULTIPLIER;
      delete process.env.CANONICAL_CHAIN_ROW_MULTIPLIER;
      jest.resetModules();
    }
  });

  // ------------------------------------------------------------------------
  // Market-aware recall (2026-05-09): the trigger was Round Lab market=KR
  // products surfacing in US users' canonical_chain results despite the
  // external-seed-direct path already filtering by market. This brings
  // the canonical-chain helper to parity.
  // ------------------------------------------------------------------------

  test('marketId omitted: no market filter (legacy behaviour)', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', deps: { query } });
    const { sql } = query.calls[0];
    // The canonical-scope override token only appears when marketWhere is built
    expect(sql).not.toMatch(/eps\.market\s*=/);
  });

  test('marketId set: SQL filters Path B by eps.market while letting canonical scope + Path A through', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', marketId: 'US', deps: { query } });
    const { sql, params } = query.calls[0];
    // Path A merchant rows pass through (COALESCE(platform,'') <> 'external_seed'
    // — ADR-009, gated on platform so merch_obs_ external seeds still get the
    // market filter; COALESCE keeps NULL-platform connected rows on Path A)
    expect(sql).toMatch(/COALESCE\(p\.platform, ''\) <> 'external_seed'/);
    // Canonical-scope override (Phase 7a / Path C agent rows surface across markets)
    expect(sql).toMatch(/p\.pdp_scope = 'multi_merchant_canonical'/);
    // Path B filter via EXISTS subquery on external_product_seeds.market
    expect(sql).toMatch(/EXISTS \(\s*SELECT 1 FROM external_product_seeds eps/);
    expect(sql).toMatch(/eps\.market\s*=\s*\$\d+/);
    // Last param is the uppercased market
    expect(params[params.length - 1]).toBe('US');
  });

  test('marketId is uppercased before binding to SQL param', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'lipstick', marketId: 'kr', deps: { query } });
    const { params } = query.calls[0];
    expect(params[params.length - 1]).toBe('KR');
  });

  test('marketId composes with merchantId + categoryPathPrefix without param-index conflicts', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'lipstick',
      merchantId: 'shop_42',
      categoryPathPrefix: 'beauty/makeup/lip/',
      categoryMode: 'category_browse',
      marketId: 'US',
      deps: { query },
    });
    const { sql, params } = query.calls[0];
    // Order: $1 query, $2 query_like, $3 candidate_limit, $4 row_limit,
    //        $5 merchant_id, $6 category_path_exact, $7 category_path_prefix, $8 market
    expect(params[4]).toBe('shop_42');
    expect(params[5]).toBe('beauty/makeup/lip');
    expect(params[6]).toBe('beauty/makeup/lip/%');
    expect(params[7]).toBe('US');
    // SQL references all three in their respective binds
    expect(sql).toMatch(/AND p\.merchant_id = \$5/);
    expect(sql).toMatch(/p\.category_path = \$6 OR p\.category_path LIKE \$7/);
    expect(sql).toMatch(/eps\.market\s*=\s*\$8/);
  });

  test('brandFilter scopes category canonical recall to the requested brand', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'fenty lipstick',
      categoryPathPrefix: 'beauty/makeup/lip/',
      categoryMode: 'category_browse',
      marketId: 'US',
      brandFilter: { canonical: 'Fenty Beauty', alias: 'fenty', brand_key: 'fenty_beauty' },
      deps: { query },
    });
    const { sql, params } = query.calls[0];

    expect(params[4]).toBe('beauty/makeup/lip');
    expect(params[5]).toBe('beauty/makeup/lip/%');
    expect(params[6]).toBe('US');
    expect(params).toContain('%fenty beauty%');
    expect(params).toContain('%fentybeauty%');
    expect(params).toContain('%fenty%');
    expect(sql).toMatch(/p\.category_path = \$5 OR p\.category_path LIKE \$6/);
    expect(sql).toMatch(/eps\.market\s*=\s*\$7/);
    expect(sql).toMatch(/AND \(\(\s*lower\(concat_ws\(' ',\s*p\.brand,/);
    expect(sql).toMatch(/FROM external_product_seeds eps_brand/);
    expect(sql).toMatch(/eps_brand\.external_product_id = p\.source_product_id/);
    expect(sql).toMatch(/eps_brand\.seed_data->'derived'->'recall'->>'brand_name'/);
  });
});

describe('canonicalCatalogSearch.__internal helpers', () => {
  test('normalizeQuery trims + lowercases, returns "" for null/undefined', () => {
    expect(__internal.normalizeQuery('  Lipstick  ')).toBe('lipstick');
    expect(__internal.normalizeQuery(null)).toBe('');
    expect(__internal.normalizeQuery(undefined)).toBe('');
    expect(__internal.normalizeQuery('')).toBe('');
  });

  test('clampLimit handles invalid + boundary cases', () => {
    expect(__internal.clampLimit(undefined, 12, 1, 100)).toBe(12);
    expect(__internal.clampLimit(NaN, 12, 1, 100)).toBe(12);
    expect(__internal.clampLimit(-5, 12, 1, 100)).toBe(12);
    expect(__internal.clampLimit(0, 12, 1, 100)).toBe(12);
    expect(__internal.clampLimit(50, 12, 1, 100)).toBe(50);
    expect(__internal.clampLimit(500, 12, 1, 100)).toBe(100);
    expect(__internal.clampLimit(0.5, 12, 1, 100)).toBe(1); // floor → 0 → fallback
  });

  test('buildBrandFilterTerms normalizes canonical brand, alias, and compact brand key', () => {
    expect(
      __internal.buildBrandFilterTerms({
        canonical: 'Fenty Beauty',
        alias: 'fenty',
        brand_key: 'fenty_beauty',
      }),
    ).toEqual(['fenty beauty', 'fenty']);
  });
});

describe('canonicalCatalogSearch recall_doc match lane (ADR-020, flag-gated)', () => {
  const FLAG = 'CANONICAL_CATALOG_RECALL_DOC_MATCH';
  const savedFlag = process.env[FLAG];

  afterEach(() => {
    if (savedFlag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = savedFlag;
  });

  test('flag off (unset) -> SQL contains no recall_doc reference (serving unchanged)', async () => {
    delete process.env[FLAG];
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'vitamin c serum',
      marketId: 'US',
      deps: { query },
    });
    const { sql, params } = query.calls[0];
    expect(sql).not.toMatch(/recall_doc/);
    expect(sql).not.toMatch(/recall_market/);
    expect(params.some((p) => Array.isArray(p))).toBe(false);
  });

  test.each(['off', 'false', '0', 'disabled', ''])(
    'flag value %p stays off',
    async (value) => {
      process.env[FLAG] = value;
      const query = makeMockQuery([]);
      await fetchCanonicalChainRows({ query: 'lip balm', deps: { query } });
      expect(query.calls[0].sql).not.toMatch(/recall_doc/);
    },
  );

  test.each(['enabled', 'on', '1', 'true', ' TRUE '])(
    'flag value %p turns the lane on',
    async (value) => {
      process.env[FLAG] = value;
      const query = makeMockQuery([]);
      await fetchCanonicalChainRows({ query: 'lip balm', deps: { query } });
      expect(query.calls[0].sql).toMatch(/p\.recall_doc LIKE ANY\(\$\d+::text\[\]\)/);
    },
  );

  test('flag on + marketId -> LIKE ANY arm, recall_market guard, patterns param appended', async () => {
    process.env[FLAG] = 'enabled';
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'Vitamin C Serum',
      marketId: 'us',
      deps: { query },
    });
    const { sql, params } = query.calls[0];

    expect(sql).toMatch(/p\.recall_doc IS NOT NULL/);
    const armMatch = sql.match(/p\.recall_doc LIKE ANY\(\$(\d+)::text\[\]\)/);
    expect(armMatch).not.toBeNull();
    const patternsIdx = Number(armMatch[1]) - 1;
    const patterns = params[patternsIdx];
    expect(Array.isArray(patterns)).toBe(true);
    expect(patterns).toEqual(
      expect.arrayContaining(['%vitamin c serum%', '%vitamin c%', '%c serum%', '%vitamin%', '%serum%']),
    );

    const guardMatch = sql.match(
      /p\.recall_market IS NULL OR p\.recall_market = \$(\d+)/,
    );
    expect(guardMatch).not.toBeNull();
    expect(params[Number(guardMatch[1]) - 1]).toBe('US');

    // Regression guard: appending the recall-doc binds must not renumber the
    // fixed leading params.
    expect(params[0]).toBe('vitamin c serum');
    expect(params[1]).toBe('%vitamin c serum%');

    // Every $N referenced in the SQL must resolve to a supplied param.
    const maxBind = Math.max(
      ...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])),
    );
    expect(maxBind).toBe(params.length);
  });

  test('flag on without marketId -> no recall_market guard', async () => {
    process.env[FLAG] = 'on';
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'niacinamide toner', deps: { query } });
    const { sql } = query.calls[0];
    expect(sql).toMatch(/p\.recall_doc LIKE ANY/);
    expect(sql).not.toMatch(/recall_market/);
  });

  test('flag on -> citable sargable lane (tokenMatch + index_eligible) also gains the arm', async () => {
    process.env[FLAG] = 'true';
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'hair butter damaged',
      tokenMatch: true,
      eligibility: 'index_eligible',
      deps: { query },
    });
    expect(query.calls[0].sql).toMatch(/p\.recall_doc LIKE ANY/);
  });

  // The recall-doc arm's presence under a category prefix follows the
  // category-browse text union, because that is what decides whether the text
  // branch of whereClause is used at all. Both sides are driven: with the
  // union ON the arm belongs in the statement, with the kill-switch thrown it
  // must not be built. The 08P01 pin (highest $n referenced === params
  // supplied) is asserted on BOTH — that invariant is what these tests exist
  // for and it holds either way.
  test('flag on + categoryPathPrefix + union ON -> recall_doc arm present, binds integral (08P01 guard)', async () => {
    process.env[FLAG] = 'enabled';
    process.env.CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION = 'on';
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'vitamin c serum',
      categoryPathPrefix: 'beauty/skincare/serum/',
      categoryMode: 'category_browse',
      marketId: 'US',
      deps: { query },
    });
    const { sql, params } = query.calls[0];
    expect(sql).toMatch(/p\.recall_doc LIKE ANY/);
    expect(sql).toMatch(/p\.recall_market/);
    expect(params.some((p) => Array.isArray(p))).toBe(true);
    const maxBind = Math.max(
      ...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])),
    );
    expect(maxBind).toBe(params.length);
  });

  test('flag on + categoryPathPrefix + union OFF -> no recall_doc arm and no orphan binds (08P01 guard)', async () => {
    process.env[FLAG] = 'enabled';
    process.env.CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION = 'off';
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'vitamin c serum',
      categoryPathPrefix: 'beauty/skincare/serum/',
      categoryMode: 'category_browse',
      marketId: 'US',
      deps: { query },
    });
    delete process.env.CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION;
    const { sql, params } = query.calls[0];
    // Kill-switch thrown: the category branch discards textWhereClause, so the
    // recall-doc arm (and its patterns/market-guard binds) must not be built
    // at all — otherwise the statement declares fewer $n placeholders than
    // supplied params and Postgres rejects every category-lane query (08P01).
    expect(sql).not.toMatch(/recall_doc/);
    expect(sql).not.toMatch(/recall_market/);
    expect(params.some((p) => Array.isArray(p))).toBe(false);
    const maxBind = Math.max(
      ...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])),
    );
    expect(maxBind).toBe(params.length);
  });

  test('flag off leaves no blank-line artifact where the arm would interpolate (buyable lane)', async () => {
    delete process.env[FLAG];
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'hair butter for damaged hair',
      tokenMatch: true,
      deps: { query },
    });
    const { sql } = query.calls[0];
    // tokenWhere is the last arm of textWhereClause; with the flag off the
    // clause must close immediately after it (pre-recall-doc bytes), with no
    // extra indent-only line from an empty `${recallDocWhere}` interpolation.
    expect(sql).toMatch(/\) >= 2\)\n  \)/);
    expect(sql).not.toMatch(/\) >= 2\)\n *\n/);
  });

  test('flag off leaves no blank-line artifact on the citable sargable lane either', async () => {
    delete process.env[FLAG];
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'hair butter for damaged hair',
      tokenMatch: true,
      eligibility: 'index_eligible',
      deps: { query },
    });
    const { sql } = query.calls[0];
    expect(sql).toMatch(/\) >= 2\)\)\n  \)/);
    expect(sql).not.toMatch(/\) >= 2\)\)\n *\n/);
  });

  test('flag unset vs flag=disabled -> byte-identical SQL and params', async () => {
    delete process.env[FLAG];
    const q1 = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'vitamin c serum',
      marketId: 'US',
      tokenMatch: true,
      deps: { query: q1 },
    });
    process.env[FLAG] = 'disabled';
    const q2 = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'vitamin c serum',
      marketId: 'US',
      tokenMatch: true,
      deps: { query: q2 },
    });
    expect(q2.calls[0].sql).toBe(q1.calls[0].sql);
    expect(q2.calls[0].params).toEqual(q1.calls[0].params);
  });

  test('flag is read per call, not at module load', async () => {
    delete process.env[FLAG];
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'sunscreen', deps: { query } });
    expect(query.calls[0].sql).not.toMatch(/recall_doc/);
    process.env[FLAG] = 'enabled';
    await fetchCanonicalChainRows({ query: 'sunscreen', deps: { query } });
    expect(query.calls[1].sql).toMatch(/p\.recall_doc LIKE ANY/);
  });
});

describe('canonicalCatalogSearch rank v2 + market-exemption fix (ADR-020, flag-gated)', () => {
  const RANK_FLAG = 'CANONICAL_CATALOG_RANK_V2';
  const DOC_FLAG = 'CANONICAL_CATALOG_RECALL_DOC_MATCH';
  const savedRank = process.env[RANK_FLAG];
  const savedDoc = process.env[DOC_FLAG];

  afterEach(() => {
    if (savedRank === undefined) delete process.env[RANK_FLAG];
    else process.env[RANK_FLAG] = savedRank;
    if (savedDoc === undefined) delete process.env[DOC_FLAG];
    else process.env[DOC_FLAG] = savedDoc;
  });

  // Option combos exercised for flag-off byte-identity. Covers the plain path,
  // market/merchant/category binds, tokenMatch (plain + citable sargable),
  // brandFilter, and the offer fan-out.
  const COMBOS = [
    { name: 'base', args: { query: 'vitamin c serum' } },
    { name: 'market', args: { query: 'vitamin c serum', marketId: 'US' } },
    {
      name: 'merchant+category+market',
      args: {
        query: 'vitamin c serum',
        merchantId: 'merch_abc',
        categoryPathPrefix: 'beauty/skincare/serum/',
        categoryMode: 'category_browse',
        marketId: 'kr',
      },
    },
    {
      name: 'tokenMatch buyable',
      args: { query: 'hair butter for damaged hair', tokenMatch: true, marketId: 'US' },
    },
    {
      name: 'tokenMatch citable sargable',
      args: {
        query: 'hair butter for damaged hair',
        tokenMatch: true,
        eligibility: 'index_eligible',
      },
    },
    {
      name: 'brandFilter+offers',
      args: {
        query: 'fenty lipstick',
        includeSkuOffers: true,
        brandFilter: { canonical: 'Fenty Beauty' },
        marketId: 'US',
      },
    },
  ];

  async function capture(args) {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ ...args, deps: { query } });
    return query.calls[0];
  }

  describe.each([
    ['recall-doc flag off', () => delete process.env[DOC_FLAG]],
    ['recall-doc flag on', () => { process.env[DOC_FLAG] = 'enabled'; }],
  ])('flag-off byte-identity (%s)', (_label, setDocFlag) => {
    test.each(COMBOS)(
      'combo $name: SQL and params identical across unset and every off spelling',
      async ({ args }) => {
        setDocFlag();
        delete process.env[RANK_FLAG];
        const baseline = await capture(args);

        // Legacy shape preserved: +200 provenance arm, no v2 markers.
        expect(baseline.sql).toMatch(/THEN 200 ELSE 0 END/);
        expect(baseline.sql).not.toMatch(/LIKE \$2\s+THEN 120 ELSE 0 END/);
        expect(baseline.sql).not.toMatch(/p\.recall_doc LIKE \$2/);
        expect(baseline.sql).not.toMatch(
          /pdp_scope = 'multi_merchant_canonical'\s+THEN\s+20 ELSE/,
        );
        if (args.marketId) {
          // Market exemption stays the bare legacy pass-through.
          expect(baseline.sql).toMatch(/OR p\.pdp_scope = 'multi_merchant_canonical'\s*\n\s*OR EXISTS/);
          expect(baseline.sql).not.toMatch(
            /pdp_scope = 'multi_merchant_canonical' AND \(p\.recall_market/,
          );
        }

        for (const value of ['', '0', 'false', 'off', 'disabled', 'no']) {
          process.env[RANK_FLAG] = value;
          const run = await capture(args);
          expect(run.sql).toBe(baseline.sql);
          expect(run.params).toEqual(baseline.params);
        }
      },
    );
  });

  test('flag off: base combo pushes no extra binds (params stay $1..$4)', async () => {
    delete process.env[RANK_FLAG];
    delete process.env[DOC_FLAG];
    const { params } = await capture({ query: 'vitamin c serum' });
    expect(params).toHaveLength(4);
  });

  test.each(['enabled', 'on', '1', 'true', ' TRUE '])(
    'flag value %p turns rank v2 on',
    async (value) => {
      process.env[RANK_FLAG] = value;
      const { sql } = await capture({ query: 'lip balm' });
      expect(sql).toMatch(/LIKE \$2\s+THEN 120 ELSE 0 END/);
      expect(sql).not.toMatch(/THEN 200 ELSE 0 END/);
    },
  );

  test('flag on: rank arms are title-phrase 120, all-token coverage 80, recall_doc 60, scope 20', async () => {
    process.env[RANK_FLAG] = 'enabled';
    delete process.env[DOC_FLAG];
    const { sql, params } = await capture({ query: 'Vitamin C Serum' });

    // +120 phrase-in-title (reuses $2 = '%vitamin c serum%')
    expect(sql).toMatch(
      /CASE WHEN LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$2\s+THEN 120 ELSE 0 END/,
    );
    // +80 all-token coverage: tokens vitamin + serum ('c' < 3 chars dropped),
    // AND-joined (title OR brand) pairs with fresh binds.
    expect(sql).toMatch(
      /\(LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$(\d+) OR LOWER\(COALESCE\(p\.brand, ''\)\) LIKE \$\1\) AND \(LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$(\d+) OR LOWER\(COALESCE\(p\.brand, ''\)\) LIKE \$\2\)/,
    );
    expect(sql).toMatch(/\)\)\s+THEN\s+80 ELSE 0 END/); // coverage arm (paren-closed), distinct from brand-exact = $1 THEN 80
    expect(params).toContain('%vitamin%');
    expect(params).toContain('%serum%');
    // +60 recall_doc phrase hit (rank arm — present even with the recall-doc
    // MATCH lane flag off; it scores, it does not recall)
    expect(sql).toMatch(
      /CASE WHEN p\.recall_doc IS NOT NULL AND p\.recall_doc LIKE \$2\s+THEN\s+60 ELSE 0 END/,
    );
    // provenance bonus scaled 200 -> 20
    expect(sql).toMatch(
      /CASE WHEN p\.pdp_scope = 'multi_merchant_canonical'\s+THEN\s+20 ELSE 0 END/,
    );
    expect(sql).not.toMatch(/THEN 200 ELSE 0 END/);
    // recall-doc MATCH lane stayed off: no LIKE ANY arm in the WHERE
    expect(sql).not.toMatch(/LIKE ANY/);

    // existing identity-exact arms keep their weights
    expect(sql).toMatch(/= \$1\s+THEN 105 ELSE 0 END/);
    expect(sql).toMatch(/= \$1\s+THEN 100 ELSE 0 END/);
    expect(sql).toMatch(/= \$1\s+THEN\s+90 ELSE 0 END/);
    expect(sql).toMatch(/= \$1\s+THEN\s+80 ELSE 0 END/);
  });

  test('flag on: no significant tokens -> coverage arm omitted, other v2 arms intact', async () => {
    process.env[RANK_FLAG] = 'enabled';
    delete process.env[DOC_FLAG];
    // 'bb' is < 3 chars; no significant tokens survive.
    const { sql, params } = await capture({ query: 'bb' });
    expect(sql).toMatch(/THEN 120 ELSE 0 END/);
    expect(sql).toMatch(/THEN\s+60 ELSE 0 END/);
    expect(sql).toMatch(/THEN\s+20 ELSE 0 END/);
    expect(sql).not.toMatch(/\)\)\s+THEN\s+80 ELSE 0 END/); // no coverage arm
    expect(params).toHaveLength(4); // no coverage binds pushed
  });

  test('flag on + marketId: canonical-scope exemption tightens to recall_market', async () => {
    process.env[RANK_FLAG] = 'enabled';
    delete process.env[DOC_FLAG];
    const { sql, params } = await capture({ query: 'sunscreen', marketId: 'us' });

    const m = sql.match(
      /OR \(p\.pdp_scope = 'multi_merchant_canonical' AND \(p\.recall_market IS NULL OR p\.recall_market = \$(\d+)\)\)/,
    );
    expect(m).not.toBeNull();
    expect(params[Number(m[1]) - 1]).toBe('US');
    // bare unconditional exemption is gone
    expect(sql).not.toMatch(/OR p\.pdp_scope = 'multi_merchant_canonical'\s*\n\s*OR EXISTS/);
    // Path A + eps.market arms untouched
    expect(sql).toMatch(/COALESCE\(p\.platform, ''\) <> 'external_seed'/);
    expect(sql).toMatch(/eps\.market\s*=\s*\$\d+/);
  });

  test('flag on without marketId: no market filter and no recall_market guard', async () => {
    process.env[RANK_FLAG] = 'enabled';
    delete process.env[DOC_FLAG];
    const { sql } = await capture({ query: 'sunscreen' });
    expect(sql).not.toMatch(/recall_market/);
    expect(sql).not.toMatch(/eps\.market/);
  });

  test('both flags on: combined SQL sane, params numbering intact (max $n === params.length)', async () => {
    process.env[RANK_FLAG] = 'enabled';
    process.env[DOC_FLAG] = 'enabled';
    // NOTE: no categoryPathPrefix here — on the category branch the
    // !categoryBind guard in the recall-doc lane skips building (and binding)
    // the LIKE ANY arm entirely (pinned by the '08P01 guard' test in the
    // recall-doc describe above), so this combo exercises the text branch,
    // where the recall-doc lane and the rank-v2 arms actually coexist. The
    // category-branch rank-arm bind integrity has its own test below.
    const { sql, params } = await capture({
      query: 'hair butter for damaged hair',
      tokenMatch: true,
      marketId: 'US',
      merchantId: 'merch_abc',
    });

    // rank v2 arms + tightened exemption + recall-doc LIKE ANY lane coexist
    expect(sql).toMatch(/THEN 120 ELSE 0 END/);
    expect(sql).toMatch(
      /pdp_scope = 'multi_merchant_canonical' AND \(p\.recall_market IS NULL OR p\.recall_market = \$\d+\)/,
    );
    expect(sql).toMatch(/p\.recall_doc LIKE ANY\(\$\d+::text\[\]\)/);
    expect(sql).not.toMatch(/THEN 200 ELSE 0 END/);

    // every $N referenced resolves to a supplied param, and none are unused
    const maxBind = Math.max(
      ...[...sql.matchAll(/\$(\d+)/g)].map((x) => Number(x[1])),
    );
    expect(maxBind).toBe(params.length);
    // fixed leading binds not renumbered
    expect(params[0]).toBe('hair butter for damaged hair');
    expect(params[1]).toBe('%hair butter for damaged hair%');
  });

  test('flag on + categoryPathPrefix: rank-arm binds stay integral on the category branch (08P01 guard)', async () => {
    process.env[RANK_FLAG] = 'enabled';
    delete process.env[DOC_FLAG];
    // The union ships dark; this test asserts the UNION form, so switch it on.
    process.env.CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION = 'on';
    const { sql, params } = await capture({
      query: 'vitamin c serum',
      categoryPathPrefix: 'beauty/skincare/serum/',
      categoryMode: 'category_browse',
      marketId: 'US',
      tokenMatch: true,
    });

    // Category branch active. Under the default text union the category arm
    // is OR'd with the text arms rather than replacing them; rank_score is
    // computed in both modes, so every rank-v2 bind pushed above must still be
    // referenced. The `AND $2::text IS NOT NULL` no-op belongs to the
    // kill-switch form only and must be gone here.
    expect(sql).toMatch(
      /\(\(p\.category_path IS NOT NULL AND \(p\.category_path = \$\d+ OR p\.category_path LIKE \$\d+\)\)\n *OR \(/,
    );
    expect(sql).not.toMatch(/\$2::text IS NOT NULL/);

    // Coverage-arm binds ('vitamin' + 'serum'; 'c' < 3 chars dropped) are
    // pushed AND referenced inside the rank_score coverage CASE.
    const cov = sql.match(
      /\(LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$(\d+) OR LOWER\(COALESCE\(p\.brand, ''\)\) LIKE \$\1\) AND \(LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$(\d+) OR LOWER\(COALESCE\(p\.brand, ''\)\) LIKE \$\2\)/,
    );
    expect(cov).not.toBeNull();
    expect(params[Number(cov[1]) - 1]).toBe('%vitamin%');
    expect(params[Number(cov[2]) - 1]).toBe('%serum%');
    expect(sql).toMatch(/\)\)\s+THEN\s+80 ELSE 0 END/); // coverage arm present

    // The 08P01 pin: highest $n referenced === number of supplied params —
    // no rank-arm / tokenScore / market bind may be pushed-but-orphaned when
    // the category branch discards textWhereClause.
    const maxBind = Math.max(
      ...[...sql.matchAll(/\$(\d+)/g)].map((x) => Number(x[1])),
    );
    expect(maxBind).toBe(params.length);
    delete process.env.CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION;
  });

  test('rank v2 flag is read per call, not at module load', async () => {
    delete process.env[RANK_FLAG];
    delete process.env[DOC_FLAG];
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'sunscreen', deps: { query } });
    expect(query.calls[0].sql).toMatch(/THEN 200 ELSE 0 END/);
    process.env[RANK_FLAG] = 'enabled';
    await fetchCanonicalChainRows({ query: 'sunscreen', deps: { query } });
    expect(query.calls[1].sql).toMatch(/THEN 120 ELSE 0 END/);
    expect(query.calls[1].sql).not.toMatch(/THEN 200 ELSE 0 END/);
  });

  test('__internal.buildSignificantTokens matches the tokenMatch lane rules', () => {
    expect(__internal.buildSignificantTokens('hair butter for damaged hair')).toEqual([
      'hair', 'butter', 'damaged',
    ]);
    expect(__internal.buildSignificantTokens('vitamin c serum')).toEqual(['vitamin', 'serum']);
    expect(__internal.buildSignificantTokens('bb')).toEqual([]);
  });

  test('__internal.isRankV2Enabled honors enabled/on/1/true only', () => {
    for (const v of ['enabled', 'on', '1', 'true', ' TRUE ']) {
      expect(__internal.isRankV2Enabled({ CANONICAL_CATALOG_RANK_V2: v })).toBe(true);
    }
    for (const v of ['', '0', 'false', 'off', 'disabled', 'yes-ish', undefined]) {
      expect(__internal.isRankV2Enabled({ CANONICAL_CATALOG_RANK_V2: v })).toBe(false);
    }
  });
});

describe('__internal.buildRecallDocMatchPatterns', () => {
  const build = (q) => __internal.buildRecallDocMatchPatterns(q);

  test('phrase + adjacent bigrams + significant long tokens, all %-wrapped', () => {
    expect(build('vitamin c serum')).toEqual([
      '%vitamin c serum%',
      '%vitamin c%',
      '%c serum%',
      '%vitamin%',
      '%serum%',
    ]);
  });

  test('lowercases and trims input', () => {
    expect(build('  Vitamin C SERUM ')).toEqual(build('vitamin c serum'));
    for (const p of build('Fenty GLOSS Bomb')) {
      expect(p).toBe(p.toLowerCase());
    }
  });

  test('single-token query emits just the phrase pattern (deduped)', () => {
    expect(build('lipstick')).toEqual(['%lipstick%']);
  });

  test('tokens shorter than 4 chars and stopwords are excluded from single-token patterns', () => {
    const patterns = build('best gel for dry skin');
    // "best"/"for" are stopwords, "gel"/"dry" are < 4 chars, "skin" qualifies.
    expect(patterns).toContain('%skin%');
    expect(patterns).not.toContain('%best%');
    expect(patterns).not.toContain('%for%');
    expect(patterns).not.toContain('%gel%');
    expect(patterns).not.toContain('%dry%');
    // Bigrams stay verbatim over the raw token sequence (LIKE needs contiguity).
    expect(patterns).toContain('%best gel%');
    expect(patterns).toContain('%gel for%');
    expect(patterns).toContain('%for dry%');
    expect(patterns).toContain('%dry skin%');
  });

  test('caps at RECALL_DOC_PATTERN_CAP patterns', () => {
    const longQuery = Array.from({ length: 30 }, (_, i) => `ingredient${i}`).join(' ');
    const patterns = build(longQuery);
    expect(patterns.length).toBe(__internal.RECALL_DOC_PATTERN_CAP);
    expect(__internal.RECALL_DOC_PATTERN_CAP).toBe(16);
  });

  test('empty / null query -> []', () => {
    expect(build('')).toEqual([]);
    expect(build('   ')).toEqual([]);
    expect(build(null)).toEqual([]);
    expect(build(undefined)).toEqual([]);
  });
});

describe('canonicalCatalogSearch deterministic tie-break (Class 4, flag-gated)', () => {
  const TIEBREAK_FLAG = 'CANONICAL_CATALOG_DETERMINISTIC_TIEBREAK';
  const saved = process.env[TIEBREAK_FLAG];

  afterEach(() => {
    if (saved === undefined) delete process.env[TIEBREAK_FLAG];
    else process.env[TIEBREAK_FLAG] = saved;
  });

  async function capture(args) {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ ...args, deps: { query } });
    return query.calls[0];
  }

  test('flag off: legacy recency tie-break byte-for-byte', async () => {
    delete process.env[TIEBREAK_FLAG];
    const { sql } = await capture({ query: 'vitamin c serum', marketId: 'US' });
    expect(sql).toMatch(/ORDER BY rank_score DESC, p\.updated_at DESC/);
    expect(sql).toMatch(/ORDER BY rank_score DESC, c\.product_updated_at DESC/);
    expect(sql).not.toMatch(/ORDER BY rank_score DESC, p\.product_key/);
  });

  test('flag on: equal-rank ordering pinned to product_key, recency out of the tie-break', async () => {
    // The point of the flag: a bulk restamp of updated_at must not be able to
    // reshuffle serving order (the 2026-07-30 restamp turned the release gate
    // red with no code change because rank ties broke on recency).
    process.env[TIEBREAK_FLAG] = 'enabled';
    const { sql, params } = await capture({ query: 'vitamin c serum', marketId: 'US' });
    expect(sql).toMatch(/ORDER BY rank_score DESC, p\.product_key ASC/);
    expect(sql).toMatch(/ORDER BY rank_score DESC, c\.product_key ASC/);
    expect(sql).not.toMatch(/ORDER BY rank_score DESC, p\.updated_at DESC/);
    expect(sql).not.toMatch(/ORDER BY rank_score DESC, c\.product_updated_at DESC/);
    // Bind integrity (08P01 idiom): the flag adds no binds and orphans none.
    const maxBind = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    expect(maxBind).toBe(params.length);
  });

  test('flag on composes with rank v2 + recall-doc + browse mode without bind drift', async () => {
    process.env[TIEBREAK_FLAG] = 'enabled';
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH = 'enabled';
    try {
      const { sql, params } = await capture({
        query: 'vitamin c serum',
        merchantId: 'merch_abc',
        categoryPathPrefix: 'beauty/skincare/serum/',
        categoryMode: 'category_browse',
        marketId: 'US',
      });
      expect(sql).toMatch(/ORDER BY rank_score DESC, p\.product_key ASC/);
      const maxBind = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect(maxBind).toBe(params.length);
    } finally {
      delete process.env.CANONICAL_CATALOG_RANK_V2;
      delete process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH;
    }
  });
});

describe('canonicalCatalogSearch multi-product set diversity (#1927, flag-gated)', () => {
  const SET_FLAG = 'CANONICAL_CATALOG_SET_DIVERSITY';
  const saved = process.env[SET_FLAG];
  const {
    applyMultiProductSetTopCap,
    rowIsMultiProductSet,
    MULTI_PRODUCT_SET_QUOTA_SHARE,
  } = __internal;

  afterEach(() => {
    if (saved === undefined) delete process.env[SET_FLAG];
    else process.env[SET_FLAG] = saved;
  });

  async function capture(args, rows = []) {
    const query = makeMockQuery(rows);
    const out = await fetchCanonicalChainRows({ ...args, deps: { query } });
    return { ...query.calls[0], out };
  }

  // A row as the driver returns it: product_family lives in the payload JSON.
  const row = (key, family, rankScore = 20) => ({
    product_key: key,
    rank_score: rankScore,
    product_payload: family ? { product_family: family } : {},
  });
  const set = (key, rankScore) => row(key, 'set_or_collection', rankScore);
  const single = (key, rankScore) => row(key, 'single_formula', rankScore);
  const shape = (rows) => rows.map((r) => (rowIsMultiProductSet(r) ? 'S' : 's')).join('');

  describe('flag off', () => {
    const COMBOS = [
      { name: 'text mode', args: { query: 'gel moisturizer', marketId: 'US' } },
      { name: 'sku/offer', args: { query: 'gel moisturizer', includeSkuOffers: true, limit: 48 } },
      {
        name: 'category browse',
        args: {
          query: 'gel moisturizer',
          categoryPathPrefix: 'beauty/skincare/',
          categoryMode: 'category_browse',
        },
      },
      { name: 'token match', args: { query: 'gel moisturizer', tokenMatch: true, verticalSearch: true } },
    ];

    test.each(COMBOS)('combo $name: SQL + params identical across every off spelling', async ({ args }) => {
      delete process.env[SET_FLAG];
      const base = await capture(args);
      for (const spelling of ['', 'disabled', 'off', '0', 'false', 'no']) {
        process.env[SET_FLAG] = spelling;
        const other = await capture(args);
        expect(other.sql).toBe(base.sql);
        expect(other.params).toEqual(base.params);
      }
    });

    test('rows are returned in driver order, untouched', async () => {
      delete process.env[SET_FLAG];
      const rows = [set('a'), set('b'), set('c'), set('d'), single('e'), single('f')];
      const { out } = await capture({ query: 'gel moisturizer' }, rows);
      expect(out).toEqual(rows);
      expect(shape(out)).toBe('SSSSss');
    });
  });

  describe('flag on: quota at the candidate cut', () => {
    test('splits the CTE and cuts with the quota, never before rank_score', async () => {
      process.env[SET_FLAG] = 'enabled';
      const { sql } = await capture({ query: 'gel moisturizer', includeSkuOffers: true, limit: 48 });
      expect(sql).toMatch(/WITH matched_products AS \(/);
      expect(sql).toMatch(/candidate_products AS \(/);
      expect(sql).toMatch(/row_number\(\) OVER \(/);
      // A demoted set must still outrank every row in a LOWER tie group, so the
      // demotion flag sorts AFTER rank_score and the window partitions by it.
      expect(sql).toMatch(/PARTITION BY m\.rank_score, m\.is_multi_product_set/);
      expect(sql).toMatch(/ORDER BY rank_score DESC, set_quota_demoted ASC,/);
      // The cut happens exactly once — in the quota CTE, not the inner one.
      expect(sql.match(/LIMIT \$3/g)).toHaveLength(1);
    });

    test('quota bind is a share of the candidate budget, and no bind is orphaned', async () => {
      process.env[SET_FLAG] = 'enabled';
      const { sql, params } = await capture({ query: 'gel moisturizer', includeSkuOffers: true, limit: 48 });
      const candidateLimit = params[2];
      expect(params[params.length - 1]).toBe(
        Math.max(1, Math.ceil(candidateLimit * MULTI_PRODUCT_SET_QUOTA_SHARE)),
      );
      // 08P01 idiom: every declared placeholder is supplied and vice versa.
      const maxBind = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect(maxBind).toBe(params.length);
    });

    test('product_family is read from the payload, in projection only — never in a WHERE', async () => {
      process.env[SET_FLAG] = 'enabled';
      const { sql } = await capture({ query: 'gel moisturizer' });
      expect(sql).toMatch(/p\.product_payload->>'external_seed_product_family'/);
      expect(sql).toMatch(/p\.product_payload->>'product_family'/);
      expect(sql).toMatch(/AS is_multi_product_set/);
      const whereBlock = sql.slice(sql.indexOf('WHERE '), sql.indexOf('    )'));
      expect(whereBlock).not.toMatch(/product_family/);
    });

    test('composes with rank v2 + recall-doc + deterministic tie-break without bind drift', async () => {
      process.env[SET_FLAG] = 'enabled';
      process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
      process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH = 'enabled';
      process.env.CANONICAL_CATALOG_DETERMINISTIC_TIEBREAK = 'enabled';
      try {
        const { sql, params } = await capture({
          query: 'hydrating barrier moisturizer fragrance free',
          marketId: 'US',
          includeSkuOffers: true,
          limit: 48,
        });
        expect(sql).toMatch(/ORDER BY m\.product_key ASC/);
        const maxBind = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
        expect(maxBind).toBe(params.length);
      } finally {
        delete process.env.CANONICAL_CATALOG_RANK_V2;
        delete process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH;
        delete process.env.CANONICAL_CATALOG_DETERMINISTIC_TIEBREAK;
      }
    });

    test('a query that ASKS for a set is exempt — SQL identical to flag off', async () => {
      delete process.env[SET_FLAG];
      const off = await capture({ query: 'korean skincare gift set', includeSkuOffers: true, limit: 48 });
      process.env[SET_FLAG] = 'enabled';
      for (const q of ['korean skincare gift set', 'starter kit for dry skin', 'discovery set', 'full routine bundle']) {
        const on = await capture({ query: q, includeSkuOffers: true, limit: 48 });
        expect(on.sql).toBe(off.sql.replace(/korean skincare gift set/g, q));
        expect(on.sql).not.toMatch(/matched_products/);
      }
    });

    test('"easy to pack for travel" is a SIZE intent, not a set intent — diversity still applies', async () => {
      process.env[SET_FLAG] = 'enabled';
      const { sql } = await capture({ query: 'easy to pack for travel' });
      expect(sql).toMatch(/matched_products/);
    });
  });

  describe('flag on: head cap over the returned rows', () => {
    test('holds sets to 2 per rolling window of 8', async () => {
      process.env[SET_FLAG] = 'enabled';
      const rows = [
        set('a'), set('b'), set('c'), set('d'),
        single('e'), single('f'), single('g'), single('h'), single('i'), single('j'),
      ];
      const { out } = await capture({ query: 'gel moisturizer' }, rows);
      expect(out.slice(0, 8).filter(rowIsMultiProductSet)).toHaveLength(2);
      expect(shape(out)).toBe('SSssssssSS');
    });

    test('demotes but never drops: every input row appears exactly once', async () => {
      process.env[SET_FLAG] = 'enabled';
      const rows = [set('a'), set('b'), set('c'), single('d'), single('e'), set('f'), single('g')];
      const { out } = await capture({ query: 'gel moisturizer' }, rows);
      expect(out).toHaveLength(rows.length);
      expect(out.map((r) => r.product_key).sort()).toEqual(rows.map((r) => r.product_key).sort());
    });

    test('never crosses a rank_score boundary — a matching set keeps its lead', async () => {
      // The ladder firing is the case this must not touch: "korean skincare
      // set" scores the set 140 and a single 80, so the set stays on top.
      process.env[SET_FLAG] = 'enabled';
      const rows = [
        set('hit1', 140), set('hit2', 140), set('hit3', 140),
        single('low1', 80), single('low2', 80),
      ];
      const { out } = await capture({ query: 'gel moisturizer' }, rows);
      expect(out.map((r) => r.product_key)).toEqual(['hit1', 'hit2', 'hit3', 'low1', 'low2']);
    });

    test('reorders only inside a tie group', async () => {
      process.env[SET_FLAG] = 'enabled';
      const rows = [
        set('s20a', 20), set('s20b', 20), set('s20c', 20), single('p20', 20),
        single('p10', 10),
      ];
      const { out } = await capture({ query: 'gel moisturizer' }, rows);
      // p20 is promoted over s20c (same score); p10 never moves up a group.
      expect(out.map((r) => r.product_key)).toEqual(['s20a', 's20b', 'p20', 's20c', 'p10']);
    });

    test('an all-set tie group keeps its received order', async () => {
      process.env[SET_FLAG] = 'enabled';
      const rows = [set('a'), set('b'), set('c'), set('d')];
      const { out } = await capture({ query: 'gel moisturizer' }, rows);
      expect(out.map((r) => r.product_key)).toEqual(['a', 'b', 'c', 'd']);
    });
  });

  describe('rowIsMultiProductSet reads the same payload precedence as the SQL', () => {
    test.each([
      ['product_family', { product_family: 'set_or_collection' }, true],
      ['external_seed_product_family', { external_seed_product_family: 'set_or_collection' }, true],
      ['external_seed_product_kind.family', { external_seed_product_kind: { family: 'set_or_collection' } }, true],
      ['mixed case + padding', { product_family: '  Set_Or_Collection ' }, true],
      ['single_formula', { product_family: 'single_formula' }, false],
      ['unclassified row fails open', {}, false],
      ['null payload fails open', null, false],
    ])('%s -> %s', (_label, payload, expected) => {
      expect(rowIsMultiProductSet({ product_payload: payload })).toBe(expected);
    });

    test('a payload delivered as JSON text is parsed, not ignored', () => {
      expect(rowIsMultiProductSet({ product_payload: '{"product_family":"set_or_collection"}' })).toBe(true);
      expect(rowIsMultiProductSet({ product_payload: 'not json' })).toBe(false);
    });
  });

  test('applyMultiProductSetTopCap is pure — the input array is not mutated', () => {
    const rows = [set('a'), set('b'), set('c'), single('d')];
    const before = rows.map((r) => r.product_key);
    const out = applyMultiProductSetTopCap(rows);
    expect(rows.map((r) => r.product_key)).toEqual(before);
    expect(out.rows).not.toBe(rows);
    expect(out.deferred_count).toBe(1);
  });
});

describe('canonicalCatalogSearch product-form agreement (ADR-020 phase 1, flag-gated)', () => {
  const ENV_KEYS = ['CANONICAL_CATALOG_RANK_V2', 'CANONICAL_CATALOG_FORM_AGREEMENT'];
  let saved;

  beforeEach(() => {
    saved = {};
    for (const k of ENV_KEYS) saved[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  async function runQuery(query) {
    const q = makeMockQuery();
    await fetchCanonicalChainRows({ query, marketId: 'US', limit: 8, deps: { query: q } });
    return q.calls[0];
  }

  /**
   * The bind VALUES belonging to the form arm alone. Asserting on the whole
   * params array is wrong: the coverage arm already pushes `%<token>%` for
   * every significant token, so `%fragrance%` and `%parfum%` can appear there
   * for reasons that have nothing to do with this arm.
   */
  function formArmBinds({ sql, params }) {
    // The arm spans two lines (form regex AND NOT tool regex).
    const m = sql.match(/LOWER\(COALESCE\(p\.title, ''\)\) ~ \$(\d+)\s*\n\s*AND LOWER\(COALESCE\(p\.title, ''\)\) !~ \$(\d+)/);
    if (!m) return null;
    return { form: params[Number(m[1]) - 1], tool: params[Number(m[2]) - 1] };
  }

  test('flag off emits no form arm and pushes no binds', async () => {
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    delete process.env.CANONICAL_CATALOG_FORM_AGREEMENT;
    const off = await runQuery('lightweight gel moisturizer for acne-prone skin');

    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const on = await runQuery('lightweight gel moisturizer for acne-prone skin');

    expect(on.sql).not.toBe(off.sql);
    expect(formArmBinds(off)).toBeNull();
    // Purely additive: one form-pattern bind and one tool-exclusion bind.
    expect(formArmBinds(on).form).toContain('moisturizer');
    expect(formArmBinds(on).form).toMatch(/^\\y\(.+\)\\y$/);
    expect(on.params.length).toBe(off.params.length + 3); // form + tool + surface
  });

  test('fires only under rank v2 — the legacy arm stays byte-identical', async () => {
    delete process.env.CANONICAL_CATALOG_RANK_V2;
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const legacy = await runQuery('gentle cleanser for dry skin');
    expect(legacy.sql).toContain("p.pdp_scope = 'multi_merchant_canonical'              THEN 200");
    expect(legacy.sql).not.toMatch(/THEN {2,}60 ELSE 0 END/);
  });

  test('boosts titles carrying the query form noun, at +60 and title-only', async () => {
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const { sql, params } = await runQuery('lightweight gel moisturizer for acne-prone skin');

    expect(params).toContain('%moisturizer%');
    // The arm must not consult brand: a brand named "Mask" says nothing about
    // what the product is.
    expect(formArmBinds({ sql, params })).not.toBeNull();
    // The arm must not consult brand.
    const armText = sql.slice(sql.indexOf('~ $'), sql.indexOf('THEN  60'));
    expect(armText).not.toContain('p.brand');
  });

  test('texture words are NOT forms — "gel" must not collect the boost', async () => {
    // The regression this arm exists to prevent: if "gel" counted as a form,
    // "Heartleaf Soothing Gel MASK" would be boosted for a gel-moisturizer
    // query, which is exactly the row being demoted.
    expect(__internal.PRODUCT_FORM_TITLE_PATTERNS.has('gel')).toBe(false);
    for (const texture of ['cream', 'oil', 'balm', 'powder', 'mist', 'stick', 'water', 'milk', 'foam']) {
      expect({ texture, isForm: __internal.PRODUCT_FORM_TITLE_PATTERNS.has(texture) }).toEqual({
        texture,
        isForm: false,
      });
    }
    expect(__internal.PRODUCT_FORM_TITLE_PATTERNS.has('moisturizer')).toBe(true);
    // 'mask' was REMOVED: it boosted six TIRTIR "Mask Fit ... Cushion"
    // foundations, and no corpus query exercises it.
    expect(__internal.PRODUCT_FORM_TITLE_PATTERNS.has('mask')).toBe(false);
  });

  test('a query naming no product form emits no arm (monotone: never a penalty)', async () => {
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const withForm = await runQuery('hydrating moisturizer');
    const withoutForm = await runQuery('hydrating glow radiance');
    expect(withForm.params).toContain('%moisturizer%');
    // No form token in the query -> only the recall_doc arm scores 60, and the
    // query carries one fewer bind than the form-bearing one.
    expect(withoutForm.sql.match(/THEN {2}60 ELSE 0 END/g) || []).toHaveLength(1);
    expect(withForm.sql.match(/THEN {2}60 ELSE 0 END/g) || []).toHaveLength(2);
  });

  test('"fragrance" maps to the TITLE vocabulary, never to itself', async () => {
    // Prod regression 2026-08-07: real perfumes are titled "Eau de Parfum";
    // the titles literally containing "fragrance" are body mists. Boosting the
    // query word itself would promote the mists this arm must leave alone.
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const binds = formArmBinds(await runQuery('woody fragrance under $80'));
    expect(binds.form).toBe('\\y(parfum|cologne)\\y');
    // The query word itself must never be a title pattern here.
    expect(binds.form).not.toContain('fragrance');
  });

  test('title patterns are deduped when two query tokens share one', async () => {
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const binds = formArmBinds(await runQuery('perfume parfum cologne'));
    const alts = binds.form.replace(/^\\y\(|\)\\y$/g, '').split('|');
    expect(new Set(alts).size).toBe(alts.length);
  });

  test('multiple form nouns in one query all contribute (OR, not AND)', async () => {
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const binds = formArmBinds(await runQuery('lipstick and mascara'));
    expect(binds.form).toContain('lipstick');
    expect(binds.form).toContain('mascara');
    expect(binds.form).toContain('|');
  });

  test('category-bucket mode stays bind-consistent (the 08P01 trap this file warns about)', async () => {
    // The recall_doc arm had to be suppressed under a category prefix because
    // its binds live in the text WHERE branch, which category mode discards.
    // The form arm is different — it lives in the RANK expression, which is
    // emitted on both branches — so its binds are always referenced. Asserted
    // rather than assumed, because getting this wrong fails every category
    // query in prod, not in CI.
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const q = makeMockQuery();
    await fetchCanonicalChainRows({
      query: 'red lipstick',
      categoryPathPrefix: 'beauty/makeup/lip/',
      categoryMode: 'category_browse',
      marketId: 'US',
      limit: 8,
      deps: { query: q },
    });
    const { sql, params } = q.calls[0];
    const maxPlaceholder = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    expect({ maxPlaceholder, supplied: params.length }).toEqual({
      maxPlaceholder,
      supplied: maxPlaceholder,
    });
    // ...and the form arm really is present on the category branch.
    expect(params.some((p) => String(p).includes('lipstick'))).toBe(true);
  });

  // --- regressions found in adversarial review of the first cut ----------

  test('form matching is word-bounded: "damask" is not a mask, "perfumed" is not a perfume', async () => {
    // Unanchored LIKE '%mask%' matched "DaMASK Rose Hydrating Toner" (a toner)
    // and '%perfume%' matched "PERFUMEd Body Lotion". Invisible to the
    // acceptance rubric, whose own regexes are already \b-bounded — so the
    // harness could never have falsified it.
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const perfumeRe = new RegExp(
      formArmBinds(await runQuery('vanilla perfume')).form.replace(/\\y/g, '\\b'),
    );
    expect(perfumeRe.test('perfumed body lotion')).toBe(false);
    expect(perfumeRe.test('tobacco vanille eau de parfum')).toBe(true);
    // 'perfume' is not a title pattern at all now — the titles that say
    // "Perfume" are a body-cream line and a reed diffuser.
    expect(perfumeRe.test('perfume nourishing body cream pure')).toBe(false);
  });

  test('"spf" is not a sunscreen title pattern — it is stamped across complexion products', async () => {
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const { form } = formArmBinds(await runQuery('sunscreen for oily skin'));
    expect(form).toContain('sunscreen');
    // Would have boosted "Tinted Moisturizer SPF 30" and "Foundation SPF 15".
    expect(form).not.toMatch(/\|spf\||\(spf\|/);
    const re = new RegExp(form.replace(/\\y/g, '\\b'));
    expect(re.test('laura mercier tinted moisturizer spf 30')).toBe(false);
    expect(re.test('airbrush flawless foundation spf 15')).toBe(false);
    expect(re.test('unseen sunscreen spf 40')).toBe(true);
  });

  test('applicators never collect the form boost', async () => {
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const { tool } = formArmBinds(await runQuery('full coverage foundation'));
    const re = new RegExp(tool.replace(/\\y/g, '\\b'));
    for (const t of [
      'foundation brush 01',
      'cushion puff applicator',
      'arocell face mask silicone brush skin care tools moisturizer applicator',
    ]) {
      expect({ t, excluded: re.test(t) }).toEqual({ t, excluded: true });
    }
    expect(re.test('liquid touch weightless foundation')).toBe(false);
  });

  test('multi-product sets are excluded from the form boost (#1927 interaction)', async () => {
    // applyMultiProductSetTopCap can only swap a set with a single of EQUAL
    // rank_score — it is tie-group scoped. A set titled "Moisturizer Duo"
    // taking +60 would land in a higher tie group and become undemotable,
    // reintroducing the head-crowding #1927 shipped to prevent through a
    // channel that cap cannot see.
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    const { sql } = await runQuery('hydrating moisturizer');
    const arm = sql.slice(sql.indexOf('~ $'), sql.indexOf('THEN  60'));
    expect(arm).toContain("IS DISTINCT FROM 'set_or_collection'");
  });

  test('title vocabulary is not narrower than the rubric for the forms it covers', () => {
    // Two form vocabularies in one repo will drift. The rubric
    // (scripts/lib/adr020_recall_relevance.cjs) is authoritative; a title
    // pattern set narrower than it means real products of the right form are
    // relatively DEMOTED for lacking a merchandiser keyword.
    const f = __internal.queryFormTitlePatterns;
    expect(f(['sunscreen'])).toEqual(expect.arrayContaining(['sun stick', 'sun milk']));
    expect(f(['moisturizer'])).toEqual(expect.arrayContaining(['lotion', 'gel cream', 'water gel']));
    expect(f(['serum'])).toEqual(expect.arrayContaining(['ampoule']));
    expect(f(['concealer'])).toEqual(expect.arrayContaining(['corrector']));
    // ...but 'spf' stays out: it is stamped across complexion titles.
    expect(f(['sunscreen'])).not.toContain('spf');
  });

  test('formAgreementEffectiveFor reports whether the arm FIRED, not the flag', async () => {
    // A bare flag stamp would read true across the whole lane; this arm is
    // query-conditional, so the soak could not be sliced to the requests
    // actually reordered. Also guards the #1933 shape: inert without rank v2.
    const { formAgreementEffectiveFor } = require('../src/services/canonicalCatalogSearch');
    const on = { CANONICAL_CATALOG_RANK_V2: 'enabled', CANONICAL_CATALOG_FORM_AGREEMENT: 'enabled' };
    expect(formAgreementEffectiveFor('hydrating moisturizer', on)).toBe(true);
    expect(formAgreementEffectiveFor('moisturizers', on)).toBe(true);
    // Query names no form the lexicon covers -> arm cannot fire.
    expect(formAgreementEffectiveFor('glow radiance', on)).toBe(false);
    // Chinese queries cannot reach the English lexicon.
    expect(formAgreementEffectiveFor('红色口红', on)).toBe(false);
    // Inert without either gate.
    expect(formAgreementEffectiveFor('hydrating moisturizer', { CANONICAL_CATALOG_RANK_V2: 'enabled' })).toBe(false);
    expect(formAgreementEffectiveFor('hydrating moisturizer', { CANONICAL_CATALOG_FORM_AGREEMENT: 'enabled' })).toBe(false);
  });

  test('form lookup survives punctuation and plurals', () => {
    const f = __internal.queryFormTitlePatterns;
    // Each of these yielded NO form before: one comma, or a plural, was enough
    // to silence the arm on ordinary phrasing.
    const M = f(['moisturizer']);
    expect(M).toContain('moisturizer');
    expect(f(['moisturizer,'])).toEqual(M);
    expect(f(['moisturizer.'])).toEqual(M);
    expect(f(['moisturizers'])).toEqual(M);
    expect(f(['lipsticks'])).toEqual(['lipstick']);
    expect(f(['glow', 'radiance'])).toEqual([]);
  });

  test('mainlineLaneConfig parses the flag exactly as src/server.js does', () => {
    // Regression: this read the flag through this file's {enabled,on,1,true}
    // set while server.js uses parseBooleanEnv {1,true,yes,y,on}. Since every
    // sibling flag here is spelled `enabled`, setting the mainline flag to
    // `enabled` gave a DARK lane in prod and a harness stamping
    // token_match:true — the instrument defect, inverted and self-certifying.
    const { parseBooleanEnv } = require('../src/api/gateway/access/invokeAuthEmergencyFallback');
    for (const v of ['enabled', 'yes', 'y', 'true', '1', 'on', 'off', 'no', '', undefined]) {
      expect({
        v,
        lane: mainlineLaneConfig({ PIVOT_BEAUTY_MAINLINE_TOKEN_MATCH_ENABLED: v }).tokenMatch,
      }).toEqual({ v, lane: parseBooleanEnv(v, false) });
      expect({
        v,
        lane: mainlineLaneConfig({ PIVOT_BEAUTY_MAINLINE_SARGABLE_TEXT_WHERE_ENABLED: v })
          .sargableTextWhere,
      }).toEqual({ v, lane: parseBooleanEnv(v, false) });
    }
  });

  test('mainlineLaneConfig carries every flag-derived param the mainline passes', () => {
    // The drift this helper exists to prevent recurred within hours: #1935 gave
    // the mainline `sargableTextWhere` and the harness kept measuring without
    // it. That form DROPS three WHERE arms, so it changes the candidate set,
    // not just the plan. When a new flag-derived param is added to the mainline
    // call site, add it here and to this list.
    expect(Object.keys(mainlineLaneConfig({})).sort()).toEqual(
      ['sargableTextWhere', 'tokenMatch'],
    );
  });

  test('binds stay consistent with placeholders (Postgres 08P01 guard)', async () => {
    process.env.CANONICAL_CATALOG_RANK_V2 = 'enabled';
    process.env.CANONICAL_CATALOG_FORM_AGREEMENT = 'enabled';
    for (const q of ['moisturizer', 'lightweight gel moisturizer for acne-prone skin', 'red lipstick']) {
      const { sql, params } = await runQuery(q);
      const maxPlaceholder = Math.max(
        ...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])),
      );
      expect({ q, maxPlaceholder, supplied: params.length }).toEqual({
        q,
        maxPlaceholder,
        supplied: maxPlaceholder,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// MECHANISM 1: a resolved category prefix must never discard the query text.
//
// Measured live on prod 2026-08-20 through the public read tier: "shampoo",
// "conditioner", "hair mask", "hair care" and "hair oil" all returned ZERO
// products, and a trailing space did NOT rescue them (unlike the cache-keyed
// zeros — see mcp-server/test/publicReadSearchZeroResults.test.js). Those
// queries resolve a category prefix, and a prefix used to REPLACE the
// query-text predicate outright.
//
// The catalog breaks that in two directions, both already measured in
// src/services/beautyTaxonomy.js:14-18 —
//   sparse/mis-aimed bucket: "shampoo" -> BROWSE 0 rows, TEXT 48/48 hits.
//   over-broad bucket:       "hair care" -> the PARENT prefix `beauty/`, where
//                            categoryScore is a flat +90 on every row.
//
// Both sides of each contract are driven, and each test is written so the
// kill-switch (CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION=off) restores the
// old SQL and fails it — a fix that no-ops cannot pass.
describe('canonicalCatalogSearch category-browse text union (Mechanism 1)', () => {
  const UNION_FLAG = 'CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION';

  afterEach(() => {
    delete process.env[UNION_FLAG];
  });

  // Same call as browse() but WITHOUT forcing the flag on, so the default-state
  // test can observe whatever the env actually says.
  async function browseRaw() {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'shampoo',
      categoryPathPrefix: 'beauty/haircare/',
      categoryMode: 'category_browse',
      deps: { query },
    });
    return query.calls[0];
  }

  // The union SHIPS DARK, so every test of its behaviour must switch it on
  // explicitly. Tests of the default state set the env themselves.
  async function browse(overrides = {}) {
    if (process.env[UNION_FLAG] === undefined) process.env[UNION_FLAG] = 'on';
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'shampoo',
      categoryPathPrefix: 'beauty/haircare/',
      categoryMode: 'category_browse',
      deps: { query },
      ...overrides,
    });
    return query.calls[0];
  }

  test('browse mode recalls the bucket OR the query text — a sparse bucket cannot hide text matches', async () => {
    const { sql } = await browse();
    // The two arms are OR'd, so a row that matches the title but sits OUTSIDE
    // the (empty / mis-aimed) bucket is still recalled. This is the assertion
    // that "shampoo -> BROWSE 0 rows" can no longer produce a zero page.
    expect(sql).toMatch(
      /WHERE \(\(p\.category_path IS NOT NULL AND \(p\.category_path = \$\d+ OR p\.category_path LIKE \$\d+\)\)\n\s+OR \(/,
    );
    // Title AND brand arms adjacent — this pair exists ONLY in textWhereClause,
    // so it cannot be satisfied by the rank-v2 CASE arm (which is built in both
    // modes and would make a bare /title LIKE \$2/ assertion vacuous).
    expect(sql).toMatch(
      /LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$2\s*\n\s*OR LOWER\(COALESCE\(p\.brand, ''\)\) LIKE \$2/,
    );
  });

  test('the category arm SURVIVES the union — browse recall is widened, never narrowed', async () => {
    const { sql, params } = await browse();
    // A row under the prefix that matches no text arm must still be recalled,
    // exactly as before. The union is additive by construction; if the category
    // predicate were replaced rather than OR'd this would be a recall
    // REGRESSION dressed as a fix.
    expect(sql).toMatch(/p\.category_path = \$5 OR p\.category_path LIKE \$6/);
    expect(params[4]).toBe('beauty/haircare');
    expect(params[5]).toBe('beauty/haircare/%');
    expect(sql).toMatch(/THEN 90 ELSE 0 END/); // categoryScore still applied
  });

  test('text matches outrank EVERY arm a non-matching bucket row can accumulate', async () => {
    const { sql } = await browse();
    // The over-broad-bucket half of the defect: with `beauty/` as the prefix the WHERE admits everything,
    // so only the ORDER BY can keep the shopper's rows inside the candidate cut.
    //
    // THE THRESHOLD IS THE SUM, NOT THE LARGEST ARM. A pure-bucket row collects provenance AND
    // categoryScore together — under rank v1 that is 200 + 90 = 290, not 200. Asserting `boost > 200`
    // passed for any weight in 201..289, every one of which silently reverts this fix. Parse both arms out
    // of the emitted SQL and compare against their sum, so the assertion tracks the constants instead of
    // restating one of them.
    const boost = sql.match(
      /LIKE \$2 OR LOWER\(COALESCE\(p\.brand, ''\)\) LIKE \$2\)[\s\S]{0,600}?THEN (\d+) ELSE 0 END/,
    );
    expect(boost).not.toBeNull();
    const provenance = sql.match(/pdp_scope = 'multi_merchant_canonical'\s+THEN (\d+) ELSE 0 END/);
    const category = sql.match(/p\.category_path LIKE \$6\) THEN (\d+) ELSE 0 END/);
    expect(provenance).not.toBeNull();
    expect(category).not.toBeNull();
    expect(Number(boost[1])).toBeGreaterThan(Number(provenance[1]) + Number(category[1]));
  });

  test('multi-product sets are excluded from the boost — the top cap can only swap EQUAL ranks', async () => {
    const { sql } = await browse();
    // applyMultiProductSetTopCap is tie-group scoped by construction, so an arm that lifts a set into a
    // strictly higher tie group makes it undemotable and re-opens #1927. The +60 form arm carries this
    // exclusion for exactly this reason; an arm several times larger needs it more, not less.
    const boostArm = sql.match(
      /CASE WHEN \(LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$2[\s\S]{0,600}?THEN \d+ ELSE 0 END/,
    );
    expect(boostArm).not.toBeNull();
    expect(boostArm[0]).toMatch(/IS DISTINCT FROM 'set_or_collection'/);
  });

  test('the boost is browse-only — in text mode every surviving row already matched', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'shampoo', deps: { query } });
    // Keyed on the arm's SHAPE, never on its weight. A negative assertion pinned to a magic literal goes
    // vacuous the moment the literal moves — which is how re-weighting and deleting this gate could have
    // shipped together, applying the boost to every text-mode query, with the whole suite green.
    expect(query.calls[0].sql).not.toMatch(/IS DISTINCT FROM 'set_or_collection' THEN \d+ ELSE 0 END/);
  });

  test('MUTANT CHECK: the kill-switch restores the pre-union SQL exactly', async () => {
    process.env[UNION_FLAG] = 'off';
    const { sql } = await browse();
    // Old behaviour: the category branch REPLACES the text predicate, keeping
    // the $2 bind alive only through the `AND $2::text IS NOT NULL` no-op.
    expect(sql).toMatch(/AND \$2::text IS NOT NULL/);
    expect(sql).not.toMatch(
      /LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$2\s*\n\s*OR LOWER\(COALESCE\(p\.brand, ''\)\) LIKE \$2/,
    );
    expect(sql).not.toMatch(/IS DISTINCT FROM 'set_or_collection' THEN \d+ ELSE 0 END/);
  });

  test('the union ships DARK — default off, and only explicit on-values enable it', async () => {
    // Inverted from the first cut of this PR, deliberately. The union fixes a
    // defect, so flag-off is the broken behaviour and default-on was the
    // instinct — but the plan cost is unmeasured and the caller-gate
    // interaction may make it a no-op, so it merges inert. See the flag's
    // comment for the two measurements required before flipping it.
    delete process.env[UNION_FLAG];
    const { sql } = await browseRaw();
    expect(sql).toMatch(/AND \$2::text IS NOT NULL/);

    for (const value of ['', '   ', 'off', '0', 'false', 'no', 'n', 'disabled', 'never', 'nonsense']) {
      process.env[UNION_FLAG] = value;
      expect((await browseRaw()).sql).toMatch(/AND \$2::text IS NOT NULL/);
    }
    // Generous on the ON side too: this gets flipped by hand under time pressure.
    for (const value of ['on', 'ON', ' On ', '1', 'true', 'yes', 'y', 'enabled']) {
      process.env[UNION_FLAG] = value;
      expect((await browseRaw()).sql).not.toMatch(/AND \$2::text IS NOT NULL/);
    }
  });

  test('binds stay integral on both sides of the switch (08P01 guard)', async () => {
    for (const value of [undefined, 'off']) {
      if (value === undefined) delete process.env[UNION_FLAG];
      else process.env[UNION_FLAG] = value;
      const { sql, params } = await browse({ marketId: 'US', tokenMatch: true, verticalSearch: true });
      const maxBind = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect(maxBind).toBe(params.length);
    }
  });
});

// ---------------------------------------------------------------------------
// An EMPTY rank arm must contribute ZERO BYTES.
//
// The file already documents this technique for recallDocArm — carry the leading newline+indent inside
// the fragment, so that with the feature off the interpolation adds nothing and the generated SQL is
// byte-identical to pre-feature output. The union's boost arm originally interpolated on its own line and
// silently added 11 bytes to EVERY non-browse and every kill-switched statement, falsifying the
// byte-identity claim its own comment made.
//
// Nothing caught that: this repo's "byte-identical" tests compare two calls of the SAME build against each
// other, never against main, so a constant offset present in both sides is invisible to them. This test
// pins the shape of the rank block's tail instead, which is where such an offset lands.
describe('canonicalCatalogSearch empty rank arms contribute zero bytes', () => {
  const UNION_FLAG = 'CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION';
  afterEach(() => { delete process.env[UNION_FLAG]; });

  // categoryScore, verticalScore and tokenScore are all empty on this call, and each is interpolated on
  // its own line by long-standing code — so exactly THREE indent-only lines are expected between the
  // provenance arm and the closing paren. A fourth means a newly added arm is padding every statement
  // that does not use it.
  const TAIL = /THEN 200 ELSE 0 END\n( {10}\n){3} {8}\) AS rank_score/;

  test('text mode: the boost arm adds no bytes when it is not built', async () => {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ query: 'shampoo', deps: { query } });
    expect(query.calls[0].sql).toMatch(TAIL);
  });

  test('kill-switched browse mode: likewise', async () => {
    process.env[UNION_FLAG] = 'off';
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      query: 'shampoo',
      categoryPathPrefix: 'beauty/haircare/',
      categoryMode: 'category_browse',
      deps: { query },
    });
    // categoryScore IS built here, so the tail has two indent-only lines, not three.
    expect(query.calls[0].sql).toMatch(/THEN 90 ELSE 0 END\n( {10}\n){2} {8}\) AS rank_score/);
  });
});

// ---------------------------------------------------------------------------
// The union's text arm is NARROWER than the plain clause, for a measured reason.
//
// The union shipped taking the plain clause. Flipped on in prod 2026-08-20, cold prefix-resolving
// queries that return rows went from a 7.0-7.5s baseline to 9.3s / 9.5s / 14.2s / 18.6s. This file
// already measured why: one `OR EXISTS` disjunct forces the whole disjunction off the bitmap path
// (6.9s vs 3.2s for the same rows). An 18s query holds a pool connection for 18s, which is the shape
// that has wedged this service before.
//
// Both directions are driven. Removing an arm from the union must not remove it from TEXT recall, and
// the arms must not creep back into the union.
describe('canonicalCatalogSearch union text arm is the narrow, sargable-shaped one', () => {
  const UNION_FLAG = 'CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION';
  const DOC_FLAG = 'CANONICAL_CATALOG_RECALL_DOC_MATCH';

  afterEach(() => {
    delete process.env[UNION_FLAG];
    delete process.env[DOC_FLAG];
  });

  async function capture(args) {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({ ...args, deps: { query } });
    return query.calls[0];
  }

  // Everything from `WHERE (` up to the eligibility guard that follows it.
  function whereOf(sql) {
    const start = sql.indexOf('WHERE (');
    return sql.slice(start, sql.indexOf('\n        AND ', start));
  }

  const BROWSE = {
    query: 'hair mask',
    categoryPathPrefix: 'beauty/haircare/',
    categoryMode: 'category_browse',
    tokenMatch: true,
    verticalSearch: true,
    sargableTextWhere: true,
    marketId: 'US',
  };

  test('the catalog_skus OR-EXISTS arms are NOT in the union, even with verticalSearch on', async () => {
    process.env[UNION_FLAG] = 'on';
    process.env[DOC_FLAG] = 'enabled';
    const { sql } = await capture(BROWSE);
    const where = whereOf(sql);
    expect(where).not.toMatch(/OR EXISTS/);
    expect(where).not.toMatch(/catalog_skus/);
    // The cross-table and leading-wildcard arms go too, for the same plan reason.
    expect(where).not.toMatch(/m\.merchant_name/);
    expect(where).not.toMatch(/p\.source_product_id/);
  });

  test('what the union KEEPS is exactly what the measured win runs through', async () => {
    process.env[UNION_FLAG] = 'on';
    process.env[DOC_FLAG] = 'enabled';
    const where = whereOf((await capture(BROWSE)).sql);
    // toner and shampoo recovered as TITLE matches; brand/token/recall_doc carry the rest.
    expect(where).toMatch(/LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$2/);
    expect(where).toMatch(/LOWER\(COALESCE\(p\.brand, ''\)\) LIKE \$2/);
    expect(where).toMatch(/\) >= 2\)/);          // token-overlap arm
    expect(where).toMatch(/p\.recall_doc LIKE ANY/); // recall_doc arm
    // And the category arm is of course still there — the union is an OR, not a replacement.
    expect(where).toMatch(/p\.category_path = \$5 OR p\.category_path LIKE \$6/);
  });

  test('TEXT recall is untouched — the EXISTS arms are dropped from the UNION, not from the lane', async () => {
    // The inverse assertion. Without it, "narrow the union" and "delete vertical recall everywhere" are
    // indistinguishable to the suite.
    process.env[UNION_FLAG] = 'on';
    const { sql } = await capture({ query: 'niacinamide serum', tokenMatch: true, verticalSearch: true });
    const where = whereOf(sql);
    expect(where).toMatch(/OR EXISTS/);
    expect(where).toMatch(/catalog_skus/);
    expectSellerFilter(where);
    expect(where).toMatch(/p\.source_product_id/);
  });

  test('the union stays bind-integral with every expensive option on (08P01 guard)', async () => {
    // The dropped fragments reference $1/$2 only and push no binds of their own, so removing them cannot
    // orphan a param — but that is a property of the current code, not a law, so it is pinned.
    for (const doc of ['enabled', undefined]) {
      process.env[UNION_FLAG] = 'on';
      if (doc) process.env[DOC_FLAG] = doc; else delete process.env[DOC_FLAG];
      const { sql, params } = await capture({ ...BROWSE, brandFilter: 'laneige', merchantId: 'merch_x' });
      const maxBind = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect(maxBind).toBe(params.length);
    }
  });

  // WHAT THE UNION'S ARM IS GATED ON — the recall_doc COVERAGE arm, not the caller's election.
  //
  // #2039 pinned the opposite: that the arm must NOT vary with sargableTextWhere, asserted as byte-identity
  // across that axis. Prod EXPLAIN then showed the cost is the CROSS-TABLE merchant_name disjunct, and that
  // gating on the caller's election leaves every non-electing browse caller (the shopping browse lane
  // passes neither tokenMatch nor sargableTextWhere) on the 4.4s plan for no recall benefit. So the old
  // invariant was deliberately retired; these two tests replace it.
  test('with the coverage arm present the union is SINGLE-TABLE, whichever shape the caller elected', async () => {
    process.env[DOC_FLAG] = 'enabled';
    for (const sargableTextWhere of [true, false]) {
      const where = whereOf((await capture({ ...BROWSE, sargableTextWhere })).sql);
      const label = `sargable=${sargableTextWhere}`;
      // The cross-table arm is the one the prod EXPLAIN blamed: it forces the whole OR to be evaluated
      // after the merchants join, so the payload-JSON conjuncts detoast every serving-eligible row.
      expect({ label, m: /m\.merchant_name/.test(where) }).toEqual({ label, m: false });
      expect({ label, m: /OR EXISTS/.test(where) }).toEqual({ label, m: false });
      expect({ label, m: /p\.source_product_id/.test(where) }).toEqual({ label, m: false });
    }
  });

  test('WITHOUT the coverage arm the union keeps the complete-recall clause — the #1935 glycerin lesson', async () => {
    // 22/25 rows were lost when these arms were dropped without recall_doc present. Slower and correct
    // beats faster and wrong, so the flag-off path must NOT be narrowed.
    process.env[UNION_FLAG] = 'on';
    delete process.env[DOC_FLAG];
    const where = whereOf((await capture(BROWSE)).sql);
    expect(where).toMatch(/m\.merchant_name/);
    expect(where).toMatch(/OR EXISTS/);
    expect(where).toMatch(/p\.source_product_id/);
    // …and it is still a UNION, not a reversion to category-only.
    expect(where).toMatch(/LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$2/);
    expect(where).toMatch(/p\.category_path = \$5 OR p\.category_path LIKE \$6/);
  });

  test('with the union off, verticalSearch browse SQL is unchanged from the kill-switch form', async () => {
    process.env[UNION_FLAG] = 'off';
    const { sql } = await capture(BROWSE);
    expect(sql).toMatch(/AND \$2::text IS NOT NULL/);
    // Browse-with-prefix has never carried the text arms at all in this mode.
    expect(whereOf(sql)).not.toMatch(/LOWER\(COALESCE\(p\.title, ''\)\) LIKE \$2/);
  });
});

// ---------------------------------------------------------------------------
// The union's ingredient carve-out: restored at 1 token, dropped at 2+.
//
// `plainTokenWhere` needs 2+ significant tokens, so a BARE ingredient query collapses the union arm to
// title/brand alone — and bare ingredient queries are exactly what reaches here with verticalSearch on
// (`niacinamide` resolves beauty/skincare/treat/ AND sets it). The sibling citableSargableLane refuses
// the identical narrowing for this reason: bare "glycerin" measured 22/25 rows lost. recall_doc does not
// cover the gap — migration 058 projects external-seed text only.
//
// Both directions are driven. Restoring the arm unconditionally would put the 18.6s shape back; never
// restoring it loses the rows.
describe('canonicalCatalogSearch union ingredient carve-out', () => {
  const UNION_FLAG = 'CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION';
  // The carve-out only exists on the NARROW arm, which requires the coverage arm. With recall_doc off the
  // union keeps the complete-recall clause and verticalWhere is present anyway, for a different reason —
  // so without this the whole block would measure the plain clause and prove nothing.
  beforeEach(() => {
    process.env[UNION_FLAG] = 'on';
    process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH = 'enabled';
  });
  afterEach(() => {
    delete process.env[UNION_FLAG];
    delete process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH;
  });

  async function unionWhere(overrides) {
    const query = makeMockQuery([]);
    await fetchCanonicalChainRows({
      categoryPathPrefix: 'beauty/skincare/treat/',
      categoryMode: 'category_browse',
      tokenMatch: true,
      verticalSearch: true,
      sargableTextWhere: true,
      deps: { query },
      ...overrides,
    });
    const { sql, params } = query.calls[0];
    const start = sql.indexOf('WHERE (');
    return { where: sql.slice(start, sql.indexOf('\n        AND ', start)), sql, params };
  }

  test('a BARE ingredient query keeps the ingredient_ids arm — nothing else could recall it', async () => {
    const { where } = await unionWhere({ query: 'niacinamide' });
    expect(where).not.toMatch(/\) >= 2\)/);          // token arm genuinely absent (the precondition)
    expect(where).toMatch(/ingredient_ids/);          // so the carve-out must fire
    // The OTHER sku arm stays out: sku codes and variant labels are not ingredient names, so it is all
    // cost and none of the measured recall.
    expect(where).not.toMatch(/sw\.sku/);
  });

  test('a MULTI-token query drops it again — the fast path is the default', async () => {
    const { where } = await unionWhere({ query: 'salicylic acid toner' });
    expect(where).toMatch(/\) >= 2\)/);               // token arm present
    expect(where).not.toMatch(/ingredient_ids/);      // so the carve-out must NOT fire
    expect(where).not.toMatch(/OR EXISTS/);
  });

  test('without verticalSearch there is no arm to restore, at any token count', async () => {
    for (const query of ['niacinamide', 'salicylic acid toner']) {
      const { where } = await unionWhere({ query, verticalSearch: false });
      expect(where).not.toMatch(/OR EXISTS/);
      expect(where).not.toMatch(/ingredient_ids/);
    }
  });

  test('the carve-out is bind-integral (08P01), single- and multi-token', async () => {
    for (const query of ['niacinamide', 'salicylic acid toner']) {
      const { sql, params } = await unionWhere({ query, marketId: 'US', merchantId: 'merch_x' });
      const maxBind = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect({ query, maxBind }).toEqual({ query, maxBind: params.length });
    }
  });
});
