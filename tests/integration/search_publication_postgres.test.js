'use strict';

// Exercise the real drain and document builder against isolated temporary
// tables. The only HTTP implementation here is an in-memory index fixture.
const { Client } = require('pg');
const { main } = require('../../scripts/drain-commerce-index-search-index');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const settings = {
  COMMERCE_INDEX_SEARCH_PUBLICATION_APPLY: 'true',
  CATALOG_SERVING_INDEX_BASE_URL: 'https://index.invalid',
  CATALOG_SERVING_INDEX_NAME: 'catalog',
  CATALOG_SERVING_INDEX_API_KEY: 'fake-index-key',
  CATALOG_SERVING_INDEX_DRAIN_ONLY: '1',
  CATALOG_SERVING_INDEX_NO_DEFAULT_MARKET_ENABLED: 'true',
};
const saved = Object.fromEntries(Object.keys(settings).map(k => [k, process.env[k]]));

suite('search publication SQL, claim ownership and atomic acknowledgment', () => {
  let db;
  const run = (sql, args) => db.query(sql, args);
  beforeAll(async () => {
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('local tests only');
    Object.assign(process.env, settings);
    db = new Client({ connectionString: url });
    await db.connect();
    // Substitute only the schema of the backend-owned policy functions.
    // Their actual definitions are tested by the backend migration gates.
    // No persistent schema in the search path, even if fixture setup fails.
    await run(`SET search_path = pg_temp;
      CREATE TEMP TABLE policy_fixture (kind text);
      CREATE FUNCTION pg_temp.seller_exclusion_for_row(text,text,text,text) RETURNS bigint LANGUAGE sql
        AS 'SELECT 1::bigint FROM policy_fixture WHERE kind = ''row'' LIMIT 1';
      CREATE FUNCTION pg_temp.seller_exclusion_for_offer(text,jsonb,text,text,text) RETURNS bigint LANGUAGE sql
        AS 'SELECT 1::bigint FROM policy_fixture WHERE kind = ''offer'' LIMIT 1';
      CREATE FUNCTION pg_temp.seller_exclusion_for_product(text,text,text) RETURNS bigint LANGUAGE sql
        AS 'SELECT 1::bigint FROM policy_fixture WHERE kind = ''product'' LIMIT 1';
      CREATE TEMP TABLE commerce_index_publication_jobs (
        job_id text PRIMARY KEY, change_id text, merchant_id text, scope_json jsonb,
        target text DEFAULT 'search_index', status text DEFAULT 'pending', claimed_by varchar(128),
        claimed_at timestamptz, lease_until timestamptz, attempts integer DEFAULT 0, error_message text,
        published_at timestamptz, updated_at timestamptz DEFAULT now());
      CREATE TEMP TABLE commerce_index_field_changes (
        change_id text, source_id text, merchant_id text, entity_type text, entity_id text, field_path text,
        source_system text, review_required boolean);
      CREATE TEMP TABLE commerce_index_sources (
        source_id text, merchant_id text, provider text, integration_layer text, status text,
        capabilities_json jsonb, consent_ref text);
      CREATE TEMP TABLE catalog_products (
        product_key text PRIMARY KEY, merchant_id text, platform text, source_product_id text, title text,
        description text, brand text, product_type text, category text, canonical_url text, image_url text,
        product_payload jsonb, content_key text, pivota_signature_id text, source_domain text, excluded_by_admission_id bigint, updated_at timestamp, suppressed_at timestamptz);
      CREATE TEMP TABLE catalog_skus (sku_key text, merchant_id text, product_key text, suppressed_at timestamptz);
      CREATE TEMP TABLE catalog_offers (
        offer_id text, sku_key text, merchant_id text, product_key text, offer_mode text, availability text,
        inventory_quantity integer, currency text, list_price numeric, merchant_effective_price numeric,
        offer_payload jsonb, market text, suppressed_at timestamptz, source_domain text, excluded_by_admission_id bigint);
      CREATE TEMP TABLE pdp_identity_listing (
        source_listing_ref text, merchant_id text, product_id text, live_read_enabled boolean, review_required boolean,
        identity_status text, sellable_item_group_id text, product_line_id text, review_family_id text, variant_axes jsonb);
      CREATE TEMP TABLE catalog_row_trust (subject_type text, subject_key text, serving_decision text, source_listing_ref text);
      CREATE TEMP TABLE commerce_index_search_memberships (source_ref text PRIMARY KEY, document_id text, updated_at timestamptz);`);
  });

  beforeEach(async () => {
    await run(`TRUNCATE policy_fixture, commerce_index_publication_jobs, commerce_index_field_changes, commerce_index_sources,
      catalog_products, catalog_skus, catalog_offers, pdp_identity_listing, catalog_row_trust, commerce_index_search_memberships;
      INSERT INTO commerce_index_sources VALUES ('source','m','shopify','catalog','active','{"catalog_pull":true}','yes');
      INSERT INTO commerce_index_field_changes VALUES ('c','source','m','product','p','title','seller',false);
      INSERT INTO commerce_index_publication_jobs (job_id,change_id,merchant_id,scope_json)
        VALUES ('j','c','m','{"entity_type":"product","entity_id":"p","field_path":"title","source_system":"seller"}');
      INSERT INTO catalog_products (product_key, merchant_id, platform, source_product_id, title, product_payload)
        VALUES ('p','m','shopify','1','Travel mug','{"market":"US","price":1,"default_offer_id":"withdrawn"}');
      INSERT INTO catalog_skus VALUES ('sku','m','p',NULL);
      INSERT INTO catalog_offers VALUES
        ('o','sku','m','p','merchant_checkout','in_stock',2,'USD',14,12,'{"market":"US"}','US',NULL),
        ('withdrawn','sku','m','p','merchant_checkout','in_stock',5,'USD',1,1,'{"market":"US"}','US',now());
      INSERT INTO pdp_identity_listing VALUES ('m:1','m','1',true,false,'approved','new','line','family','{}');
      INSERT INTO catalog_row_trust VALUES ('product','p','public','m:1');
      INSERT INTO commerce_index_search_memberships VALUES ('m:1','sellable:old',now());`);
  });

  afterAll(async () => {
    if (db) await db.end();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  function fixture({ onRead, onBulk } = {}) {
    const writes = [];
    let borrowed = false;
    const post = jest.fn(async (path, body) => {
      expect(borrowed).toBe(false);
      if (path.includes('_mget')) {
        if (onRead) await onRead();
        return { status: 200, data: { docs: body.ids.map(_id => ({
          _id, _index: 'catalog', found: _id === 'sellable:old', _seq_no: 1, _primary_term: 1,
          _source: { doc_id: _id, source_refs: ['m:1'] },
        })) } };
      }
      const [op, doc] = body.trim().split('\n').map(line => JSON.parse(line));
      writes.push(doc);
      if (onBulk) await onBulk(writes.length);
      const action = Object.keys(op)[0];
      return { status: 200, data: { errors: false, items: [{ [action]: {
        _index: 'catalog', _id: doc.doc_id, status: action === 'create' ? 201 : 200,
        result: action === 'create' ? 'created' : 'updated', _seq_no: 2, _primary_term: 1,
        _shards: { successful: 1, failed: 0 },
      } }] } };
    });
    return { post, writes, start: () => main([], { acquire: async fn => {
      expect(borrowed).toBe(false);
      borrowed = true;
      try {
        return await fn({
          query: (sql, args) => run(sql.replaceAll('public.seller_exclusion_', 'pg_temp.seller_exclusion_'), args),
        });
      } finally {
        borrowed = false;
      }
    }, httpClient: { post } }) };
  }

  test.each([['product', 'p'], ['offer', 'o'], ['sku', 'sku']])('publishes the exact %s, then swaps membership', async (type, id) => {
    await run('UPDATE commerce_index_field_changes SET entity_type=$1, entity_id=$2', [type, id]);
    await run('UPDATE commerce_index_publication_jobs SET scope_json=scope_json || $1::jsonb',
      [JSON.stringify({ entity_type: type, entity_id: id })]);
    const stamp = await run("UPDATE catalog_products SET updated_at='2026-01-19 09:25:12.345' RETURNING updated_at");
    const { start, writes } = fixture();
    await expect(start()).resolves.toMatchObject({ claimed: 1, completed: 1, indexed: 1, stale_documents_retired: 1 });
    expect(writes[0]).toMatchObject({ doc_id: 'sellable:new', price_min: 12, publish_state: 'public' });
    expect(writes[0].updated_at).toBe(stamp.rows[0].updated_at.toISOString());
    expect(JSON.stringify(writes[0])).not.toContain('withdrawn');
    expect(writes[1]).toEqual({ doc_id: 'sellable:old', publish_state: 'retired', source_refs: [] });
    expect((await run('SELECT document_id FROM commerce_index_search_memberships')).rows).toEqual([{ document_id: 'sellable:new' }]);
    expect((await run('SELECT status, claimed_by FROM commerce_index_publication_jobs')).rows)
      .toEqual([{ status: 'completed', claimed_by: null }]);
  });

  test.each([
    "UPDATE commerce_index_sources SET consent_ref = NULL",
    "UPDATE commerce_index_search_memberships SET document_id='another:group'",
    "UPDATE commerce_index_search_memberships SET document_id='sellable: '",
    "UPDATE catalog_products SET product_key=' p'; UPDATE commerce_index_field_changes SET entity_id=' p'; UPDATE commerce_index_publication_jobs SET scope_json=scope_json || jsonb_build_object('entity_id',' p')",
    "UPDATE commerce_index_sources SET status = 'disabled'",
    "UPDATE commerce_index_sources SET capabilities_json = '{}'",
    "UPDATE commerce_index_sources SET provider = 'wrong'",
    "UPDATE commerce_index_field_changes SET review_required=true",
    "UPDATE catalog_products SET excluded_by_admission_id = 1",
    "UPDATE catalog_offers SET excluded_by_admission_id = 1",
    "INSERT INTO policy_fixture VALUES ('offer')",
    "INSERT INTO policy_fixture VALUES ('product')",
    "INSERT INTO policy_fixture VALUES ('row')",
    "UPDATE catalog_products SET suppressed_at = now()",
    "UPDATE catalog_offers SET suppressed_at = now()",
    "UPDATE catalog_skus SET suppressed_at = now()",
    "UPDATE catalog_row_trust SET serving_decision='blocked'",
    "UPDATE pdp_identity_listing SET live_read_enabled=false",
    "INSERT INTO commerce_index_search_memberships VALUES ('unknown:2','sellable:old',now())",
    "INSERT INTO commerce_index_publication_jobs (job_id,change_id,merchant_id,scope_json) SELECT 'foreign',change_id,'another',scope_json FROM commerce_index_publication_jobs",
  ])('an unsafe batch cannot acknowledge even a valid sibling (%s)', async mutation => {
    await run(mutation);
    const { start, post } = fixture();
    await expect(start()).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
    const jobs = await run('SELECT status, attempts FROM commerce_index_publication_jobs');
    expect(jobs.rows.every(j => j.status === 'pending' && j.attempts === 1)).toBe(true);
  });

  test('a poison job does not shrink subsequent fresh batches or acknowledge a missed listing', async () => {
    await run(`INSERT INTO commerce_index_publication_jobs
        (job_id,change_id,merchant_id,scope_json,attempts,updated_at)
      SELECT 'bad','unknown','m',scope_json,1,now()-interval '1 day'
      FROM commerce_index_publication_jobs`);
    const { start, post } = fixture();
    await expect(start()).rejects.toThrow(/unresolved/);
    expect(post).not.toHaveBeenCalled();
    await run(`INSERT INTO commerce_index_publication_jobs
        (job_id,change_id,merchant_id,scope_json,updated_at)
      SELECT 'second','c','m',scope_json,updated_at FROM commerce_index_publication_jobs WHERE job_id='j'`);
    await expect(start()).resolves.toMatchObject({ completed: 2 });
    expect((await run("SELECT job_id FROM commerce_index_publication_jobs WHERE status='pending'")).rows)
      .toEqual([{ job_id: 'bad' }]);
  });

  test('an incomplete preflight release rolls back all selected jobs', async () => {
    await run(`INSERT INTO commerce_index_publication_jobs (job_id,change_id,merchant_id,scope_json)
      SELECT 'second',change_id,merchant_id,scope_json FROM commerce_index_publication_jobs;
      UPDATE commerce_index_sources SET consent_ref=NULL;
      CREATE FUNCTION pg_temp.skip_release() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.job_id='second' AND NEW.status='pending' THEN RETURN NULL; END IF; RETURN NEW; END;
      $$;
      CREATE TRIGGER preflight_guard BEFORE UPDATE ON commerce_index_publication_jobs
        FOR EACH ROW EXECUTE FUNCTION pg_temp.skip_release()`);
    try {
      const { start, post } = fixture();
      await expect(start()).rejects.toThrow(/incomplete preflight release/);
      expect(post).not.toHaveBeenCalled();
      expect((await run("SELECT * FROM commerce_index_publication_jobs WHERE status='processing'")).rowCount).toBe(2);
    } finally {
      await run('DROP TRIGGER preflight_guard ON commerce_index_publication_jobs; DROP FUNCTION pg_temp.skip_release()');
    }
  });

  test('a lost lease rolls back membership and leaves a durable barrier for reconciliation', async () => {
    const { start, writes } = fixture({
      onBulk: async n => {
        if (n === 2) await run("UPDATE commerce_index_publication_jobs SET lease_until=clock_timestamp() - interval '1 second'");
      },
    });
    await expect(start()).rejects.toThrow(/expired claim/);
    expect(writes).toHaveLength(2);
    expect((await run('SELECT document_id FROM commerce_index_search_memberships')).rows).toEqual([{ document_id: 'sellable:old' }]);
    // The external lease change commits independently during HTTP.
    await expect(start()).rejects.toThrow(/requires reconciliation/);
    expect(writes).toHaveLength(2);
  });

  test('a price change during multi-get aborts before dispatch and permits a fresh claim', async () => {
    const { start, writes } = fixture({
      onRead: () => run("UPDATE catalog_offers SET merchant_effective_price=11 WHERE offer_id='o'"),
    });
    await expect(start()).rejects.toThrow(/snapshot changed/);
    expect(writes).toHaveLength(0);
    expect((await run('SELECT status FROM commerce_index_publication_jobs')).rows).toEqual([{ status: 'pending' }]);
    const retry = fixture();
    await expect(retry.start()).resolves.toMatchObject({ completed: 1 });
    expect(retry.writes[0].price_min).toBe(11);
  });

  test.each([
    [1, "UPDATE commerce_index_sources SET consent_ref=NULL"],
    [1, "UPDATE commerce_index_sources SET consent_ref='other'"],
    [1, "UPDATE commerce_index_publication_jobs SET change_id='another'"],
    [1, "UPDATE commerce_index_search_memberships SET document_id='sellable:another'"],
    [2, "UPDATE catalog_offers SET merchant_effective_price=11 WHERE offer_id='o'"],
    [2, "INSERT INTO policy_fixture VALUES ('row')"],
    [2, "UPDATE commerce_index_publication_jobs SET scope_json='{}'"],
    [2, "UPDATE commerce_index_sources SET source_id='replacement'; UPDATE commerce_index_field_changes SET source_id='replacement'"],
  ])('a change during bulk %d leaves the active barrier intact (%s)', async (phase, mutation) => {
    const { start, writes } = fixture({ onBulk: n => n === phase && run(mutation) });
    await expect(start()).rejects.toThrow();
    expect(writes).toHaveLength(phase);
    const jobs = await run('SELECT status,error_message FROM commerce_index_publication_jobs');
    expect(jobs.rows).toEqual([{ status: 'processing', error_message: 'search_publication_unconfirmed' }]);
    expect((await run("SELECT * FROM commerce_index_search_memberships WHERE document_id='sellable:new'")).rowCount).toBe(0);
    await expect(start()).resolves.toMatchObject({ busy: true });
    expect(writes).toHaveLength(phase);
  });

  test('a concurrent drain cannot even claim while an existing acquisition holds the lock', async () => {
    const other = new Client({ connectionString: url });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query("SELECT pg_advisory_xact_lock(hashtextextended('pivota:catalog-search-drain', 0))");
      const { start, post } = fixture();
      await expect(start()).resolves.toMatchObject({ busy: true, claimed: 0 });
      expect(post).not.toHaveBeenCalled();
    } finally {
      await other.query('ROLLBACK');
      await other.end();
    }
  });
});
