'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { createOpenDiscoveryLimits } = require('../../src/guardrails/openDiscoveryLimits');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const anon = { ip: '192.0.2.1', tool: 'initialize' };
const buyer = (subject = 'buyer', n = 1) => ({
  subject, clientId: 'mcpd_' + n.toString(16).padStart(32, '0'), tool: 'search_catalog',
});
const ledger = 'gateway_open_discovery_calls';

suite('fleet limits for open discovery on PostgreSQL', () => {
  let admin, pool, db, peer, previous, schema;
  beforeAll(async () => {
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) {
      throw new Error('Open discovery tests require a local database');
    }
    schema = 'open_limits_' + randomBytes(6).toString('hex');
    admin = new Pool({ connectionString: url, max: 1 });
    await admin.query('CREATE SCHEMA ' + schema);
    const u = new URL(url);
    u.searchParams.set('options', '-c search_path=' + schema);
    pool = new Pool({ connectionString: u.toString(), max: 3 });
    for (const file of ['065_gateway_caller_limit_salts.sql', '066_gateway_open_discovery_limits.sql']) {
      const sql = fs.readFileSync(path.join(__dirname, '../../src/db/migrations', file), 'utf8');
      await pool.query(sql.replaceAll('public.gateway_open_', schema + '.gateway_open_'));
      await pool.query(sql.replaceAll('public.gateway_open_', schema + '.gateway_open_'));
    }
    previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = u.toString();
    // Exercise the same qualified references, confined to this test schema.
    const isolated = driver => ({ ...driver, queryWithBudget: (sql, args, opts) =>
      driver.queryWithBudget(sql.replaceAll('public.gateway_open_', schema + '.gateway_open_'), args, opts) });
    db = isolated(require('../../src/db'));
    jest.isolateModules(() => { peer = isolated(require('../../src/db')); });
  });
  afterAll(async () => {
    if (peer) await peer.closePool();
    if (db) await db.closePool();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
    if (pool) await pool.end();
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await admin.end();
    }
  });
  beforeEach(async () => { await pool.query('TRUNCATE ' + ledger); });

  function limits(env = {}, opts = {}) {
    let t = 0;
    return createOpenDiscoveryLimits({ db, env, monotonic: () => (t += 100), ...opts });
  }
  async function consume(gate, who) {
    const result = await gate.admit(who);
    expect(result).toMatchObject({ ok: true });
    expect(await result.release()).toBe(true);
  }

  test('durable rows, one per admission, rolling budget across tools, IP aliases and instances', async () => {
    const { rows } = await pool.query('SELECT relpersistence FROM pg_class WHERE oid=$1::regclass', [ledger]);
    expect(rows[0].relpersistence).toBe('p');
    const a = limits();
    const b = limits({}, { db: peer });
    for (let i = 0; i < 20; i++) await consume(i % 2 ? a : b, anon);
    expect(await limits().admit({ ip: '::ffff:c000:201', tool: 'get_product' }))
      .toMatchObject({ ok: false, status: 429, reason: 'caller_rate' });
    expect((await pool.query('SELECT * FROM ' + ledger)).rowCount).toBe(20);
    await consume(a, { ip: '192.0.2.2' });
    await pool.query('UPDATE ' + ledger + " SET admitted_at=now()-interval '61 seconds'");
    await consume(a, anon);
    expect((await pool.query('SELECT * FROM ' + ledger)).rowCount).toBe(1);
  });

  test('a new client cannot buy an existing subject another 60 requests', async () => {
    const gate = limits();
    for (let i = 0; i < 60; i++) await consume(gate, buyer('a', i % 2 + 1));
    expect(await limits().admit(buyer('a', 3))).toMatchObject({ status: 429, reason: 'caller_rate' });
    await consume(gate, buyer('b', 1));
  });

  test('a client shares its budget across buyers, separate anonymous and aggregate caps', async () => {
    const env = { MCP_OPEN_DISCOVERY_GLOBAL_RPM: '4', MCP_OPEN_DISCOVERY_CLIENT_RPM: '2',
      MCP_OPEN_DISCOVERY_ANON_TIER_RPM: '1' };
    await consume(limits(env), buyer('a'));
    await consume(limits(env), buyer('b'));
    expect(await limits(env).admit(buyer('c'))).toMatchObject({ status: 429, reason: 'tier_rate' });
    await consume(limits(env), anon);
    expect(await limits(env).admit({ ip: '2001:db8::1' })).toMatchObject({ status: 429, reason: 'tier_rate' });
    await consume(limits(env), buyer('d', 2));
    expect(await limits(env).admit(buyer('c', 2))).toMatchObject({ status: 503, reason: 'global_rate' });
  });

  test('a caller changing client cannot get a fourth slot until work finishes', async () => {
    const gate = limits();
    const first = await gate.admit(buyer());
    expect(first.ok).toBe(true);
    for (let i = 0; i < 2; i++) expect((await limits().admit(buyer())).ok).toBe(true);
    await pool.query('UPDATE ' + ledger + " SET admitted_at=now()-interval '2 minutes'");
    expect(await limits().admit(buyer('buyer', 2))).toMatchObject({ status: 429, reason: 'caller_concurrency' });
    expect(await Promise.all([first.release(), first.release()])).toEqual([true, true]);
    expect((await gate.admit(buyer())).ok).toBe(true);
    expect(await limits().admit(buyer())).toMatchObject({ status: 429, reason: 'caller_concurrency' });
  });

  test('overlapping app instances compete for the last slot under one fresh snapshot', async () => {
    const a = limits();
    const b = limits({}, { db: peer });
    for (let i = 0; i < 9; i++) expect((await (i % 2 ? a : b).admit(buyer('b' + i))).ok).toBe(true);
    const race = await Promise.all([a.admit(buyer('guest1')), b.admit(buyer('guest2'))]);
    expect(race.filter(item => item.ok)).toHaveLength(1);
    expect(race.find(item => !item.ok)).toMatchObject({ status: 429, reason: 'tier_concurrency' });
    await consume(a, buyer('b', 2));
    expect((await pool.query('SELECT * FROM ' + ledger + ' WHERE running')).rowCount).toBe(10);
  });

  test('orphaned work expires, a stale release cannot decrement another lease', async () => {
    const gate = limits({ MCP_OPEN_DISCOVERY_GLOBAL_CONCURRENCY: '1' });
    const old = await gate.admit(anon);
    expect(await gate.admit(buyer())).toMatchObject({ status: 503, reason: 'global_concurrency' });
    await pool.query('UPDATE ' + ledger + " SET admitted_at=now()-interval '6 minutes'");
    const next = await gate.admit(buyer());
    expect(next.ok).toBe(true);
    expect(await old.release()).toBe(false);
    expect(await gate.admit(anon)).toMatchObject({ reason: 'global_concurrency' });
    expect(await next.release()).toBe(true);
  });

  test('previous-day keys count towards the same limits, wrong gateway day cannot re-key', async () => {
    let previousCaller, previousClient;
    const spy = { ...db, queryWithBudget(sql, args, opts) {
      if (args.length === 10) {
        previousCaller = args[2][1];
        previousClient = args[3][1];
      }
      return db.queryWithBudget(sql, args, opts);
    } };
    const env = { MCP_OPEN_DISCOVERY_BUYER_RPM: '1', MCP_OPEN_DISCOVERY_CLIENT_RPM: '1' };
    await consume(limits(env, { db: spy }), buyer());
    await pool.query('UPDATE ' + ledger + ' SET caller_key=$1, client_key=$2', [previousCaller, previousClient]);
    expect(await limits(env).admit(buyer('buyer', 2))).toMatchObject({ reason: 'caller_rate' });
    expect(await limits(env).admit(buyer('other'))).toMatchObject({ reason: 'tier_rate' });
    const skew = limits(env, { now: () => Date.now() + 7 * 86_400_000 });
    expect(await skew.admit(buyer('other', 2))).toMatchObject({ status: 503, reason: 'store' });
    expect(await limits(env).admit(buyer('other'))).toMatchObject({ reason: 'tier_rate' });
    // Test the independent database check even if a replica had cached keys.
    const cached = { async getOrCreateSalt() { return Buffer.alloc(32); } };
    const wrongDay = limits(env, { now: () => Date.now() - 86_400_000, salts: cached });
    expect(await wrongDay.admit(buyer('other', 2))).toMatchObject({ status: 503, reason: 'clock' });
  });

  test('advisory lock contention and missing store fail closed', async () => {
    const gate = limits();
    await consume(gate, anon);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(72403119, 66)');
      expect(await gate.admit(anon)).toMatchObject({ status: 503, reason: 'store' });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect((await pool.query('SELECT * FROM ' + ledger)).rowCount).toBe(1);
    await pool.query('ALTER TABLE ' + ledger + ' RENAME TO renamed_ledger');
    try {
      expect(await gate.admit(anon)).toMatchObject({ status: 503, reason: 'store' });
    } finally {
      await pool.query('ALTER TABLE renamed_ledger RENAME TO ' + ledger);
    }
  });
});
