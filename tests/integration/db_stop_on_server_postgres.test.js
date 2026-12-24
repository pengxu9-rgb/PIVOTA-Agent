'use strict';

// queryWithBudget({ stopOnServer: true }) (src/db/index.js) on a real server, with client_connection_check_interval off: giving up
// ends the statement there too, and the connection serves the next caller. A small pool under many slow reads is free again when
// their time is over.

const { Client } = require('pg');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(url ? describe : describe.skip)('a budgeted query that the server stops, on real PostgreSQL', () => {
  const KEYS = ['DATABASE_URL', 'DB_POOL_MAX', 'DB_LANE_DEADLINES_ENABLED', 'DB_CLIENT_CONNECTION_CHECK_INTERVAL_MS', 'DB_STATEMENT_TIMEOUT_MS'];
  let before, monitor, db, app;

  beforeAll(async () => { monitor = new Client({ connectionString: url }); await monitor.connect(); });
  afterAll(async () => { await monitor?.end(); });
  beforeEach(() => {
    jest.resetModules();
    before = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    for (const key of KEYS) delete process.env[key];
    app = `stop_on_server_${process.pid}_${Date.now()}`;
    const own = new URL(url);
    own.searchParams.set('application_name', app);
    process.env.DATABASE_URL = own.toString();
  });
  afterEach(async () => {
    await db?.closePool();
    db = null;
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    jest.resetModules();
  });
  const load = (max) => { process.env.DB_POOL_MAX = String(max); db = require('../../src/db'); return db; };
  const running = async () => (await monitor.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND state <> 'idle'", [app])).rows[0].n;
  const freeAgain = async () => { for (let i = 0; i < 100 && (await running()); i += 1) await sleep(50); return running(); };
  const failed = (promise) => promise.then(() => null, (err) => err);
  const session = async () => (await db.query("SELECT pg_backend_pid() AS pid, current_setting('statement_timeout') AS timeout, 1 AS ok")).rows[0];

  test('the statement ends on the server, and its connection serves the next caller as before', async () => {
    load(1);
    const first = await session();
    const startedAt = Date.now();
    const err = await failed(db.queryWithBudget('SELECT pg_sleep(20)', [], { timeoutMs: 300, stopOnServer: true }));
    expect(err.code).toBe('57014');
    expect(await freeAgain()).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(5000);
    // The same connection, and the pool's own limit is back.
    expect(await session()).toEqual(first);
    expect(first.timeout).toBe('30s');
  });

  test('a read in time gives its rows, a wrong statement its error, and both give the connection back', async () => {
    load(1);
    const first = await session();
    const { rows } = await db.queryWithBudget('SELECT $1::int + 1 AS n', [41], { timeoutMs: 5000, stopOnServer: true });
    expect(rows).toEqual([{ n: 42 }]);
    expect((await failed(db.queryWithBudget('SELECT nothing_here', [], { timeoutMs: 5000, stopOnServer: true }))).code).toBe('42703');
    expect(await session()).toEqual(first);
  });

  test('a connection that does not answer when it is given back is replaced', async () => {
    load(1);
    const first = await session();
    const query = require('pg').Client.prototype.query;
    let silent = 0;
    const spy = jest.spyOn(require('pg').Client.prototype, 'query').mockImplementation(function (text, ...rest) {
      if (text !== 'COMMIT') return query.call(this, text, ...rest);
      silent += 1;
      return new Promise(() => {});
    });
    const startedAt = Date.now();
    const { rows } = await db.queryWithBudget('SELECT 7 AS n', [], { timeoutMs: 5000, stopOnServer: true });
    expect(rows).toEqual([{ n: 7 }]);
    const next = await session();
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect([silent, next.ok, next.pid === first.pid]).toEqual([1, 1, false]);
    expect(await freeAgain()).toBe(0);
    spy.mockRestore();
  });

  test('a caller whose time is over before a connection is free sends nothing', async () => {
    load(2);
    const sent = jest.spyOn(require('pg').Client.prototype, 'query');
    const sentWith = (word) => sent.mock.calls.filter(([text]) => String(text?.text ?? text).includes(word)).length;
    // Both connections wait for a lock that this test holds.
    await monitor.query('SELECT pg_advisory_lock(941941)');
    const held = [1, 2].map(() => db.query('SELECT pg_advisory_xact_lock(941941)'));
    try {
      for (let i = 0; i < 100 && (await running()) < 2; i += 1) await sleep(50);
      const late = await Promise.all(Array.from({ length: 10 }, () => failed(db.queryWithBudget('SELECT 1 AS too_late', [], { timeoutMs: 200, stopOnServer: true }))));
      expect(late.filter((err) => /^DB_BUDGET_/.test(err?.code))).toHaveLength(10);
    } finally { await monitor.query('SELECT pg_advisory_unlock(941941)'); }
    await Promise.all(held);
    expect((await session()).ok).toBe(1);
    expect(sentWith('pg_advisory_xact_lock')).toBe(2);
    expect([sentWith('too_late'), sentWith('BEGIN')]).toEqual([0, 0]);
    sent.mockRestore();
  });

  test('many slow reads on a small pool: all connections are free again when their time is over', async () => {
    load(3);
    const startedAt = Date.now();
    const slow = Array.from({ length: 20 }, () => failed(db.queryWithBudget('SELECT pg_sleep(20)', [], { timeoutMs: 1000, stopOnServer: true })));
    // Another caller, who has no limit, is served once their time is over.
    const other = session().then((row) => ({ row, ms: Date.now() - startedAt }));
    const codes = (await Promise.all(slow)).map((err) => err?.code);
    expect(codes.filter((code) => code === '57014' || /^DB_BUDGET_/.test(code))).toHaveLength(20);
    expect(await freeAgain()).toBe(0);
    expect((await other).row.ok).toBe(1);
    expect((await other).ms).toBeLessThan(8000);
    expect(Date.now() - startedAt).toBeLessThan(8000);
  });
});
