'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const lastPaidPrice = require('../src/services/lastPaidPrice');

const ROOT = path.resolve(__dirname, '..');
const NOW_MS = Date.parse('2026-12-28T02:00:00.000Z');
const ENV_ON = { LAST_PAID_PRICE_ENABLED: 'on' };

function makeOutcome({
  purchase_id = 'ap_paid_1',
  outcome = 'completed',
  skip_reason = null,
  store_host = 'glowshop.example',
  shop_domain = 'glowshop.myshopify.com',
  product_path = 'vitamin-c-serum',
  variant_id = '44001122',
  market_country = 'US',
  currency = 'USD',
  unit_minor = 3450,
  paid_total_minor = 2900, // lower personal discounted total — must NEVER be used!
  ended_at = new Date(NOW_MS - 5 * 86400 * 1000).toISOString(),
} = {}) {
  return {
    purchase_id,
    outcome,
    skip_reason,
    store_host,
    shop_domain,
    product_path,
    variant_id,
    item_ref: lastPaidPrice.computeItemRef(store_host, product_path, variant_id),
    market_country,
    currency,
    unit_minor,
    paid_total_minor,
    ended_at,
  };
}

function makeUnpricedSingleRow(overrides = {}) {
  return {
    product_id: 'prod_vitc',
    title: 'Vitamin C Serum',
    brand: 'GlowShop',
    destination_url: 'https://www.glowshop.example/products/vitamin-c-serum?pvt_click_id=clk_1',
    commerce_verification: {
      required: true,
      status: 'live_quote_required',
      reasons: ['stale_snapshot'],
      price_trusted: false,
      availability_trusted: false,
    },
    variants: [{ variant_id: '44001122', title: '30 ml' }],
    ...overrides,
  };
}

test('switch off or already-priced page makes zero DB calls and returns exact body reference', async () => {
  let queries = 0;
  const body = { market: 'US', products: [makeUnpricedSingleRow()] };

  const offOut = await lastPaidPrice.attachLastPaidPricesToSearchBody(body, {
    env: {},
    now: () => NOW_MS,
    queryFn: async () => {
      queries += 1;
      return { rows: [makeOutcome()] };
    },
  });
  assert.equal(offOut, body);
  assert.equal(queries, 0);

  const pricedBody = {
    market: 'US',
    products: [makeUnpricedSingleRow({ price: 36, currency: 'USD' })],
  };
  const pricedOut = await lastPaidPrice.attachLastPaidPricesToSearchBody(pricedBody, {
    env: ENV_ON,
    now: () => NOW_MS,
    queryFn: async () => {
      queries += 1;
      return { rows: [makeOutcome()] };
    },
  });
  assert.equal(pricedOut, pricedBody);
  assert.equal(queries, 0);
});

test('single-option unpriced row attaches pre-discount unit_minor as last_known_price (never price, day only, one query per page)', async () => {
  let queries = 0;
  const rowA = makeUnpricedSingleRow();
  const rowB = makeUnpricedSingleRow({
    product_id: 'prod_cleanser',
    destination_url: 'https://glowshop.example/products/gentle-cleanser',
    variants: [{ variant_id: '55009988', title: '150 ml' }],
  });
  const body = { market: 'US', products: [rowA, rowB] };

  const out = await lastPaidPrice.attachLastPaidPricesToSearchBody(body, {
    env: ENV_ON,
    now: () => NOW_MS,
    queryFn: async (sql, params) => {
      queries += 1;
      assert.match(sql, /FROM public\.agenpaz_order_outcomes/);
      assert.equal(params[0], 'US');
      assert.equal(params[1], 'USD');
      assert.equal(params[3].length, 2);
      return {
        rows: [
          makeOutcome({ unit_minor: 3450, paid_total_minor: 2500, ended_at: '2026-12-23T19:45:12.000Z' }),
        ],
      };
    },
  });

  assert.equal(queries, 1, 'must execute exactly one DB query for the entire page');
  assert.equal(out.products[0].price, undefined, 'must NEVER set price');
  assert.deepEqual(out.products[0].last_known_price, {
    amount: 34.5,
    currency: 'USD',
    day: '2026-12-23',
    note: 'last known price; check the price at the store',
  });
  assert.equal(JSON.stringify(out.products[0].last_known_price).includes('bought'), false);
  assert.deepEqual(out.products[0].variants[0].last_known_price, out.products[0].last_known_price);
  assert.equal(out.products[1].last_known_price, undefined);
});

test('multi-option product attaches last_known_price ONLY on the option that was bought, never on parent row or sibling options', async () => {
  const multiRow = makeUnpricedSingleRow({
    variants: [
      { variant_id: '44001121', title: '15 ml' },
      { variant_id: '44001122', title: '30 ml' },
      { variant_id: '44001123', title: '50 ml' },
    ],
  });
  const body = { market: 'US', products: [multiRow] };

  const out = await lastPaidPrice.attachLastPaidPricesToSearchBody(body, {
    env: ENV_ON,
    now: () => NOW_MS,
    queryFn: async () => ({ rows: [makeOutcome({ variant_id: '44001122', unit_minor: 4200 })] }),
  });

  assert.equal(out.products[0].last_known_price, undefined, 'parent card must not carry one option price');
  assert.equal(out.products[0].variants[0].last_known_price, undefined);
  assert.equal(out.products[0].variants[1].last_known_price.amount, 42);
  assert.equal(out.products[0].variants[2].last_known_price, undefined);
});

test('each matching rule broken once on purpose is rejected; two paid orders pick the newer ended_at', async () => {
  const body = { market: 'US', products: [makeUnpricedSingleRow()] };

  const brokenCases = [
    ['wrong option', makeOutcome({ variant_id: '99999999' })],
    ['wrong market', makeOutcome({ market_country: 'SG' })],
    ['wrong currency', makeOutcome({ currency: 'SGD' })],
    ['wrong page', makeOutcome({ product_path: 'retinol-cream' })],
    ['wrong store', makeOutcome({ store_host: 'otherstore.example', shop_domain: 'other.myshopify.com' })],
    ['failed purchase', makeOutcome({ outcome: 'failed' })],
    ['refused purchase', makeOutcome({ outcome: 'refused' })],
    ['expired purchase', makeOutcome({ outcome: 'expired' })],
    ['skipped row', makeOutcome({ skip_reason: 'no_pointer' })],
    ['31 days old', makeOutcome({ ended_at: new Date(NOW_MS - 31 * 86400 * 1000).toISOString() })],
  ];

  for (const [label, row] of brokenCases) {
    const out = await lastPaidPrice.attachLastPaidPricesToSearchBody(body, {
      env: ENV_ON,
      now: () => NOW_MS,
      queryFn: async () => ({ rows: [row] }),
    });
    assert.equal(out, body, `expected ${label} to be rejected`);
  }

  // Two paid orders for the same option -> newer ended_at wins regardless of row arrival order
  const older = makeOutcome({
    purchase_id: 'ap_paid_old',
    unit_minor: 3000,
    ended_at: '2026-12-10T10:00:00.000Z',
  });
  const newer = makeOutcome({
    purchase_id: 'ap_paid_new',
    unit_minor: 3800,
    ended_at: '2026-12-25T08:00:00.000Z',
  });
  const twoOrdersOut = await lastPaidPrice.attachLastPaidPricesToSearchBody(body, {
    env: ENV_ON,
    now: () => NOW_MS,
    queryFn: async () => ({ rows: [older, newer] }),
  });
  assert.equal(twoOrdersOut.products[0].last_known_price.amount, 38);
  assert.equal(twoOrdersOut.products[0].last_known_price.day, '2026-12-25');
});

test('missing table, DB exception, or >100ms slow query fails open and serves page unchanged', async () => {
  const body = { market: 'US', products: [makeUnpricedSingleRow()] };

  const missingTable = await lastPaidPrice.attachLastPaidPricesToSearchBody(body, {
    env: ENV_ON,
    now: () => NOW_MS,
    queryFn: async () => {
      const err = new Error('relation "public.agenpaz_order_outcomes" does not exist');
      err.code = '42P01';
      throw err;
    },
  });
  assert.equal(missingTable, body);

  const slowQuery = await lastPaidPrice.attachLastPaidPricesToSearchBody(body, {
    env: ENV_ON,
    now: () => NOW_MS,
    budgetMs: 25,
    queryFn: () =>
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ rows: [makeOutcome()] }), 200);
        t.unref();
      }),
  });
  assert.equal(slowQuery, body);
});

test('/ucp/mcp shaper keeps unpriced rows omitted even when last_known_price is attached', async () => {
  const { shapeUcpProduct } = await import('../mcp-server/src/ucpResponseShaper.js');
  const body = { market: 'US', products: [makeUnpricedSingleRow()] };
  const withHint = await lastPaidPrice.attachLastPaidPricesToSearchBody(body, {
    env: ENV_ON,
    now: () => NOW_MS,
    queryFn: async () => ({ rows: [makeOutcome()] }),
  });
  assert.ok(withHint.products[0].last_known_price);
  const ucpShaped = shapeUcpProduct(withHint.products[0]);
  assert.equal(ucpShaped.product, undefined);
  assert.equal(ucpShaped.dropped, 'live_quote_required');
});

test('boundary invariant: only src/services/lastPaidPrice.js names agenpaz_order_outcomes, and no purchase module loads lastPaidPrice', () => {
  const roots = ['src', 'mcp-server', 'safety-kernel'];
  const skipDirs = new Set(['node_modules', '.git', 'coverage', 'test', 'tests']);
  const tableMentions = [];
  const purchaseImports = [];

  const isPurchaseFile = (relPath) =>
    /purchase|checkout|storefrontRead|agenpas|safety-kernel/i.test(relPath);

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.(?:[cm]?js|ts)$/.test(entry.name)) {
        const rel = path.relative(ROOT, full).replace(/\\/g, '/');
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes('agenpaz_order_outcomes')) {
          tableMentions.push(rel);
        }
        if (isPurchaseFile(rel) && /lastPaidPrice/.test(text)) {
          purchaseImports.push(rel);
        }
      }
    }
  }

  for (const r of roots) walk(path.join(ROOT, r));

  assert.deepEqual(tableMentions, ['src/services/lastPaidPrice.js']);
  assert.deepEqual(purchaseImports, []);
});

test('withholds historical price on conflicting URL selector, merchant origin/port, ID fields, or truncated multi-option lists', async () => {
  const base = {
    product_id: 'item',
    title: 'Bottle',
    destination_url: 'https://shop.example/products/bottle',
    variant_id: '7111',
  };
  const paid = {
    outcome: 'completed',
    skip_reason: null,
    purchase_id: 'p1',
    ended_at: new Date(NOW_MS - 86_400_000),
    store_host: 'shop.example',
    product_path: 'bottle',
    variant_id: '7111',
    market_country: 'US',
    currency: 'USD',
    unit_minor: 550,
    item_ref: lastPaidPrice.computeItemRef('shop.example', 'bottle', '7111'),
  };
  const get = async (row) => {
    const res = await lastPaidPrice.attachLastPaidPricesToSearchBody(
      { market: 'US', products: [row] },
      {
        env: ENV_ON,
        now: () => NOW_MS,
        queryFn: async (_sql, params) => ({ rows: params[3].includes(paid.item_ref) ? [paid] : [] }),
      },
    );
    return res.products[0];
  };

  assert.equal((await get(base)).last_known_price.amount, 5.5);
  for (const patch of [
    { destination_url: `${base.destination_url}?variant=7222` },
    { merchant_canonical_url: base.destination_url, destination_url: 'https://another.example/products/wipes' },
    { shopify_variant_id: '7111', variant_id: '7222' },
    { variants_count: 3, variants: [{ variant_id: '7111' }] },
    { more_options: true, variants: [{ variant_id: '7111' }, { variant_id: '7222' }] },
    { destination_url: 'https://shop.example:8443/products/bottle' },
  ]) {
    const row = await get({ ...base, ...patch });
    assert.equal(row.last_known_price, undefined);
  }
});
