const { Client } = require('pg');

// FIX_PLAN D-06, second delta review P2-N1: search drops a legacy `<slug>:<hex>` row only when no lane can open
// it, and the lane that opens it is the gated seed read (legacySeedIdServability.LEGACY_SEED_DETAIL_MATCH_CLAUSE).
// So the two statements must agree, on the REAL database:
//   - every id the drop keeps is one the detail read serves, for at least one buyer market;
//   - every id the detail read refuses for every market (quarantined, attached, seed_data-only, seed-id-only,
//     inactive, currency-less, or no seed at all) is dropped.
// Both statements run as the gateway runs them: the drop through confirmNoOpenableLegacySeeds, the detail through
// server.js fetchExternalSeedProductDetailFromDb with the route's gate. All hosts and names are placeholders.
const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

const MARKETS = ['US', 'GB', 'JP', 'FR', 'AU', 'SE', 'KR', 'HK', 'SG', 'CA'];

// id -> [why, expected to open for some market]
const CASES = {
  'shop-a:00000000000000a1': ['USD seed', true],
  'shop-s:00000000000000a2': ['SGD seed filed under US', true],
  'shop-j:00000000000000a3': ['JPY seed', true],
  'shop-q:00000000000000a4': ['quarantined source domain (other case)', false],
  'shop-t:00000000000000a5': ['attached to a catalog product', false],
  'shop-r:00000000000000a6': ['only in seed_data.product_id of another seed', false],
  'shop-e:00000000000000a7': ['only in seed_data.external_product_id of another seed', false],
  'shop-p:00000000000000a8': ['only in the snapshot product_id of another seed', false],
  'shop-i:00000000000000a9': ['inactive', false],
  'shop-b:00000000000000aa': ['blank currency', false],
  'shop-m:00000000000000ab': ['column and page read disagree', false],
  'shop-x:00000000000000ac': ['a currency no market is served in', false],
  'shop-z:00000000000000ad': ['no seed at all', false],
  'shop-v:00000000000000ae': ['quarantine revoked', true],
  'shop-w:00000000000000af': ['one inactive and one active row', true],
  'shop-y:00000000000000b0': ["only as another seed's own id", false],
};

// id -> the catalog product's id the row is served under instead of being dropped; null: nothing opens it; false: its own id does.
const ATTACHED = {
  'shop-c:00000000000000c1': ['a live catalog product', 'sig_live'],
  'shop-c:00000000000000c2': ['a page nobody has judged yet', null],
  'shop-c:00000000000000c3': ['a suppressed catalog product', null],
  'shop-c:00000000000000c4': ['a page known to fail', null],
  'shop-c:00000000000000c5': ['a catalog product without a page id', null],
  'shop-c:00000000000000c6': ['two seeds that name different products', null],
  'shop-c:00000000000000c7': ['two seeds that name the same product', 'sig_live'],
  'shop-q:00000000000000c8': ['a quarantined source domain', null],
  'shop-c:00000000000000c9': ['a currency no market is served in', null],
  'shop-c:00000000000000ca': ['an inactive seed', null],
  'shop-c:00000000000000cb': ['a product key the catalog does not hold', null],
  'shop-c:00000000000000cc': ['a second seed with this id that opens by itself', false],
  'ext_attached': ['an id of another form, attached', 'sig_live'],
  'ext_alone': ['an id of another form, not attached', false],
};

suite('the legacy seed drop and the gated detail read agree on PostgreSQL', () => {
  let db;
  let schema;
  let app;
  let servability;
  const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;

  beforeAll(async () => {
    db = new Client({ connectionString: url });
    await db.connect();
    schema = `legacy_seed_gate_${process.pid}_${Date.now()}`;
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET search_path TO ${schema}`);
    await db.query(`
      CREATE TABLE external_product_seeds (
        id text PRIMARY KEY, external_product_id text, destination_url text, canonical_url text, domain text,
        title text, image_url text, price_amount numeric, price_currency text, availability text,
        attached_product_key text, seed_data jsonb, updated_at timestamptz, created_at timestamptz,
        status text, market text);
      CREATE TABLE catalog_source_quarantine (
        quarantine_id text, match_type text, match_value text, state text, expires_at timestamptz);
      CREATE TABLE catalog_products (product_key text PRIMARY KEY, pivota_signature_id text, suppressed_at timestamptz, pdp_will_render boolean);
      INSERT INTO catalog_products VALUES ('pk_live', 'sig_live', NULL, TRUE), ('pk_unknown', 'sig_unknown', NULL, NULL),
        ('pk_suppressed', 'sig_suppressed', now(), TRUE), ('pk_no_page', 'sig_no_page', NULL, FALSE), ('pk_no_id', NULL, NULL, TRUE),
        ('pk_other', 'sig_other', NULL, TRUE);
    `);
    await db.query(`INSERT INTO catalog_source_quarantine VALUES
      ('q1', 'domain', 'Shop-Q.example', 'active', NULL),
      ('q2', 'domain', 'shop-v.example', 'revoked', NULL)`);
    const seed = (id, ext, domain, cur, over = {}) => [
      id, ext, `https://${domain}/products/item`, null, domain, `Placeholder ${id}`, null, 20, cur, 'in_stock',
      over.attached || null, JSON.stringify(over.seedData || { title: `Placeholder ${id}` }), over.status || 'active',
    ];
    const rows = [
      seed('s1', 'shop-a:00000000000000a1', 'shop-a.example', 'USD'),
      seed('s2', 'shop-s:00000000000000a2', 'shop-s.example', 'SGD', { seedData: { title: 'S', snapshot: { price_currency: 'SGD' } } }),
      seed('s3', 'shop-j:00000000000000a3', 'shop-j.example', 'JPY'),
      seed('s4', 'shop-q:00000000000000a4', 'shop-q.example', 'USD'),
      seed('s5', 'shop-t:00000000000000a5', 'shop-t.example', 'USD', { attached: 'pk_attached_1' }),
      seed('s6', 'ext_rekeyed_placeholder_6', 'shop-r.example', 'USD', { seedData: { product_id: 'shop-r:00000000000000a6' } }),
      seed('s7', 'ext_rekeyed_placeholder_7', 'shop-e.example', 'USD', { seedData: { external_product_id: 'shop-e:00000000000000a7' } }),
      seed('s8', 'ext_rekeyed_placeholder_8', 'shop-p.example', 'USD', { seedData: { snapshot: { product_id: 'shop-p:00000000000000a8' } } }),
      seed('s9', 'shop-i:00000000000000a9', 'shop-i.example', 'USD', { status: 'inactive' }),
      seed('s10', 'shop-b:00000000000000aa', 'shop-b.example', null),
      seed('s11', 'shop-m:00000000000000ab', 'shop-m.example', 'USD', { seedData: { snapshot: { price_currency: 'GBP' } } }),
      seed('s12', 'shop-x:00000000000000ac', 'shop-x.example', 'MYR'),
      seed('s14', 'shop-v:00000000000000ae', 'shop-v.example', 'USD'),
      seed('s15', 'shop-w:00000000000000af', 'shop-w.example', 'USD', { status: 'inactive' }),
      seed('s16', 'shop-w:00000000000000af', 'shop-w.example', 'USD'),
      // a seed whose own id is a legacy-shaped string: the seed-id branch of the old, wider match
      seed('shop-y:00000000000000b0', 'ext_rekeyed_placeholder_17', 'shop-y.example', 'USD'),
      ...[['c1', 'pk_live'], ['c2', 'pk_unknown'], ['c3', 'pk_suppressed'], ['c4', 'pk_no_page'], ['c5', 'pk_no_id'], ['c6', 'pk_live'], ['c6', 'pk_other'],
        ['c7', 'pk_live'], ['c7', 'pk_live'], ['cb', 'pk_gone'], ['cc', 'pk_live'], ['cc', null]].map(([n, attached], i) => seed(`c${i}`, `shop-c:00000000000000${n}`, 'shop-c.example', 'USD', { attached })),
      seed('c30', 'ext_attached', 'shop-c.example', 'USD', { attached: 'pk_live' }), seed('c31', 'ext_alone', 'shop-c.example', 'USD'),
      seed('c20', 'shop-q:00000000000000c8', 'shop-q.example', 'USD', { attached: 'pk_live' }),
      seed('c21', 'shop-c:00000000000000c9', 'shop-c.example', 'MYR', { attached: 'pk_live' }),
      seed('c22', 'shop-c:00000000000000ca', 'shop-c.example', 'USD', { attached: 'pk_live', status: 'inactive' }),
    ];
    for (const r of rows) {
      await db.query(
        `INSERT INTO external_product_seeds (id, external_product_id, destination_url, canonical_url, domain, title,
           image_url, price_amount, price_currency, availability, attached_product_key, seed_data, status,
           updated_at, created_at, market)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13, now(), now(), 'US')`,
        r,
      );
    }

    const parsed = new URL(url);
    parsed.searchParams.set('options', `-c search_path=${schema}`);
    process.env.DATABASE_URL = parsed.toString();
    jest.resetModules();
    app = require('../../src/server');
    servability = require('../../src/services/legacySeedIdServability');
  });

  afterAll(async () => {
    try {
      await require('../../src/db').closePool();
    } catch (_) {
      // the pool may never have opened
    }
    if (db) {
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await db.end();
    }
    if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
  });

  it('an attached seed is served under its catalog product, and only when that page is live', async () => {
    const ids = Object.keys(ATTACHED);
    const answers = await servability.confirmNoOpenableLegacySeeds(ids, { queryFn: (sql, params) => db.query(sql, params) });
    expect(ids.map((id) => [ATTACHED[id][0], answers.get(id)])).toEqual(ids.map((id) => [ATTACHED[id][0], ATTACHED[id][1] ?? true]));
  });

  it('every id the drop keeps opens for some market, and every id that opens for none is dropped', async () => {
    const ids = Object.keys(CASES);
    const dead = await servability.confirmNoOpenableLegacySeeds(ids, {
      queryFn: (sql, params) => db.query(sql, params),
    });
    const fetchDetail = app._debug.fetchExternalSeedProductDetailFromDb;
    const report = [];
    for (const id of ids) {
      const servedIn = [];
      for (const market of MARKETS) {
        const gate = servability.legacySeedDetailGate(market);
        const detail = await fetchDetail({ productId: id, legacySeedGate: gate });
        if (detail && detail.product && servability.isLegacySeedDetailServable(detail.product, gate)) servedIn.push(market);
      }
      report.push({ id, why: CASES[id][0], dropped: dead.get(id), servedIn });
    }
    for (const r of report) {
      expect({ id: r.id, why: r.why, dropped: r.dropped }).toEqual({ id: r.id, why: r.why, dropped: r.servedIn.length === 0 });
      expect({ id: r.id, why: r.why, opens: r.servedIn.length > 0 }).toEqual({ id: r.id, why: r.why, opens: CASES[r.id][1] });
    }
    expect(report.find((r) => r.id === 'shop-s:00000000000000a2').servedIn).toEqual(['SG']);
    expect(report.find((r) => r.id === 'shop-a:00000000000000a1').servedIn).toEqual(['US']);
  });

  it('the old, wider match would have kept the rows the route refuses (what P2-N1 fixed)', async () => {
    const { __internal } = require('../../src/services/signatureSeedNotActive');
    const wider = [];
    for (const id of ['shop-q:00000000000000a4', 'shop-t:00000000000000a5', 'shop-r:00000000000000a6', 'shop-y:00000000000000b0']) {
      const res = await db.query(__internal.ACTIVE_SEED_MATCH_SQL, [id]);
      if (__internal.ACTIVE_SEED_MATCH_BRANCHES.some(([name]) => res.rows[0][name] === true)) wider.push(id);
    }
    expect(wider).toHaveLength(4);
  });
});
