'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readTiming, recordTiming } = require('../src/services/catalogReadTiming');

test('only known, bounded and anonymous database timings reach the completion log', () => {
  const logs = [];
  const logger = { info: item => logs.push(item) };
  for (const metadata of [null, {}, { products: [{ external_seed_timeout_phase: 'pool' }] },
    { route_health: { external_seed_timeout_phase: 'secret', external_seed_timing_ms: {
      private: 100, setup: 'text', page_sql: -2, title_sql: 3.14, expansion: 60001 } } }]) {
    recordTiming(metadata, logger);
  }
  assert.deepEqual(logs, []);
  const primary = { external_seed_timeout_phase: 'page_sql', external_seed_timing_ms: { pool: 0, page_sql: 128 } };
  const secondary = { external_seed_expansion_skipped_equivalent: true, external_seed_timing_ms: { title_match: 9 } };
  const metadata = { query: 'private', route_health: { ...primary,
    external_seed_secondary: { ...secondary, buyer: 'private' } } };
  assert.deepEqual(readTiming(metadata), primary);
  recordTiming(metadata, logger);
  assert.deepEqual(logs, [{ event: 'catalog_read_timing', primary, secondary }]);
  recordTiming(metadata, { info() { throw new Error('log unavailable'); } });
});
