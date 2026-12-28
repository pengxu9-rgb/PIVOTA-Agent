'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { Pool } = require('pg');
const { createUrlPilotReservations } = require('../../src/guardrails/urlPilotReservations');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const schema = 'pilot_' + randomBytes(8).toString('hex');
const ledger = schema + '.gateway_url_pilot_reservations';
const isolate = sql => sql.replaceAll('public.gateway_url_pilot_', schema + '.gateway_url_pilot_');
const settings = { agent: 'agent_url_o_0123456789abcdef', rpm: 5, concurrency: 3 };
const unavailable = { allowed: false, reason: 'unavailable' };

suite('URL pilot reservations on PostgreSQL', () => {
  const workers = [];
  const original = process.env;
  let admin;
  let migration;
  beforeAll(async () => {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
      throw new Error('URL pilot PostgreSQL tests require a local test database');
    }
    admin = new Pool({ connectionString: url, max: 3 });
    await admin.query('CREATE SCHEMA ' + schema);
    migration = isolate(fs.readFileSync(path.join(__dirname,
      '../../src/db/migrations/067_gateway_url_pilot_reservations.sql'), 'utf8'));
    await admin.query(migration);
    await admin.query(migration);
    process.env = { ...process.env, DATABASE_URL: url, DB_POOL_MAX: '2' };
    for (let i = 0; i < 20; i++) {
      // A real gateway pool and cold driver per contender. Only the schema
      // qualifier changes, so the ledger is isolated from every other test.
      jest.isolateModules(() => {
        const driver = require('../../src/db');
        const db = {
          peekPool: driver.peekPool, getPool: driver.getPool,
          queryWithBudget: (sql, params, options) => driver.queryWithBudget(isolate(sql), params, options),
        };
        workers.push({ db, driver, ...createUrlPilotReservations({ db, log: null }) });
      });
    }
  });

  afterAll(async () => {
    await Promise.all(workers.map(w => w.driver.closePool()));
    process.env = original;
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await admin.end();
    }
  });
  beforeEach(async () => { await admin.query('TRUNCATE ' + ledger); });

  async function race(config, expected, reason) {
    const durations = [];
    const attempts = await Promise.all(workers.map(async worker => {
      const start = performance.now();
      const result = await worker.reserve(config);
      durations.push(performance.now() - start);
      return result;
    }));
    const grants = attempts.filter(r => r.allowed);
    expect(grants).toHaveLength(expected);
    expect(attempts.filter(r => !r.allowed && r.reason === reason)).toHaveLength(workers.length - expected);
    expect(new Set(grants.map(g => g.reservationId)).size).toBe(expected);
    durations.sort((a,b) => a-b);
    console.info('URL pilot PostgreSQL local sample (20 calls)', {
      reason, p50_ms: Math.ceil(durations[9]), p95_ms: Math.ceil(durations[18]), max_ms: Math.ceil(durations[19]),
    });
    return grants;
  }

  test('twenty cold gateways admit only three simultaneous calls, then five per rolling minute', async () => {
    expect((await admin.query('SELECT relpersistence FROM pg_class WHERE oid=$1::regclass', [ledger]))
      .rows[0].relpersistence).toBe('p');
    expect(workers.every(w => !w.db.peekPool())).toBe(true);
    const first = await race(settings, 3, 'concurrency');
    expect(await Promise.all(first.map(g => g.release()))).toEqual([true, true, true]);
    // Two more slots of minute budget left. With two active and a cap of
    // three, all other contenders must observe the exhausted minute budget.
    const next = await race(settings, 2, 'rate');
    expect(await Promise.all(next.map(g => g.release()))).toEqual([true, true]);
    const rows = (await admin.query('SELECT * FROM ' + ledger)).rows;
    expect(rows).toHaveLength(5);
    expect(rows.every(r => r.released_at && r.agent_key.length === 32)).toBe(true);
    expect(await workers[0].reserve({ ...settings, agent: 'agent_url_d_0123456789abcdef' })).toMatchObject({ allowed: true });
  });

  test('in-flight work survives age, restarts and cap changes until an exact completion', async () => {
    const cfg = { ...settings, concurrency: 1 };
    const slot = await workers[0].reserve(cfg);
    expect(slot.allowed).toBe(true);
    await workers[0].driver.closePool();
    await admin.query("UPDATE " + ledger + " SET admitted_at=clock_timestamp()-interval '2 days'");
    expect(await workers[1].reserve(cfg)).toMatchObject({ allowed: false, reason: 'concurrency' });
    expect(await workers[1].reserve({ ...cfg, concurrency: 2 })).toMatchObject(unavailable);
    expect(await workers[1].reserve({ ...cfg, rpm: 600 })).toMatchObject(unavailable);
    expect(await slot.release()).toBe(true);
    expect(await slot.release()).toBe(true);
    const fresh = await workers[1].reserve(settings);
    expect(fresh.allowed).toBe(true);
    expect(await fresh.release()).toBe(true);
    expect(await workers[1].reserve(cfg)).toMatchObject(unavailable);
    await admin.query("UPDATE " + ledger + " SET admitted_at=clock_timestamp()-interval '61 seconds'");
    expect(await workers[1].reserve(cfg)).toMatchObject({ allowed: true });
  });

  test('one uncertain commit holds its slot across pools and cleanup is bounded to completed calls', async () => {
    const cfg = { ...settings, concurrency: 1 };
    const db = workers[0].db;
    const lost = createUrlPilotReservations({
      db: { ...db, async queryWithBudget(...args) {
        await db.queryWithBudget(...args);
        throw new Error('lost acknowledgement');
      } }, log: null,
    });
    expect(await lost.reserve(cfg)).toMatchObject(unavailable);
    await admin.query("UPDATE " + ledger + " SET admitted_at=clock_timestamp()-interval '1 day'");
    await admin.query('INSERT INTO ' + ledger + ' (reservation_id, agent_key, admitted_at, released_at, rpm, concurrency) ' +
      "SELECT gen_random_uuid(), agent_key, admitted_at, clock_timestamp(), rpm, concurrency FROM " +
      ledger + ' CROSS JOIN generate_series(1, 64)');
    expect(await workers[1].reserve({ ...settings, agent: 'agent_url_d_0123456789abcdef' })).toMatchObject({ allowed: true });
    expect((await admin.query('SELECT count(*)::int AS n FROM ' + ledger + ' WHERE released_at IS NOT NULL'))
      .rows[0].n).toBe(32);
    expect(await workers[1].reserve(cfg)).toMatchObject({ allowed: false, reason: 'concurrency' });
  });

  test('no speculative completion on pool exhaustion or late acquisition after its deadline', async () => {
    const cfg = { ...settings, concurrency: 1 };
    const active = await workers[0].reserve(cfg);
    expect(active.allowed).toBe(true);
    const pool = workers[0].driver.getPool();
    const held = [];
    try {
      held.push(await pool.connect());
      // One free connection is reserved for completions or unrelated work.
      expect(await workers[0].reserve(cfg)).toMatchObject(unavailable);
      held.push(await pool.connect());
      expect(await active.release()).toBe(false);
    } finally {
      held.forEach(client => client.release());
    }
    // A late checkout must only hand the client back. It cannot run the
    // timed-out UPDATE after the handler has already recorded uncertainty.
    await pool.query('SELECT 1');
    expect(await active.release()).toBe(false);
    expect(await workers[1].reserve(cfg)).toMatchObject({ allowed: false, reason: 'concurrency' });
    expect((await admin.query('SELECT released_at FROM ' + ledger)).rows).toEqual([{ released_at: null }]);
  });

  test('completion requires both the private receipt and its own agent, even during operator recovery', async () => {
    const cfg = { ...settings, concurrency: 1 };
    const slot = await workers[0].reserve(cfg);
    expect(slot.allowed).toBe(true);
    const { rows } = await admin.query('SELECT agent_key FROM ' + ledger);
    const command = isolate("CALL public.gateway_url_pilot_reserve_v1('release',$1,$2,5,1,NULL,NULL)");
    const wrongKey = Buffer.from(rows[0].agent_key);
    wrongKey[0] ^= 1;
    const wrong = await admin.query(command, [slot.reservationId, wrongKey]);
    expect(wrong.rows[0].decision).toBe('unconfirmed');
    expect(await workers[1].reserve(cfg)).toMatchObject({ allowed: false, reason: 'concurrency' });
    const recovered = await admin.query(command, [slot.reservationId, rows[0].agent_key]);
    expect(recovered.rows[0].decision).toBe('released');
    expect(await workers[1].reserve(cfg)).toMatchObject({ allowed: true });
    expect(await slot.release()).toBe(false);
    expect(await workers[2].reserve(cfg)).toMatchObject({ allowed: false, reason: 'concurrency' });
  });

  test('a blocked advisory lock or an ambient transaction cannot grant an uncommitted reservation', async () => {
    const client = await admin.connect();
    let captured;
    const db = { peekPool: () => null, queryWithBudget: async (sql, params) => {
      captured = params;
      return client.query(isolate(sql), params);
    } };
    try {
      await client.query('BEGIN');
      expect(await createUrlPilotReservations({ db, log: null }).reserve(settings)).toMatchObject(unavailable);
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(72403167,hashtext(encode($1::bytea,'hex')))", [captured[2]]);
      expect(await workers[1].reserve(settings)).toMatchObject(unavailable);
      expect((await admin.query('SELECT * FROM ' + ledger)).rowCount).toBe(0);
      expect(await workers[1].reserve({ ...settings, agent: 'agent_url_d_0123456789abcdef' })).toMatchObject({ allowed: true });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  test('missing, role-filtered or unlogged ledgers always stop dispatch', async () => {
    try {
      await admin.query('ALTER TABLE ' + ledger + ' ENABLE ROW LEVEL SECURITY');
      expect(await workers[0].reserve(settings)).toMatchObject(unavailable);
      await admin.query('ALTER TABLE ' + ledger + ' DISABLE ROW LEVEL SECURITY');
      await admin.query('ALTER TABLE ' + ledger + ' SET UNLOGGED');
      expect(await workers[0].reserve(settings)).toMatchObject(unavailable);
      await admin.query('DROP TABLE ' + ledger);
      expect(await workers[0].reserve(settings)).toMatchObject(unavailable);
    } finally {
      await admin.query(migration);
    }
  });
});

suite('URL pilot reservation recovery (migration 068) on PostgreSQL', () => {
  const recoverySchema = 'pilot_rec_' + randomBytes(8).toString('hex');
  const recoveryLedger = recoverySchema + '.gateway_url_pilot_reservations';
  const isolateRec = sql => sql.replaceAll('public.gateway_url_pilot_', recoverySchema + '.gateway_url_pilot_');
  const cfg = { agent: 'agent_url_o_0123456789abcdef', rpm: 5, concurrency: 1 };
  let admin;
  let db;

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
      throw new Error('URL pilot PostgreSQL tests require a local test database');
    }
    admin = new Pool({ connectionString: url, max: 3 });
    await admin.query('CREATE SCHEMA ' + recoverySchema);
    const mig067 = isolateRec(fs.readFileSync(path.join(__dirname,
      '../../src/db/migrations/067_gateway_url_pilot_reservations.sql'), 'utf8'));
    const mig068 = isolateRec(fs.readFileSync(path.join(__dirname,
      '../../src/db/migrations/068_gateway_url_pilot_reservation_recovery.sql'), 'utf8'));
    await admin.query(mig067);
    await admin.query(mig068);
    await admin.query(mig068);
    db = {
      peekPool: () => null,
      queryWithBudget: (sql, params) => admin.query(isolateRec(sql), params),
    };
  });

  afterAll(async () => {
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS ' + recoverySchema + ' CASCADE');
      await admin.end();
    }
  });

  beforeEach(async () => { await admin.query('TRUNCATE ' + recoveryLedger); });

  test('read_only leases expire only when opt-in TTL is enabled and past threshold; write and legacy v1 rows never auto-expire', async () => {
    const events = [];
    const log = { warn: e => events.push(e) };
    const defaultClient = createUrlPilotReservations({ db, log, env: {} });
    const ttlClient = createUrlPilotReservations({ db, log, env: { MCP_URL_PILOT_READ_LEASE_TTL_SECONDS: '600' } });

    // Legacy v1 reservation defaults to unknown and survives age even when TTL client runs.
    const legacy = await defaultClient.reserve({ ...cfg, operationKind: 'read_only' });
    expect(legacy.allowed).toBe(true);
    await admin.query('UPDATE ' + recoveryLedger + " SET admitted_at=clock_timestamp()-interval '2 days'");
    expect((await admin.query('SELECT operation_kind FROM ' + recoveryLedger + ' WHERE reservation_id=$1', [legacy.reservationId]))
      .rows[0].operation_kind).toBe('unknown');
    expect(await ttlClient.reserve({ ...cfg, operationKind: 'read_only' })).toMatchObject({ allowed: false, reason: 'concurrency' });
    expect(await legacy.release()).toBe(true);

    // Write reservation never auto-expires even after 2 days.
    await admin.query('TRUNCATE ' + recoveryLedger);
    const writeSlot = await ttlClient.reserve({ ...cfg, operationKind: 'write' });
    expect(writeSlot.allowed).toBe(true);
    await admin.query('UPDATE ' + recoveryLedger + " SET admitted_at=clock_timestamp()-interval '2 days'");
    expect(await ttlClient.reserve({ ...cfg, operationKind: 'read_only' })).toMatchObject({ allowed: false, reason: 'concurrency' });
    expect(await writeSlot.release()).toBe(true);
    expect((await admin.query('SELECT released_reason FROM ' + recoveryLedger + ' WHERE reservation_id=$1', [writeSlot.reservationId]))
      .rows[0].released_reason).toBe('completed');

    // read_only reservation below TTL holds; past TTL expires with audit row and log, and late release returns unconfirmed.
    await admin.query('TRUNCATE ' + recoveryLedger);
    const readSlot = await ttlClient.reserve({ ...cfg, operationKind: 'read_only' });
    expect(readSlot.allowed).toBe(true);
    await admin.query('UPDATE ' + recoveryLedger + " SET admitted_at=clock_timestamp()-interval '595 seconds'");
    expect(await ttlClient.reserve({ ...cfg, operationKind: 'write' })).toMatchObject({ allowed: false, reason: 'concurrency' });
    await admin.query('UPDATE ' + recoveryLedger + " SET admitted_at=clock_timestamp()-interval '605 seconds'");
    // Default-off client still refuses to auto-expire.
    expect(await defaultClient.reserve({ ...cfg, operationKind: 'read_only' })).toMatchObject({ allowed: false, reason: 'concurrency' });
    // Mismatched limits fail closed before expiring the stale read_only row.
    expect(await ttlClient.reserve({ ...cfg, concurrency: 2, operationKind: 'read_only' })).toMatchObject(unavailable);
    expect((await admin.query('SELECT released_at FROM ' + recoveryLedger + ' WHERE reservation_id=$1', [readSlot.reservationId]))
      .rows[0].released_at).toBeNull();
    // Matching TTL reserve expires the stale read_only row, preserves it for audit and logs the expiry.
    const next = await ttlClient.reserve({ ...cfg, operationKind: 'write' });
    expect(next.allowed).toBe(true);
    const expiredRow = (await admin.query('SELECT released_at, released_reason FROM ' + recoveryLedger + ' WHERE reservation_id=$1', [readSlot.reservationId])).rows[0];
    expect(expiredRow.released_at).not.toBeNull();
    expect(expiredRow.released_reason).toBe('read_ttl_expired');
    expect(events.some(e => e.event === 'url_pilot_reservation_expired' && e.reservation_id === readSlot.reservationId)).toBe(true);
    expect(await readSlot.release()).toBe(false);
    expect((await admin.query('SELECT released_reason FROM ' + recoveryLedger + ' WHERE reservation_id=$1', [readSlot.reservationId]))
      .rows[0].released_reason).toBe('read_ttl_expired');
    expect(await next.release()).toBe(true);
  });

  test('audit rows survive 60s cleanup for 24h while inspectStale, sweepReadExpired and operatorRelease enforce safety bounds', async () => {
    const ttlClient = createUrlPilotReservations({ db, log: null, env: { MCP_URL_PILOT_READ_LEASE_TTL_SECONDS: '600' } });
    const otherCfg = { agent: 'agent_url_d_0123456789abcdef', rpm: 5, concurrency: 1 };
    const staleRead = await ttlClient.reserve({ ...cfg, operationKind: 'read_only' });
    const staleWrite = await ttlClient.reserve({ ...otherCfg, operationKind: 'write' });
    await admin.query('UPDATE ' + recoveryLedger + " SET admitted_at=clock_timestamp()-interval '700 seconds'");

    const inspected = await ttlClient.inspectStale({ staleAfterSeconds: 600, limit: 10 });
    expect(inspected.ok).toBe(true);
    expect(inspected.rows).toHaveLength(2);
    const readRow = inspected.rows.find(r => r.reservation_id === staleRead.reservationId);
    const writeRow = inspected.rows.find(r => r.reservation_id === staleWrite.reservationId);
    expect(readRow.operation_kind).toBe('read_only');
    expect(writeRow.operation_kind).toBe('write');

    // Sweep touches only stale read_only rows for the named agent key.
    expect(await ttlClient.sweepReadExpired({ agentKey: writeRow.agent_key_hex, staleAfterSeconds: 600 }))
      .toMatchObject({ ok: true, decision: 'none', expiredIds: [] });
    expect(await ttlClient.sweepReadExpired({ agentKey: readRow.agent_key_hex, staleAfterSeconds: 600 }))
      .toMatchObject({ ok: true, decision: 'swept', expiredIds: [staleRead.reservationId] });

    // Audit row is retained across cleanup for 24h, then eligible for bounded cleanup.
    await admin.query('UPDATE ' + recoveryLedger + " SET released_at=clock_timestamp()-interval '2 hours' WHERE reservation_id=$1", [staleRead.reservationId]);
    const replacement = await ttlClient.reserve({ ...cfg, operationKind: 'read_only' });
    expect(replacement.allowed).toBe(true);
    expect((await admin.query('SELECT count(*)::int AS n FROM ' + recoveryLedger + ' WHERE reservation_id=$1', [staleRead.reservationId]))
      .rows[0].n).toBe(1);
    expect(await replacement.release()).toBe(true);
    await admin.query('UPDATE ' + recoveryLedger + " SET released_at=clock_timestamp()-interval '25 hours' WHERE reservation_id=$1", [staleRead.reservationId]);
    const afterRetention = await ttlClient.reserve({ ...cfg, operationKind: 'read_only' });
    expect(afterRetention.allowed).toBe(true);
    expect((await admin.query('SELECT count(*)::int AS n FROM ' + recoveryLedger + ' WHERE reservation_id=$1', [staleRead.reservationId]))
      .rows[0].n).toBe(0);
    expect(await afterRetention.release()).toBe(true);

    // Operator recovery requires exact key, limits and confirmation.
    expect(await ttlClient.operatorRelease({
      reservationId: staleWrite.reservationId, agentKey: readRow.agent_key_hex, rpm: 5, concurrency: 1, evidenceConfirmed: true,
    })).toMatchObject({ ok: false, decision: 'unconfirmed' });
    expect(await ttlClient.operatorRelease({
      reservationId: staleWrite.reservationId, agentKey: writeRow.agent_key_hex, rpm: 5, concurrency: 1, evidenceConfirmed: true,
    })).toMatchObject({ ok: true, decision: 'released' });
    expect((await admin.query('SELECT released_reason FROM ' + recoveryLedger + ' WHERE reservation_id=$1', [staleWrite.reservationId]))
      .rows[0].released_reason).toBe('operator_recovered');
    expect(await staleWrite.release()).toBe(false);

    // Procedure rejects sub-floor TTLs and invalid arguments.
    const invalidCall = isolateRec("CALL public.gateway_url_pilot_reserve_v2('reserve',$1,$2,5,1,'read_only',599,NULL,NULL,NULL)");
    await expect(admin.query(invalidCall, [staleWrite.reservationId, Buffer.from(writeRow.agent_key_hex, 'hex')])).rejects.toThrow();
  });

  test('mixed v1/v2 fleet preserves v2-recovered and TTL-expired audit rows for 24h during v1 admissions', async () => {
    const v1Client = createUrlPilotReservations({ db, log: null, env: {} });
    const v2Client = createUrlPilotReservations({ db, log: null, env: { MCP_URL_PILOT_READ_LEASE_TTL_SECONDS: '600' } });
    const otherCfg = { agent: 'agent_url_d_0123456789abcdef', rpm: 5, concurrency: 1 };

    const readSlot = await v2Client.reserve({ ...cfg, operationKind: 'read_only' });
    const writeSlot = await v2Client.reserve({ ...otherCfg, operationKind: 'write' });
    expect(readSlot.allowed && writeSlot.allowed).toBe(true);

    await admin.query('UPDATE ' + recoveryLedger + " SET admitted_at=clock_timestamp()-interval '700 seconds'");
    const stale = await v2Client.inspectStale({ staleAfterSeconds: 600, limit: 10 });
    const readMeta = stale.rows.find(r => r.reservation_id === readSlot.reservationId);
    const writeMeta = stale.rows.find(r => r.reservation_id === writeSlot.reservationId);

    // Recover via v2 (sweep_read_expired + operator_release).
    expect((await v2Client.sweepReadExpired({ agentKey: readMeta.agent_key_hex, staleAfterSeconds: 600 })).decision).toBe('swept');
    expect((await v2Client.operatorRelease({
      reservationId: writeSlot.reservationId, agentKey: writeMeta.agent_key_hex, rpm: 5, concurrency: 1, evidenceConfirmed: true,
    })).decision).toBe('released');

    // Subsequent v1 admissions (both at <2h and <23h) must NOT delete either audit row.
    await admin.query('UPDATE ' + recoveryLedger + " SET released_at=clock_timestamp()-interval '23 hours'");
    const v1ReadNext = await v1Client.reserve({ ...cfg, operationKind: 'read_only' });
    const v1WriteNext = await v1Client.reserve({ ...otherCfg, operationKind: 'write' });
    expect(v1ReadNext.allowed && v1WriteNext.allowed).toBe(true);
    expect(await v1ReadNext.release()).toBe(true);
    expect(await v1WriteNext.release()).toBe(true);

    const retained = await admin.query(
      'SELECT reservation_id, released_reason FROM ' + recoveryLedger + ' WHERE reservation_id = ANY($1::uuid[])',
      [[readSlot.reservationId, writeSlot.reservationId]],
    );
    expect(retained.rows).toHaveLength(2);

    // Once past 24 hours, a v1 admission cleans up the expired audit rows.
    await admin.query('UPDATE ' + recoveryLedger + " SET admitted_at=clock_timestamp()-interval '26 hours', released_at=clock_timestamp()-interval '25 hours' WHERE reservation_id = ANY($1::uuid[])",
      [[readSlot.reservationId, writeSlot.reservationId]]);
    const v1Cleanup = await v1Client.reserve(cfg);
    expect(v1Cleanup.allowed).toBe(true);
    expect(await v1Cleanup.release()).toBe(true);
    const after25h = await admin.query(
      'SELECT count(*)::int AS n FROM ' + recoveryLedger + ' WHERE reservation_id = ANY($1::uuid[])',
      [[readSlot.reservationId, writeSlot.reservationId]],
    );
    expect(after25h.rows[0].n).toBe(0);
  });
});
