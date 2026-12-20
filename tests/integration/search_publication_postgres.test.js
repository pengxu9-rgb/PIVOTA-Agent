'use strict';

// Exercise the real drain and document builder against isolated temporary
// tables. The only HTTP implementation here is an in-memory index fixture.
const { Client } = require('pg');
const { main, reportFailure } = require('../../scripts/drain-commerce-index-search-index');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const settings = {
  COMMERCE_INDEX_SEARCH_PUBLICATION_APPLY: 'true',
  CATALOG_SERVING_INDEX_WRITER_BASE_URL: 'https://index.invalid',
  CATALOG_SERVING_INDEX_NAME: 'catalog',
  CATALOG_SERVING_INDEX_WRITER_API_KEY: 'fake-index-key',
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
        capabilities_json jsonb, consent_ref text, source_kind text DEFAULT 'storefront');
      CREATE TEMP TABLE catalog_products (
        product_key text PRIMARY KEY, merchant_id text, platform text, source_product_id text, title text,
        description text, brand text, product_type text, category text, canonical_url text, image_url text,
        product_payload jsonb, content_key text, pivota_signature_id text, source_domain text, excluded_by_admission_id bigint, updated_at timestamp, suppressed_at timestamptz);
      CREATE TEMP TABLE catalog_skus (sku_key text, merchant_id text, product_key text, suppressed_at timestamptz,
        platform text DEFAULT 'shopify', source_product_id text DEFAULT '1');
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
          _source: { doc_id: _id, publish_state: 'public', source_refs: ['m:1'] },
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
    return { post, writes, start: (args = []) => main(args, { acquire: async fn => {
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
    "UPDATE commerce_index_sources SET capabilities_json = '{}'",
    "UPDATE commerce_index_sources SET provider = 'wrong'",
    "UPDATE commerce_index_field_changes SET review_required=true",
    "UPDATE catalog_products SET excluded_by_admission_id = 1",
    "UPDATE catalog_offers SET excluded_by_admission_id = 1",
    "INSERT INTO policy_fixture VALUES ('offer')",
    "INSERT INTO policy_fixture VALUES ('row')",
    "DELETE FROM catalog_offers",
    "DELETE FROM catalog_skus",
    "UPDATE catalog_offers SET suppressed_at = now() + interval '1 day'",
    "UPDATE catalog_skus SET suppressed_at = 'infinity'",
    "UPDATE catalog_skus SET suppressed_at = now(), source_product_id = 'different'",
    "UPDATE catalog_skus SET suppressed_at = now(), platform = NULL",
    "UPDATE catalog_skus SET suppressed_at = now(), merchant_id = 'foreign'",
    "UPDATE catalog_offers SET suppressed_at = now(), merchant_id = 'foreign'",
    "UPDATE catalog_offers SET suppressed_at = now(), offer_mode = 'unknown'",
    "UPDATE catalog_offers SET suppressed_at = now(), sku_key = 'missing'",
    "UPDATE catalog_offers SET suppressed_at = now(); UPDATE pdp_identity_listing SET review_required=true",
    "UPDATE catalog_skus SET suppressed_at = now(); INSERT INTO catalog_skus VALUES ('unresolved','m','p',NULL)",
    "UPDATE catalog_skus SET suppressed_at = now(); UPDATE catalog_offers SET product_key='other' WHERE offer_id='o'",
    "UPDATE catalog_offers SET merchant_effective_price=0 WHERE offer_id='o'",
    "UPDATE catalog_skus SET suppressed_at=now(); INSERT INTO catalog_offers SELECT 'extra'||n,'sku','m','p','merchant_checkout' FROM generate_series(1,15) n",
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
      const error = await start().catch(e => e);
      expect(error.cause.message).toContain('unresolved or unauthorized job');
      expect(error.releaseError.message).toContain('incomplete preflight release');
      expect(reportFailure(error)).toMatch(/unresolved_job, release failure/);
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
    [2, "UPDATE catalog_products SET source_product_id='different'"],
    [2, "INSERT INTO policy_fixture VALUES ('row')"],
    [2, "UPDATE commerce_index_publication_jobs SET scope_json='{}'"],
    [2, "UPDATE commerce_index_sources SET source_id='replacement'; UPDATE commerce_index_field_changes SET source_id='replacement'"],
  ])('a change during bulk %d leaves the active barrier intact (%s)', async (phase, mutation) => {
    const { start, writes } = fixture({ onBulk: n => n === phase && run(mutation) });
    await expect(start()).rejects.toThrow();
    expect(writes).toHaveLength(phase);
    const jobs = await run('SELECT status,error_message FROM commerce_index_publication_jobs');
    expect(jobs.rows).toEqual([{ status: 'processing', error_message: expect.stringMatching(/^search_dispatched_v2:[a-f0-9]{64}$/) }]);
    expect((await run("SELECT * FROM commerce_index_search_memberships WHERE document_id='sellable:new'")).rowCount).toBe(0);
    await expect(start()).resolves.toMatchObject({ busy: true });
    expect(writes).toHaveLength(phase);
  });

  // Wire-level create/CAS fixture. Persist versions between independent
  // invocations, even when the delivery of a successful receipt is lost.
  function versioned({ afterWrite, delayFirst = false, refs = ['m:1'] } = {}) {
    const index = new Map([['sellable:old', {
      _id: 'sellable:old', _index: 'catalog', _seq_no: 1, _primary_term: 1, found: true,
      _source: { doc_id: 'sellable:old', source_refs: refs, publish_state: 'public' },
    }]]);
    const attempts = [];
    let borrowed = false;
    let delayed;
    function apply(operation) {
      const { id, doc, action, expected } = operation;
      const current = index.get(id);
      if (action === 'create' ? current : !current || current._seq_no !== expected.if_seq_no
          || current._primary_term !== expected.if_primary_term) throw new Error('version conflict');
      const seq = (current?._seq_no || 0) + 1;
      index.set(id, { _id: id, _index: 'catalog', _seq_no: seq, _primary_term: 1, _source: doc, found: true });
      return { [action]: { _id: id, _index: 'catalog', _seq_no: seq, _primary_term: 1,
        status: current ? 200 : 201, result: current ? 'updated' : 'created',
        _shards: { successful: 1, failed: 0 } } };
    }
    const post = jest.fn(async (url, request, opts) => {
      expect(borrowed).toBe(false);
      expect(opts).toMatchObject({ proxy: false, maxRedirects: 0 });
      if (url.includes('_mget')) {
        return { status: 200, data: { docs: request.ids.map(id => index.get(id) || {
          _id: id, _index: 'catalog', found: false,
        }) } };
      }
      const lines = request.trim().split('\n').map(line => JSON.parse(line));
      const items = [];
      for (let i = 0; i < lines.length; i += 2) {
        const [action, expected] = Object.entries(lines[i])[0];
        const operation = { action, expected, id: expected._id, doc: lines[i + 1] };
        attempts.push(operation);
        if (delayFirst && attempts.length === 1) {
          delayed = () => apply(operation);
          throw new Error('unconfirmed');
        }
        items.push(apply(operation));
      }
      if (afterWrite) await afterWrite(attempts.length);
      return { status: 200, data: { errors: false, items } };
    });
    const start = (args = []) => main(args, { acquire: async fn => {
      expect(borrowed).toBe(false);
      borrowed = true;
      try {
        return await fn({ query: (sql, args) =>
          run(sql.replaceAll('public.seller_exclusion_', 'pg_temp.seller_exclusion_'), args) });
      } finally { borrowed = false; }
    }, httpClient: { post } });
    return { index, attempts, post, start, deliverLate: () => delayed() };
  }

  const expire = () => run("UPDATE commerce_index_publication_jobs SET lease_until = clock_timestamp() - interval '1 second'");
  const changePrice = () => run("UPDATE catalog_offers SET merchant_effective_price=11 WHERE offer_id='o'");

  test.each([
    "UPDATE catalog_products SET suppressed_at=now()",
    "UPDATE commerce_index_sources SET status='disabled'",
    "INSERT INTO policy_fixture VALUES ('product')",
  ])('a committed positive withdrawal retires only the existing member (%s)', async mutation => {
    await run(mutation);
    const remote = versioned();
    await expect(remote.start()).resolves.toMatchObject({ completed: 1, withdrawn: 1, indexed: 0, stale_documents_retired: 1 });
    expect(remote.attempts).toHaveLength(1);
    expect(remote.index.get('sellable:old')._source).toEqual({ doc_id: 'sellable:old', publish_state: 'retired', source_refs: [] });
    expect((await run('SELECT * FROM commerce_index_search_memberships')).rows).toEqual([]);
  });

  test.each([['offer', 'o'], ['sku', 'sku']])('a last %s suppression job retires its own prior document', async (type, id) => {
    await run('UPDATE commerce_index_field_changes SET entity_type=$1, entity_id=$2', [type, id]);
    await run('UPDATE commerce_index_publication_jobs SET scope_json=scope_json || $1::jsonb',
      [JSON.stringify({ entity_type: type, entity_id: id })]);
    await run(type === 'offer' ? "UPDATE catalog_offers SET suppressed_at=now() WHERE offer_id='o'"
      : "UPDATE catalog_skus SET suppressed_at=now() WHERE sku_key='sku'");
    const remote = versioned();
    await expect(remote.start()).resolves.toMatchObject({ completed: 1, withdrawn: 1, indexed: 0, stale_documents_retired: 1 });
    expect(remote.attempts).toHaveLength(1);
    expect(remote.index.get('sellable:old')._source).toMatchObject({ publish_state: 'retired', source_refs: [] });
    expect((await run('SELECT * FROM commerce_index_search_memberships')).rows).toEqual([]);
  });

  test('an unsuppressed alternative keeps its listing visible', async () => {
    await run("UPDATE catalog_offers SET suppressed_at=CASE WHEN offer_id='o' THEN now() END");
    const remote = versioned();
    await expect(remote.start()).resolves.toMatchObject({ completed: 1, withdrawn: 0, indexed: 1 });
    expect(remote.index.get('sellable:new')._source).toMatchObject({
      source_refs: ['m:1'], publish_state: 'public', price_min: 1, default_offer_id: 'withdrawn',
    });
  });

  test('a reactivated last offer after dispatch keeps the uncertain publication fenced', async () => {
    await run("UPDATE catalog_offers SET suppressed_at=now()");
    const remote = versioned({ afterWrite: () => run("UPDATE catalog_offers SET suppressed_at=NULL WHERE offer_id='o'") });
    await expect(remote.start()).rejects.toThrow(/coverage changed/);
    expect(remote.attempts).toHaveLength(1);
    expect((await run('SELECT status FROM commerce_index_publication_jobs')).rows).toEqual([{ status: 'processing' }]);
    expect((await run('SELECT source_ref FROM commerce_index_search_memberships')).rows).toEqual([{ source_ref: 'm:1' }]);
  });

  test('no recorded prior membership or mismatched remote coverage authorizes a broad withdrawal', async () => {
    await run("UPDATE catalog_products SET suppressed_at=now()");
    const remote = versioned({ refs: ['m:1', 'other:1'] });
    await expect(remote.start()).rejects.toThrow(/incomplete/);
    expect(remote.attempts).toHaveLength(0);
    await run('DELETE FROM commerce_index_search_memberships');
    await expect(remote.start()).rejects.toThrow(/No prior/);
    expect(remote.attempts).toHaveLength(0);
  });

  test.each(['catalog_products', 'catalog_offers', 'catalog_skus'])
  ('a mixed group after suppression in %s is rebuilt from its surviving public sibling', async table => {
    await run(`UPDATE ${table} SET suppressed_at=now();
      UPDATE pdp_identity_listing SET sellable_item_group_id='old';
      INSERT INTO catalog_products (product_key, merchant_id, platform, source_product_id, title, product_payload)
        VALUES ('s','m','shopify','2','Replacement mug','{"market":"US"}');
      INSERT INTO catalog_skus VALUES ('sku2','m','s',NULL,'shopify','2');
      INSERT INTO catalog_offers VALUES ('o2','sku2','m','s','merchant_checkout','in_stock',2,'USD',21,20,'{"market":"US"}','US',NULL);
      INSERT INTO pdp_identity_listing VALUES ('m:2','m','2',true,false,'approved','old','line','family','{}');
      INSERT INTO catalog_row_trust VALUES ('product','s','public','m:2');
      INSERT INTO commerce_index_search_memberships VALUES ('m:2','sellable:old',now());`);
    const remote = versioned({refs:['m:1','m:2']});
    await expect(remote.start()).resolves.toMatchObject({ completed: 1, withdrawn: 1, indexed: 1, stale_documents_retired: 0 });
    expect(remote.index.get('sellable:old')._source).toMatchObject({
      source_refs: ['m:2'], publish_state: 'public', price_min: 20, default_offer_id: 'o2',
    });
    expect((await run('SELECT source_ref FROM commerce_index_search_memberships')).rows).toEqual([{ source_ref: 'm:2' }]);
  });

  test.each([1, 2])('price movement during bulk %s rebuilds from fresh state and fresh versions', async phase => {
    const remote = versioned({ afterWrite: n => n === phase && changePrice() });
    await expect(remote.start()).resolves.toMatchObject({ completed: 1, repaired: true });
    expect(remote.index.get('sellable:new')._source.price_min).toBe(11);
    const writes = remote.attempts.filter(r => r.id === 'sellable:new');
    expect(writes.map(r => r.action)).toEqual(['create', 'index']);
    expect(writes[1].expected.if_seq_no).toBe(1);
    expect(remote.index.get('sellable:old')._source.publish_state).toBe('retired');
  });

  test('a second price movement remains held rather than creating a repair loop', async () => {
    const remote = versioned({ afterWrite: () =>
      run("UPDATE catalog_offers SET merchant_effective_price=merchant_effective_price+1 WHERE offer_id='o'") });
    await expect(remote.start()).rejects.toThrow(/snapshot changed/);
    expect(remote.attempts).toHaveLength(2);
    expect((await run('SELECT status FROM commerce_index_publication_jobs')).rows[0].status).toBe('processing');
  });

  test.each(['40001', '55P03', '57014'])('retry only confirmation on PG error %s', async code => {
    await run(`CREATE TEMP SEQUENCE seq_confirm;
      CREATE FUNCTION pg_temp.conflict_once() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.status='completed' AND nextval('pg_temp.seq_confirm')=1 THEN
            RAISE EXCEPTION 'transient' USING ERRCODE='${code}';
          END IF;
          RETURN NEW;
        END;
      $$;
      CREATE TRIGGER confirm_failure BEFORE UPDATE ON commerce_index_publication_jobs
        FOR EACH ROW EXECUTE FUNCTION pg_temp.conflict_once()`);
    try {
      const remote = versioned();
      await expect(remote.start()).resolves.toMatchObject({ completed: 1, confirmation_attempts: 2 });
      expect(remote.attempts).toHaveLength(2);
      expect(remote.post).toHaveBeenCalledTimes(3);
    } finally {
      await run('DROP TRIGGER confirm_failure ON commerce_index_publication_jobs; DROP FUNCTION pg_temp.conflict_once(); DROP SEQUENCE pg_temp.seq_confirm');
    }
  });

  test.each([true,false])('explicit recovery fences lost or delayed requests, delayed=%s', async delayFirst => {
    const remote = versioned({ delayFirst, afterWrite: n => { if (n === 1) throw new Error('lost'); } });
    await expect(remote.start()).rejects.toThrow(/transport/);
    expect(remote.attempts).toHaveLength(1);
    await expect(remote.start(['--reconcile'])).resolves.toMatchObject({ busy: true });
    await changePrice();
    await expire();
    await expect(remote.start()).rejects.toThrow(/requires reconciliation/);
    await expect(remote.start(['--reconcile'])).resolves.toMatchObject({ completed: 1 });
    if (delayFirst) expect(remote.deliverLate).toThrow(/version conflict/);
    expect(remote.index.get('sellable:new')._source.price_min).toBe(11);
    expect(remote.index.get('sellable:old')._source.publish_state).toBe('retired');
    expect(remote.attempts[1].action).toBe(delayFirst ? 'create' : 'index');
    expect((await run('SELECT status, attempts, error_message FROM commerce_index_publication_jobs')).rows)
      .toEqual([{ status: 'completed', attempts: 2, error_message: null }]);
  });

  test.each([
    "UPDATE commerce_index_publication_jobs SET attempts=5",
    "UPDATE commerce_index_publication_jobs SET error_message='search_publication_unconfirmed'",
    "UPDATE commerce_index_publication_jobs SET scope_json=scope_json || '{\"unsafe\":true}'",
    "UPDATE commerce_index_sources SET consent_ref='other'",
    "UPDATE pdp_identity_listing SET sellable_item_group_id='other'",
    "UPDATE commerce_index_search_memberships SET document_id='sellable:other'",
  ])('unknown lineage, changed scope and exhausted repair attempts remain fenced (%s)', async mutation => {
    const remote = versioned({ delayFirst: true });
    await expect(remote.start()).rejects.toThrow(/transport/);
    await expire();
    await run(mutation);
    await expect(remote.start(['--reconcile'])).rejects.toThrow();
    expect(remote.attempts).toHaveLength(1);
    expect((await run('SELECT status FROM commerce_index_publication_jobs')).rows[0].status).toBe('processing');
  });

  test('cap preflight attempts without clearing an uncertain write', async () => {
    await run("UPDATE commerce_index_sources SET consent_ref=NULL");
    const remote = versioned();
    for (let n = 1; n <= 5; n++) {
      const error = await remote.start().catch(e => e);
      expect(error.message).toMatch(/unresolved/);
      expect(reportFailure(error)).toBe(
        `Search publication held (unresolved_job, pending=${n < 5 ? 1 : 0}, failed=${n === 5 ? 1 : 0})`);
    }
    await expect(remote.start()).resolves.toEqual({ claimed: 0, completed: 0 });
    expect(remote.post).not.toHaveBeenCalled();
    expect((await run('SELECT status, attempts FROM commerce_index_publication_jobs')).rows)
      .toEqual([{ status: 'failed', attempts: 5 }]);
  });

  test.each(['pending', 'failed'])('a dispatch marker still fences accidental status resets to %s', async status => {
    const remote = versioned({ delayFirst: true });
    await expect(remote.start()).rejects.toThrow(/transport/);
    await run('UPDATE commerce_index_publication_jobs SET status=$1', [status]);
    await expire();
    await run(`INSERT INTO commerce_index_publication_jobs (job_id,change_id,merchant_id,scope_json)
      SELECT 'other', change_id, merchant_id, scope_json FROM commerce_index_publication_jobs`);
    await expect(remote.start()).rejects.toThrow(/reconciliation/);
    await expect(remote.start(['--reconcile'])).rejects.toThrow(/inspection/);
    expect(remote.attempts).toHaveLength(1);
    expect((await run("SELECT status FROM commerce_index_publication_jobs WHERE job_id='other'")).rows[0].status).toBe('pending');
  });

  test('no remaining attempts on a legacy preflight job can block a fresh job', async () => {
    await run(`INSERT INTO commerce_index_publication_jobs
        (job_id,change_id,merchant_id,scope_json,attempts,error_message)
        SELECT 'old',change_id,merchant_id,scope_json,10,'search_preflight_failed' FROM commerce_index_publication_jobs`);
    await expect(versioned().start()).resolves.toMatchObject({ completed: 1 });
    expect((await run("SELECT status FROM commerce_index_publication_jobs WHERE job_id='old'")).rows[0].status).toBe('failed');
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
