'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const nock = require('nock');
const { addressOf, createObserver, fenceNetwork, isRead, pageOf, sourceOf, target, watchDatabase } = require('../scripts/recall-trace/observe.cjs');
const { STAGES, classify, summarize, verdict } = require('../scripts/recall-trace/classify.cjs');
const { groupOf, pick, queriesFor, sample, toKnown } = require('../scripts/recall-trace/known-products.cjs');

const base = 'https://recall-origin.example';
Object.assign(process.env, { NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', LOG_LEVEL: 'silent',
  PIVOTA_API_BASE: base, PIVOTA_API_KEY: 'fixture', AURORA_GIT_SHA: '0123456789abcdef', SEARCH_BUDGET_REQUIRE_MARKER: '1' });
delete process.env.DATABASE_URL;
delete process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED;
const { boot, deeper, main, measure, parseRuns, parseSet, probe, report, stopEarly } = require('../scripts/recall-trace/trace.cjs');

const at = (step, position, extra = {}) => ({ step, rows: 24, position, ...extra });
const named = (steps, more = {}) => classify({ steps, final: { rank: 0, returned: 0 }, ...more });

test('only plain reads are allowed through', () => {
  for (const sql of ['SELECT 1', '-- note\nselect * from a', 'WITH x AS (SELECT 1) SELECT * FROM x', 'BEGIN', 'COMMIT', 'ROLLBACK',
    "SET LOCAL statement_timeout = '900ms'", 'SET statement_timeout = 900', 'RESET statement_timeout', 'SHOW client_connection_check_interval',
    'BEGIN ISOLATION LEVEL SERIALIZABLE', "SELECT $$delete from a; it's$$ AS a", "SELECT $a$ it's $b$ here $a$ AS a", "SELECT E'it\\'s; drop table a' AS a", "SELECT $1::text, $2 FROM a WHERE some'' = ''", 'SELECT "it\'s" FROM a', "SELECT 'it''s -- not a comment' AS a", "SELECT 'delete from a' AS words", 'SELECT updated_at, set_name FROM a;']) assert.equal(isRead(sql), true, sql);
  for (const sql of ['INSERT INTO a VALUES (1)', 'UPDATE a SET b = 1', 'DELETE FROM a', 'WITH x AS (DELETE FROM a RETURNING *) SELECT * FROM x',
    'WITH x AS (UPDATE a SET b = 1 RETURNING *) SELECT * FROM x', 'with x as (update public.a as t set b = 1 returning *) select 1',
    'WITH x AS (INSERT INTO a VALUES (1) RETURNING *) SELECT 1', 'SELECT * FROM a FOR UPDATE', "SELECT nextval('s')", 'TRUNCATE a', 'CREATE TABLE a (b int)',
    'SELECT 1; DELETE FROM a', 'BEGIN READ WRITE', 'SET default_transaction_read_only = off', 'RESET default_transaction_read_only',
    'DISCARD ALL', 'RESET ALL', "SELECT set_config('default_transaction_read_only', 'off', false)", 'SELECT "set_config"(\'a\', \'b\', true)',
    'SELECT * INTO copied FROM a', 'SET TRANSACTION READ WRITE', 'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE', 'SET ROLE admin',
    'START TRANSACTION READ WRITE', "SELECT '--'; DELETE FROM a", "SELECT '--', nextval('s')", 'SELECT pg_advisory_lock(1)', 'SELECT * FROM a FOR SHARE',
    // A quote inside another kind of string must not hide what follows it.
    "SELECT $$'$$, pg_advisory_lock(4242), $$'$$", "WITH x AS (SELECT $q$'$q$) , y AS (DELETE FROM a RETURNING *) SELECT $q$'$q$", "SELECT E'\\'', nextval('s'), E'\\''",
    "SELECT '$$', nextval('s'), '$$'", 'SELECT "\'", nextval(\'s\'), "\'"', 'SELECT 1 /* /* */ , nextval(1) /* */ */', "SELECT 'open", 'SELECT $a$ open', 'SELECT /* open',
    // A dollar inside a name does not open a string, and a name may be spelled in escapes.
    "SELECT a$b$, nextval('s'), c$b$ FROM a", 'SELECT U&"n\\0065xtval"(\'s\')']) assert.equal(isRead(sql), false, sql);
});

test('a write is answered as empty and never sent; every connection asks to be read-only', async () => {
  const sent = [];
  class Client { connectionParameters = { options: '-c a=1' }; connect() { sent.push(this.connectionParameters.options); }
  query(config, values, callback) {
    sent.push(config.text || config);
    const done = callback || values;
    return typeof done === 'function' ? done(null, { rows: [{ product_id: 'p1' }] }) : Promise.resolve({ rows: [{ product_id: 'p1' }] });
  } }
  const observer = createObserver(), undo = watchDatabase({ Client }, observer), db = new Client();
  db.connect();
  observer.start({ ids: ['p1'] });
  assert.deepEqual((await db.query('DELETE FROM external_product_seeds')).rows, []);
  await db.query('SELECT * FROM external_product_seeds LIMIT $1', [5]);
  await new Promise(done => db.query('SELECT * FROM products_cache LIMIT $1', [5], done));
  await db.query('SELECT * FROM merchant_stores');
  assert.throws(() => db.query({ submit() {}, text: 'SELECT 1' }));
  undo();
  assert.deepEqual(sent, ['-c a=1 -c default_transaction_read_only=on', 'SELECT * FROM external_product_seeds LIMIT $1',
    'SELECT * FROM products_cache LIMIT $1', 'SELECT * FROM merchant_stores']);
  assert.equal(observer.refused.writes, 2);
  assert.deepEqual(observer.stop().steps.map(s => [s.step, s.rows, s.position]), [['read:listings', 1, 1], ['read:connected', 1, 1]]);
});

test('a refused write whose row count is taken for an answer is counted', async () => {
  class Client { connectionParameters = {}; query() { return Promise.resolve({ rows: [] }); } }
  const observer = createObserver(), undo = watchDatabase({ Client }, observer), db = new Client();
  observer.start({ ids: ['p'] });
  await db.query('UPDATE a SET b = 1');
  assert.deepEqual([observer.refused.counts_read, observer.stop().guard], [0, null]);
  observer.start({ ids: ['p'] });
  assert.equal((await db.query('UPDATE a SET b = 1')).rowCount, 0);
  undo();
  assert.deepEqual([observer.refused.counts_read, observer.stop().guard.statements], [1, 1]);
});

test('it does not start on a session or a role that could write', async t => {
  const db = require('../src/db'), net = require('node:net'), real = db.query, connect = net.Socket.prototype.connect;
  t.after(() => { db.query = real; });
  const env = () => ({ PIVOTA_API_BASE: base, DATABASE_URL: 'postgresql://u@127.0.0.1:1/x' });
  let asked;
  const answers = (mode, canWrite) => { db.query = async sql => (asked = sql, { rows: [/^SHOW/.test(sql) ? { default_transaction_read_only: mode } : { can_write: canWrite }] }); };
  for (const [mode, canWrite, message] of [['off', false, /session is not read-only/], [undefined, false, /session is not read-only/], ['on', true, /role can write/], ['on', undefined, /role can write/]]) {
    answers(mode, canWrite);
    // Should it start after all, close it, or the test run never ends.
    const own = { ...env(), LOG_LEVEL: 'info' };
    assert.match(await boot(own).then(async ctx => { await ctx.close(); return 'started'; }, error => error.message), message);
    assert.equal(own.LOG_LEVEL, 'silent');
    assert.equal(net.Socket.prototype.connect, connect, 'and it puts everything back');
  }
  // What the role question covers was tried on a real server; this keeps the two widest roles in it.
  assert.match(asked, /r\.rolsuper OR r\.rolname IN \('pg_execute_server_program', 'pg_write_server_files'\)/);
});

test('nothing about a product or a query reaches the screen', async () => {
  await assert.rejects(main(['--sample', '3']), /give --out/);
  assert.deepEqual(parseSet('{"id":1}\n\n{"id":2}\n'), [{ id: 1 }, { id: 2 }]);
  assert.throws(() => parseSet('{"id":1}\nPrivate Words'), { message: 'line 2 of the set is not valid JSON' });
  const failed = Array(10).fill({ error: 'Private Words' });
  assert.throws(() => stopEarly(failed), { message: 'the first 10 searches all failed; the rows file says how' });
  for (const rows of [failed.slice(1), [...failed.slice(1), {}], [...failed, ...failed]]) stopEarly(rows);
  // The server's own messages go nowhere, from before it starts.
  const names = ['log', 'info', 'warn', 'error', 'debug'], real = names.map(n => console[n]);
  delete process.env.PIVOTA_API_BASE;
  try {
    await assert.rejects(main(['--sample', '3', '--out', '/dev/null']), /PIVOTA_API_BASE is required/);
    assert.equal(names.some((n, i) => console[n] === real[i]), false);
  } finally { process.env.PIVOTA_API_BASE = base; names.forEach((n, i) => { console[n] = real[i]; }); }
});

test('a statement is named by the table it lists, not by one it looks something up in', () => {
  assert.equal(sourceOf('SELECT p.* FROM catalog_products p WHERE EXISTS (SELECT 1 FROM external_product_seeds e)'), 'catalog');
  assert.equal(sourceOf('SELECT (SELECT 1 FROM catalog_products c LIMIT 1) FROM external_product_seeds'), 'listings');
  assert.equal(sourceOf('SELECT * FROM (SELECT * FROM products_cache) x'), 'connected');
  assert.equal(sourceOf('SELECT * FROM merchant_stores'), undefined);
});

test('a product is recognised by any id it is served under, or by its page', () => {
  const is = target({ ids: ['ext_1', 'prod_1'], urls: ['https://www.shop.example/p/one/?utm=x#a'] });
  for (const row of [{ product_id: 'ext_1' }, { attached_product_key: 'prod_1' }, { product_ref: { product_id: 'ext_1' } },
    { url: 'https://shop.example/p/one?variant=2' }]) assert.equal(is(row), true, JSON.stringify(row));
  for (const row of [{ product_id: 'ext_2' }, { url: 'https://shop.example/p/two' }, { url: 'https://shop.example/' }, null, {}]) assert.equal(is(row), false);
  assert.equal(pageOf('not a url'), '');
  assert.throws(() => target({ ids: [], urls: ['https://shop.example/'] }));
});

test('each stage is named by the last place the product appeared', () => {
  const read = at('read:listings', 0), hit = at('read:listings', 3), backend = at('backend', 3), policy = [at('policy_in', 3), at('policy_out', 0)];
  const cases = {
    not_held: named([read], { held: false }),
    not_servable: named([read], { servable: false }),
    not_searched: named([]),
    repeated: classify({ steps: [], final: { rank: 0, returned: 20 } }),
    timeout: named([at('read:listings', 0, { error: '57014' })]),
    outside_batch: named([read], { probe: { checked: true, position: 474 } }),
    no_match: named([read], { probe: { checked: true, position: 0 } }),
    not_recalled: named([read], { probe: { checked: false, position: 0 } }),
    backend: named([at('backend', 0)]),
    relevance: named([hit], { diagnosis: { verdict: 'recalled_but_rejected' } }),
    below_page: named([hit], { diagnosis: { verdict: 'ranked_below_page' } }),
    lane_filter: named([backend]),
    policy: named([backend, ...policy]),
    clarify: named([backend, policy[0], { step: 'policy_out', rows: 0, position: 0, decision: 'clarify' }]),
    after_policy: named([backend, policy[0], at('policy_out', 3), { step: 'gateway', rows: 20, position: 0 }]),
    door: named([hit, at('gateway', 3)]),
    found: classify({ steps: [], final: { rank: 2 } }),
    error: classify({ steps: [at('gateway', 3)], final: { rank: 0, error: 'timeout' } }),
    inconclusive: verdict('backend', { hosts: ['x:1'] }).stage,
  };
  for (const [stage, got] of Object.entries(cases)) assert.equal(got, stage);
  assert.deepEqual(Object.keys(cases).sort(), Object.keys(STAGES).sort());
  // Past the last row served is ranking, not a filter. A clear without a question is the policy step.
  assert.equal(named([backend, at('policy_in', 22), at('policy_out', 22), { step: 'gateway', rows: 20, position: 0 }]), 'below_page');
  assert.equal(named([backend, policy[0], { step: 'policy_out', rows: 0, position: 0, decision: 'strict_empty' }]), 'policy');
  // A question asked beside a page that kept its rows did not clear it. With two passes, the last one decides.
  const cleared = { step: 'policy_out', rows: 0, position: 0, decision: 'clarify' }, kept = { ...cleared, rows: 20 };
  assert.equal(named([policy[0], kept]), 'policy');
  assert.equal(named([policy[0], policy[1], policy[0], cleared]), 'clarify');
  // Read after all: whether it may be shown is not what lost it.
  assert.equal(named([hit], { servable: false }), 'lane_filter');
  assert.equal(named([at('backend', 0, { status: 503 })]), 'timeout');
});

test('a miss is not blamed on search when our guard refused something it asked for', () => {
  const observer = createObserver(), product = { ids: ['p'] };
  const during = act => { observer.start(product); act(); return observer.stop().guard; };
  assert.equal(during(() => {}), null);
  // A plain write gives search nothing back. One that returns rows, or a refused read, might have.
  assert.equal(during(() => observer.refuseStatement('INSERT INTO logs VALUES (1)')), null);
  assert.equal(during(() => observer.refuseStatement('UPDATE a SET b = 1 RETURNING *')).statements, 1);
  assert.equal(during(() => observer.refuseStatement('SELECT * FROM a FOR UPDATE')).statements, 1);
  assert.deepEqual(during(() => { observer.refuseHost('x:1'); observer.refuseHost('x:1'); }), { hosts: ['x:1'], statements: 0, earlier: false });
  // The lane may have stopped trying since.
  assert.deepEqual(during(() => {}), { hosts: [], statements: 0, earlier: true });
  assert.deepEqual(observer.refused, { writes: 3, counts_read: 0, network: 2, hosts: { 'x:1': 2 } });
  const guard = { hosts: ['x:1'] };
  assert.deepEqual(verdict('no_match', guard), { stage: 'inconclusive', seen_as: 'no_match' });
  for (const [stage, g] of [['found', guard], ['not_held', guard], ['no_match', null]]) assert.deepEqual(verdict(stage, g), { stage });
  const [all] = summarize([{ door: 'partner', page_size: 20, kind: 'title', group: 'other', rank: 0, returned: 0, guard, ...verdict('no_match', guard) }]);
  assert.deepEqual([all.guarded, all.stages, all.seen_as], [1, { inconclusive: 1 }, { no_match: 1 }]);
});

test('the gate goes by address and port, and covers local sockets', async t => {
  assert.deepEqual([addressOf('API.Example', '443'), addressOf('[::1]', 5), addressOf('', 5), addressOf('/run/db/.s.PGSQL.5432', 5432)],
    ['api.example:443', '::1:5', 'localhost:5', '/run/db/.s.PGSQL.5432']);
  const net = require('node:net'), observer = createObserver();
  const server = net.createServer(s => s.end()).listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  const { port } = server.address(), undo = fenceNetwork(observer, new Set(['127.0.0.1:' + port, '/tmp/allowed.sock']));
  t.after(() => { undo(); server.close(); });
  const dial = (...to) => new Promise(done => { const s = net.connect(...to); s.once('connect', () => { s.destroy(); done('open'); }); s.once('error', e => done(e.message)); });
  assert.equal(await dial(port, '127.0.0.1'), 'open');
  assert.equal(await dial({ host: '127.0.0.1', port }), 'open');
  for (const to of [[port + 1, '127.0.0.1'], [{ host: '127.0.0.1', port: port + 1 }], [port], ['/tmp/other.sock'], [{ path: '/tmp/other.sock' }]]) {
    assert.equal(await dial(...to), 'recall trace: host not allowed', JSON.stringify(to));
  }
  assert.doesNotMatch(await dial('/tmp/allowed.sock'), /not allowed/);
  assert.equal(observer.refused.network, 5);
});

test('a recall statement is read deeper only when its cut is a parameter of its own', () => {
  const got = deeper({ sql: 'SELECT * FROM a WHERE b = $1 AND c = $10 LIMIT $2;', params: ['x', 60, 3, 4, 5, 6, 7, 8, 9, 'y'] }, 'product_key');
  assert.match(got.sql, /s\.product_key AS key[\s\S]*LIMIT \$2\)[\s\S]*ANY\(\$11::text\[\]\)/);
  assert.deepEqual(got.params, ['x', 5000, 3, 4, 5, 6, 7, 8, 9, 'y']);
  assert.equal(deeper({ sql: 'SELECT * FROM a LIMIT 60', params: [] }, 'k'), null);
  assert.equal(deeper({ sql: 'SELECT $1 FROM a LIMIT $1', params: [60] }, 'k'), null);
});

test('"does not match" needs every read checked', async () => {
  const step = (sql, more) => ({ step: 'read:listings', rows: 5, position: 0, statement: { sql, params: [5] }, ...more });
  const ctx = pos => ({ query: async () => ({ rows: [{ pos }] }) });
  const both = [step('SELECT * FROM a LIMIT $1'), step('SELECT * FROM a LIMIT 5')];
  assert.equal((await probe(ctx(null), both, { ids: ['p'] })).checked, false);
  assert.equal((await probe(ctx(null), both.slice(0, 1), { ids: ['p'] })).checked, true);
  assert.equal((await probe(ctx(474), both, { ids: ['p'] })).position, 474);
  assert.equal((await probe({ query: async () => { throw new Error('slow'); } }, both.slice(0, 1), { ids: ['p'] })).checked, false);
});

test('the known products are a random half beauty, half not, and a short half stays short', async () => {
  const row = (key, category, more) => ({ key, title: 'Harbor Lane Velvet ' + category + ' 30 ml | Shop', brand: 'Harbor Lane', category, product_type: category, ...more });
  assert.deepEqual(queriesFor(row('a', 'Serum')), { title: 'Harbor Lane Velvet Serum 30 ml', brand_type: 'Harbor Lane Serum', describe: 'Velvet Serum' });
  assert.deepEqual(['Serum', 'Matte Lipsticks', 'beauty/makeup/eye', 'Backpack', 'Clipboard'].map(c => groupOf(row('a', c))), ['beauty', 'beauty', 'beauty', 'other', 'other']);
  assert.deepEqual(toKnown(row('k1', 'Serum', { external_product_id: 'ext_1', source_product_id: 'ext_1', source: 'listing', servable: true })).ids, ['ext_1', 'k1']);
  const rows = [...Array(9)].map((_, i) => row('b' + i, 'Serum')).concat([row('o1', 'Backpack'), row('o1', 'Backpack'), row('o2', 'Bottle')]);
  assert.deepEqual(pick(rows, 6).map(p => p.group), ['beauty', 'beauty', 'beauty', 'other', 'other']);
  let asked;
  await sample(async (sql, params) => { asked = params; assert.equal(isRead(sql), true); return { rows }; }, { total: 6, seed: 's' });
  assert.deepEqual(asked, ['US', 's', 180]);
});

test('the summary holds counts, never a product or a query', () => {
  const row = (stage, rank, group = 'beauty') => ({ door: 'partner', page_size: 20, kind: 'title', group, stage, rank, returned: rank ? 20 : 0, query: 'Private Words', product: 'abc' });
  const got = summarize([row('found', 1), { ...row('found', 9), reworded: 'Private Words outfit' }, row('clarify', 0), row('clarify', 0, 'other')]);
  assert.deepEqual([got[0].group, got[0].searches, got[0].top5_pct, got[0].on_page_pct, got[0].empty_pct, got[0].stages], ['all', 4, 25, 50, 50, { found: 2, clarify: 2 }]);
  assert.equal(got.length, 3);
  assert.equal(got[0].reworded, 1);
  assert.doesNotMatch(JSON.stringify(got), /Private|abc/);
  assert.throws(() => parseRuns('partner:0'));
  assert.throws(() => parseRuns('other:5'));
});

test('real searches through both doors: each miss is named, and nothing else is contacted', async t => {
  // A proxy on this machine that answers for any host.
  const carried = [], proxy = http.createServer((req, res) => { carried.push(req.url); res.end('{}'); }).on('connect', (req, s) => { carried.push(req.url); s.end(); });
  await new Promise(done => proxy.listen(0, '127.0.0.1', done));
  const via = 'http://127.0.0.1:' + proxy.address().port, names = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'npm_config_proxy'];
  for (const name of names) process.env[name] = via;
  const ctx = await boot();
  t.after(() => proxy.close());
  assert.deepEqual(names.filter(name => name in process.env), []);
  t.after(async () => { nock.cleanAll(); nock.enableNetConnect(); await ctx.close(); });
  const bodies = [];
  const product = i => ({ product_id: 'p' + i, merchant_id: 'external_seed', title: 'Steel Water Bottle ' + i, brand: 'Harbor', source: 'external_seed',
    price: 20, currency: 'USD', in_stock: true, canonical_url: 'https://shop.example/p/' + i, variants: [{ variant_id: 'v' + i, title: 'Default Title', price: 20, currency: 'USD' }] });
  nock(base).persist().post(/\/agent\/v2\/products\/search/).reply(200, (_uri, body) => {
    bodies.push(body);
    // One search also asks somewhere else, and is refused.
    if (/hiking/.test(body.query)) require('node:net').connect(81, '203.0.113.9').on('error', () => {});
    ctx.observer.add('read:listings', [], { statement: { sql: 'SELECT private', params: [] } });
    return { status: 'success', products: [...Array(24)].map((_, i) => product(i)), total: 24 };
  });
  const known = (n, query) => ({ id: 'k' + n, ids: ['p' + n], urls: [], group: 'other', source: 'listing', held: true, servable: null, queries: { describe: query } });
  const products = [known(3, 'stainless steel water bottle'), known(23, 'insulated steel water bottle'), known(99, 'trail running shoes')];
  const rows = await measure(ctx, products, { runs: parseRuns('partner:20,public:20'), pause: 0 });
  assert.deepEqual(rows.map(r => [r.door, r.stage, r.rank > 0]), ['partner', 'public'].flatMap(d => [[d, 'found', true], [d, 'below_page', false], [d, 'backend', false]]));
  assert.ok(rows[0].steps.some(s => s.step === 'policy_out' && s.position > 0), 'the policy step is watched');
  assert.ok(bodies.length >= 6 && bodies.every(b => b.request_context.channel === 'recall-trace'), 'every backend search is labelled');
  assert.equal(rows[2].reworded, rows[2].steps.find(s => s.step === 'backend').request.body.query);
  assert.match(rows[2].reworded, /^trail running shoes \w/);
  assert.equal(rows[0].reworded, undefined);
  assert.ok(rows[0].steps.some(s => s.step === 'read:listings'));
  assert.equal(rows.some(r => r.steps.some(s => s.statement)), false, 'no statement leaves with a row');
  const [boots, after] = await measure(ctx, [known(99, 'mountain hiking boots'), known(99, 'folding camp chair')], { runs: parseRuns('partner:20'), pause: 0 });
  assert.deepEqual([boots.stage, boots.seen_as, boots.guard.hosts], ['inconclusive', 'backend', ['203.0.113.9:81']]);
  assert.deepEqual([after.stage, after.guard], ['inconclusive', { hosts: [], statements: 0, earlier: true }]);
  // The gate is under every client: an unlisted host is refused before it is dialled.
  nock.restore();
  await assert.rejects(require('axios').get('http://203.0.113.9/', { timeout: 2000 }), { code: 'ECONNREFUSED' });
  await assert.rejects(fetch('http://203.0.113.9/', { signal: AbortSignal.timeout(2000) }));
  // Set again behind our back, the proxy itself is refused.
  for (const name of names) process.env[name] = via;
  for (const scheme of ['http', 'https']) await assert.rejects(require('axios').get(scheme + '://203.0.113.9/', { timeout: 2000 }), { code: 'ECONNREFUSED' });
  for (const name of names) delete process.env[name];
  assert.deepEqual(carried, []);
  nock.activate();
  const summary = report(ctx, products, rows, { SEARCH_X: '1', FPM_API_KEY: 'hidden', HOME: '/x' });
  assert.equal(summary.gateway_commit, '0123456789ab');
  assert.deepEqual(summary.refused, { writes: 0, counts_read: 0, network: 5, hosts: 3 }, 'a store is counted, not named');
  assert.deepEqual(summary.flags, { FPM_API_KEY: '(set)', SEARCH_X: '1' });
  assert.equal(process.env.FIND_PRODUCTS_MULTI_LLM_ENABLED, 'false');
});
