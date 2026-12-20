'use strict';

// PostgreSQL semantics matter here. A null brand cannot prove that a
// brand-scoped exclusion is irrelevant. Never write the real policy tables.
const { Client } = require('pg');
const { admittedCandidates } = require('../../src/services/federatedCatalogPolicy');
const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('request-time catalog exclusions', () => {
  let db;
  const domains = ['shop.example', 'tenant.myshopify.com'];
  const entry = { item: { source: 'shopify_global_catalog' }, domains, brands: ['Shop', null] };
  async function gate(row = entry, market = 'US') {
    return admittedCandidates([row], { market, signal: new AbortController().signal,
      queryWithBudget(sql, params, { timeoutMs }) {
        expect(timeoutMs).toBeLessThanOrEqual(200);
        return db.query(sql.replaceAll('public.seller_', 'pg_temp.seller_'), params);
      } });
  }
  beforeAll(async () => {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('local only');
    db = new Client({ connectionString: url });
    await db.connect();
    await db.query(`SET search_path=pg_temp;
      CREATE TEMP TABLE seller_admissions (selling_domain text, brand_key text, market text,
        tier text DEFAULT 'excluded', withdrawn_at timestamptz);
      CREATE FUNCTION pg_temp.seller_brand_key(text) RETURNS text LANGUAGE sql AS 'SELECT lower($1)';
      CREATE FUNCTION pg_temp.seller_registrable_domain(text) RETURNS text LANGUAGE sql AS 'SELECT lower($1)';
      CREATE FUNCTION pg_temp.seller_exclusion_for_row(text,text,text,text)
      RETURNS bigint LANGUAGE sql AS $$
        SELECT 1::bigint FROM seller_admissions WHERE selling_domain=$1 AND tier='excluded'
          AND withdrawn_at IS NULL AND market IN ($3,'*') AND brand_key IN (lower($2),'*') LIMIT 1
      $$;`);
  });
  afterAll(async () => { if (db) await db.end(); });
  beforeEach(() => db.query('TRUNCATE seller_admissions'));
  test.each(domains)('any exclusion at %s with unknown brand withholds every linked alias', async host => {
    expect(await gate()).toEqual([entry]);
    await db.query("INSERT INTO seller_admissions VALUES ($1,'other','US')", [host]);
    expect(await gate()).toEqual([]);
    expect(await gate({ ...entry, brands: ['Another'] })).toHaveLength(1);
    expect(await gate({ ...entry, brands: ['Other'] })).toEqual([]);
    expect(await gate(entry, 'CA')).toHaveLength(1);
    await db.query("UPDATE seller_admissions SET market='*',brand_key='*'");
    expect(await gate({ ...entry, brands: ['Another'] }, 'CA')).toEqual([]);
    await db.query('UPDATE seller_admissions SET withdrawn_at=now()');
    expect(await gate()).toEqual([entry]);
  });
  test('a failed statement never authorizes a visible page', async () => {
    await db.query('DROP FUNCTION pg_temp.seller_exclusion_for_row(text,text,text,text)');
    await expect(gate()).rejects.toThrow();
  });
});
