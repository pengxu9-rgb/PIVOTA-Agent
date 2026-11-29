'use strict';

/*
 * The reco-alternatives authority backfill does NO source lookup inside the request.
 *
 * THE DEFECT THIS PINS. enqueueRecoAlternativesAuthorityBackfill awaited the brand's source plan — two
 * authority-table queries and, with no official domain on file, up to 18 guessed `<brand>.com|.us` GETs,
 * one after another — for every brand in the group, BEFORE it read the cooldown. routes.js awaits the
 * enqueue, so a coverage miss on /v1/dupe/suggest or the chat reco lane held the shopper's response
 * through all of it; the 30-minute cooldown throttled nothing, and a brand whose plan failed was never
 * cooled down, so every request for it repeated the fetches.
 *
 * Every test here holds the resolver (or the DB) on a gate the test controls, so "returned before the
 * lookup" is falsifiable: on the old ordering `await enqueue(...)` cannot settle while the gate is shut.
 */

function openWorldRow(brand, name) {
  return {
    candidate_origin: 'open_world',
    grounding_status: 'unverified',
    metadata: { grounding_failure_class: 'coverage_miss' },
    product: { brand, name },
  };
}

function gate() {
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  return { opened, open };
}

/** Resolves `promise`, or rejects if it is still pending after `ms`: the request must not wait on a lookup. */
function settlesWithin(promise, ms = 1000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

describe('authority backfill: no source lookup inside the request', () => {
  let backfill;
  beforeEach(() => {
    jest.resetModules();
    backfill = require('../src/auroraBff/recoAlternativesAuthorityBackfill');
  });
  afterEach(async () => {
    backfill._internals.resetRecoAlternativesAuthorityBackfillStateForTest();
    jest.dontMock('../src/db');
  });

  test('the ledger comes back while the source plan is still unresolved', async () => {
    const g = gate();
    const resolverCalls = [];
    backfill._internals.setSourcePlanResolverForTest(async (args) => {
      resolverCalls.push(args.brand);
      await g.opened;
      return { ok: true, primaryDomain: 'https://zzbrandx.com', primaryRole: 'primary', fallbackDomains: [] };
    });
    const jobs = [];
    backfill._internals.setRunnerForTest(async (job) => { jobs.push(job); return { status: 'completed' }; });

    const ledger = await settlesWithin(backfill.enqueueRecoAlternativesAuthorityBackfill({
      alternatives: [openWorldRow('ZZ Brand X', 'Glow Serum')],
      market: 'US',
    }));

    expect(ledger).toMatchObject({ status: 'enqueued', pending: true, enqueued_brand_count: 1 });
    expect(ledger.brands[0]).toMatchObject({ brand: 'ZZ Brand X', status: 'enqueued' });
    expect(jobs).toEqual([]);

    g.open();
    await backfill._internals.flushRecoAlternativesAuthorityBackfillJobsForTest();
    expect(resolverCalls).toEqual(['ZZ Brand X']);
    // The plan resolved in the background reaches the job, and its domain lands in the history.
    expect(jobs).toHaveLength(1);
    expect(jobs[0].sourcePlan).toMatchObject({ primaryDomain: 'https://zzbrandx.com' });
    expect(backfill._internals.getHistoryForTest()).toEqual([
      expect.objectContaining({ brand: 'ZZ Brand X', status: 'completed', source_domain: 'https://zzbrandx.com' }),
    ]);
  });

  test('with the REAL resolver, the request makes no DB query and no guess fetch', async () => {
    const g = gate();
    const queries = [];
    jest.doMock('../src/db', () => ({
      getPool: () => ({}),
      query: async (sql) => { queries.push(sql); await g.opened; return { rows: [] }; },
    }));
    jest.resetModules();
    backfill = require('../src/auroraBff/recoAlternativesAuthorityBackfill');
    const fetched = [];
    backfill._internals.setSourceDiscoveryTransportForTest({
      axiosInstance: { get: async (url) => { fetched.push(url); throw Object.assign(new Error('no route'), { code: 'ENOTFOUND' }); } },
    });
    backfill._internals.setRunnerForTest(async () => ({ status: 'completed' }));

    const ledger = await settlesWithin(backfill.enqueueRecoAlternativesAuthorityBackfill({
      alternatives: [openWorldRow('ZZ Brand X', 'Glow Serum')],
      market: 'US',
    }));
    expect(ledger.status).toBe('enqueued');
    expect(queries).toEqual([]);
    expect(fetched).toEqual([]);

    g.open();
    await backfill._internals.flushRecoAlternativesAuthorityBackfillJobsForTest();
    // Positive control: the lookup DID run, in the background.
    expect(queries.length).toBeGreaterThan(0);
    expect(fetched.length).toBeGreaterThan(0);
    expect(backfill._internals.getHistoryForTest()).toEqual([
      expect.objectContaining({ brand: 'ZZ Brand X', status: 'skipped_no_domain_guess_match' }),
    ]);
  });

  test('the cooldown is checked before any lookup: a repeat request never reaches the resolver', async () => {
    let calls = 0;
    backfill._internals.setSourcePlanResolverForTest(async () => {
      calls += 1;
      return { ok: true, primaryDomain: 'https://zzbrandx.com', fallbackDomains: [] };
    });
    backfill._internals.setRunnerForTest(async () => ({ status: 'completed' }));
    const alternatives = [openWorldRow('ZZ Brand X', 'Glow Serum')];

    await backfill.enqueueRecoAlternativesAuthorityBackfill({ alternatives, market: 'US' });
    await backfill._internals.flushRecoAlternativesAuthorityBackfillJobsForTest();
    const again = await backfill.enqueueRecoAlternativesAuthorityBackfill({ alternatives, market: 'US' });
    await backfill._internals.flushRecoAlternativesAuthorityBackfillJobsForTest();

    expect(again).toMatchObject({ status: 'deduped', pending: false, enqueued_brand_count: 0 });
    expect(calls).toBe(1);
  });

  test('a brand whose plan FAILS is still cooled down, so it is not looked up again on every request', async () => {
    let calls = 0;
    backfill._internals.setSourcePlanResolverForTest(async () => {
      calls += 1;
      return { ok: false, reason: 'no_domain_guess_match' };
    });
    const jobs = [];
    backfill._internals.setRunnerForTest(async (job) => { jobs.push(job); return { status: 'completed' }; });
    const alternatives = [openWorldRow('ZZ Brand X', 'Glow Serum')];

    await backfill.enqueueRecoAlternativesAuthorityBackfill({ alternatives, market: 'US' });
    await backfill._internals.flushRecoAlternativesAuthorityBackfillJobsForTest();
    expect(backfill._internals.getHistoryForTest()).toEqual([
      expect.objectContaining({ brand: 'ZZ Brand X', status: 'skipped_no_domain_guess_match' }),
    ]);
    expect(jobs).toEqual([]);

    const again = await backfill.enqueueRecoAlternativesAuthorityBackfill({ alternatives, market: 'US' });
    expect(again.status).toBe('deduped');
    expect(calls).toBe(1);
  });

  test('a throw inside the job is contained: recorded, slot released, never an unhandled rejection', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      backfill._internals.setSourcePlanResolverForTest(async ({ brand }) => {
        if (brand === 'Alpha') throw new Error('resolver blew up');
        return { ok: true, primaryDomain: 'https://example.com', fallbackDomains: [] };
      });
      backfill._internals.setRunnerForTest(async () => { throw new Error('runner blew up'); });
      // The caller's logger throws as well: the job must still not reject.
      const logger = { warn() { throw new Error('logger blew up'); }, debug() {}, info() {} };

      await backfill.enqueueRecoAlternativesAuthorityBackfill({
        alternatives: [openWorldRow('Alpha', 'Alpha Serum'), openWorldRow('Bravo', 'Bravo Serum')],
        market: 'US',
        logger,
      });
      await backfill._internals.flushRecoAlternativesAuthorityBackfillJobsForTest();
      // Give a dropped rejection a turn of the loop to surface.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(unhandled).toEqual([]);
      expect(backfill._internals.getHistoryForTest()).toEqual(expect.arrayContaining([
        expect.objectContaining({ brand: 'Alpha', status: 'failed', error: 'resolver blew up' }),
        expect.objectContaining({ brand: 'Bravo', status: 'failed', error: 'runner blew up' }),
      ]));
      // In-flight slots were released: once the cooldown has passed, both brands can queue again.
      const later = Date.now() + 25 * 60 * 60 * 1000;
      for (const brand of ['Alpha', 'Bravo']) {
        expect(backfill._internals.canEnqueueJob(backfill._internals.buildBackfillJobKey({ brand, market: 'US' }), later)).toBe(true);
      }
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  test('a failed plan releases its in-flight slot', async () => {
    backfill._internals.setSourcePlanResolverForTest(async () => ({ ok: false, reason: 'no_domain_guess_match' }));
    await backfill.enqueueRecoAlternativesAuthorityBackfill({
      alternatives: [openWorldRow('ZZ Brand X', 'Glow Serum')],
      market: 'US',
    });
    await backfill._internals.flushRecoAlternativesAuthorityBackfillJobsForTest();
    const key = backfill._internals.buildBackfillJobKey({ brand: 'ZZ Brand X', market: 'US' });
    expect(backfill._internals.canEnqueueJob(key, Date.now())).toBe(false); // cooled down
    expect(backfill._internals.canEnqueueJob(key, Date.now() + 25 * 60 * 60 * 1000)).toBe(true); // not stuck in flight
  });

  test('concurrent requests cannot overshoot the cap: the job registers before the next request runs', async () => {
    const g = gate();
    backfill._internals.setSourcePlanResolverForTest(async () => {
      await g.opened;
      return { ok: true, primaryDomain: 'https://example.com', fallbackDomains: [] };
    });
    backfill._internals.setRunnerForTest(async () => ({ status: 'completed' }));

    // Six requests started together, one brand each, while every job is held shut.
    const ledgers = await Promise.all(['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot'].map((b) => (
      backfill.enqueueRecoAlternativesAuthorityBackfill({ alternatives: [openWorldRow(b, `${b} Serum`)], market: 'US' })
    )));

    const statuses = ledgers.map((l) => l.brands[0].status);
    expect(statuses.filter((s) => s === 'enqueued')).toHaveLength(4);
    expect(statuses.filter((s) => s === 'deferred_capacity')).toHaveLength(2);
    g.open();
    await backfill._internals.flushRecoAlternativesAuthorityBackfillJobsForTest();
  });

  test('jobs in flight are capped; a brand over the cap is deferred, not cooled down', async () => {
    const g = gate();
    const resolved = [];
    backfill._internals.setSourcePlanResolverForTest(async ({ brand }) => {
      await g.opened;
      resolved.push(brand);
      return { ok: true, primaryDomain: 'https://example.com', fallbackDomains: [] };
    });
    backfill._internals.setRunnerForTest(async () => ({ status: 'completed' }));

    // Four brands fill the default cap of 4 (and the default per-request brand limit of 4).
    const first = await backfill.enqueueRecoAlternativesAuthorityBackfill({
      alternatives: ['Alpha', 'Bravo', 'Charlie', 'Delta'].map((b) => openWorldRow(b, `${b} Serum`)),
      market: 'US',
    });
    expect(first.enqueued_brand_count).toBe(4);

    const over = await backfill.enqueueRecoAlternativesAuthorityBackfill({
      alternatives: [openWorldRow('Echo', 'Echo Serum')],
      market: 'US',
    });
    expect(over).toMatchObject({ status: 'deferred', pending: false, enqueued_brand_count: 0 });
    expect(over.brands[0]).toMatchObject({ brand: 'Echo', status: 'deferred_capacity' });

    g.open();
    await backfill._internals.flushRecoAlternativesAuthorityBackfillJobsForTest();
    expect(resolved.sort()).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);

    // Not cooled down: once capacity frees, the deferred brand queues normally.
    const later = await backfill.enqueueRecoAlternativesAuthorityBackfill({
      alternatives: [openWorldRow('Echo', 'Echo Serum')],
      market: 'US',
    });
    expect(later.status).toBe('enqueued');
    await backfill._internals.flushRecoAlternativesAuthorityBackfillJobsForTest();
    expect(resolved).toContain('Echo');
  });
});
