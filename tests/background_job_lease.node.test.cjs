'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  NAMESPACE,
  isBackgroundJobLeaseEnabled,
  computeLeaseTtlMs,
  createBackgroundJobLeaseRunner,
} = require('../src/services/backgroundJobLease');

function createFakeCommerceKvDb() {
  const rows = new Map();
  return {
    rows,
    async query(sql, params) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('INSERT INTO commerce_kv')) {
        const [ns, k, payloadJson, expSec, nowSec] = params;
        const mapKey = `${ns}::${k}`;
        const existing = rows.get(mapKey);
        if (existing && existing.expires_at_sec > nowSec) {
          return { rows: [] };
        }
        rows.set(mapKey, {
          v: JSON.parse(payloadJson),
          expires_at_sec: expSec,
        });
        return { rows: [{ k }] };
      }
      if (normalized.startsWith('DELETE FROM commerce_kv')) {
        const [ns, k, owner] = params;
        const mapKey = `${ns}::${k}`;
        const existing = rows.get(mapKey);
        if (existing && existing.v?.owner === owner) {
          rows.delete(mapKey);
          return { rows: [{ k }] };
        }
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${normalized}`);
    },
  };
}

test('flag off runs callback directly with zero DB touch', async () => {
  const runner = createBackgroundJobLeaseRunner({ instanceId: 'gw-a' });
  let ranCount = 0;
  const out = await runner.runWithBackgroundJobLease({
    jobKey: 'creator_catalog_auto_sync',
    intervalMs: 60_000,
    env: {},
    run: async () => {
      ranCount += 1;
    },
  });
  assert.equal(ranCount, 1);
  assert.deepEqual(out, { ran: true, leased: false });
  assert.equal(isBackgroundJobLeaseEnabled({}), false);
  assert.equal(isBackgroundJobLeaseEnabled({ GATEWAY_BACKGROUND_JOB_LEASE_ENABLED: 'true' }), true);
});

test('across two staggered replicas, only one runs per cooldown window until TTL expires', async () => {
  const db = createFakeCommerceKvDb();
  const replicaA = createBackgroundJobLeaseRunner({ instanceId: 'gw-replica-a' });
  const replicaB = createBackgroundJobLeaseRunner({ instanceId: 'gw-replica-b' });
  const env = { GATEWAY_BACKGROUND_JOB_LEASE_ENABLED: '1' };
  let nowMs = 1_700_000_000_000;
  const intervalMs = 360 * 60 * 1000; // 6h
  const expectedTtl = computeLeaseTtlMs(intervalMs);
  const runs = [];

  const first = await replicaA.runWithBackgroundJobLease({
    jobKey: 'creator_catalog_auto_sync',
    intervalMs,
    db,
    env,
    now: () => nowMs,
    run: async () => {
      runs.push('A1');
    },
  });
  assert.equal(first.ran, true);
  assert.equal(first.ttlMs, expectedTtl);

  // 15 seconds later Replica B's staggered timer fires -> skipped because cooldown lease is live
  nowMs += 15_000;
  const second = await replicaB.runWithBackgroundJobLease({
    jobKey: 'creator_catalog_auto_sync',
    intervalMs,
    db,
    env,
    now: () => nowMs,
    run: async () => {
      runs.push('B1');
    },
  });
  assert.deepEqual(second, { ran: false, skipped: 'lease_held' });
  assert.deepEqual(runs, ['A1']);

  // After cooldown TTL passes, Replica B acquires the expired lease cleanly
  nowMs += expectedTtl + 1_000;
  const third = await replicaB.runWithBackgroundJobLease({
    jobKey: 'creator_catalog_auto_sync',
    intervalMs,
    db,
    env,
    now: () => nowMs,
    run: async () => {
      runs.push('B2');
    },
  });
  assert.equal(third.ran, true);
  assert.deepEqual(runs, ['A1', 'B2']);
});

test('failed job releases its own lease early so another replica can retry, and pool_busy skips without DB query', async () => {
  const db = createFakeCommerceKvDb();
  const replicaA = createBackgroundJobLeaseRunner({ instanceId: 'gw-a' });
  const replicaB = createBackgroundJobLeaseRunner({ instanceId: 'gw-b' });
  const env = { GATEWAY_BACKGROUND_JOB_LEASE_ENABLED: 'on' };
  const nowMs = 1_700_000_000_000;

  await assert.rejects(
    () =>
      replicaA.runWithBackgroundJobLease({
        jobKey: 'pdp_identity_auto_resolve',
        intervalMs: 300_000,
        db,
        env,
        now: () => nowMs,
        run: async () => {
          assert.equal(db.rows.has(`${NAMESPACE}::pdp_identity_auto_resolve`), true);
          throw new Error('upstream_boom');
        },
      }),
    /upstream_boom/,
  );

  // Lease was deleted on error, so Replica B can retry immediately
  assert.equal(db.rows.has(`${NAMESPACE}::pdp_identity_auto_resolve`), false);
  let retried = false;
  const retry = await replicaB.runWithBackgroundJobLease({
    jobKey: 'pdp_identity_auto_resolve',
    intervalMs: 300_000,
    db,
    env,
    now: () => nowMs + 1000,
    run: async () => {
      retried = true;
    },
  });
  assert.equal(retry.ran, true);
  assert.equal(retried, true);

  // If DB pool has queued interactive waiters, skip immediately without issuing any SQL
  let dbQueried = false;
  const busy = await replicaA.runWithBackgroundJobLease({
    jobKey: 'another_job',
    intervalMs: 60_000,
    env,
    peekPool: () => ({ waitingCount: 2 }),
    db: {
      async query() {
        dbQueried = true;
        return { rows: [] };
      },
    },
    run: async () => {},
  });
  assert.deepEqual(busy, { ran: false, skipped: 'pool_busy' });
  assert.equal(dbQueried, false);
});
