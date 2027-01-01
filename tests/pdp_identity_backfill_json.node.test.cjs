'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { _internals: { stringifyPostgresJsonb }, backfillPdpIdentityGraph } = require('../src/services/pdpIdentityGraph');

test('Postgres JSONB preserves valid pairs and literal escapes, repairs isolated surrogates in keys and values', () => {
  const escape = String.raw`\u00\u000000`;
  const obj = { '🌹\ud800': ['\udfff', { nested: new String('a\0b\ud800🌹\udfff') }, escape, String.raw`\u0000`, '終'] };
  const text = stringifyPostgresJsonb(obj);
  assert.deepEqual(JSON.parse(text), { '🌹�': ['�', { nested: 'ab�🌹�' }, escape, String.raw`\u0000`, '終'] });
  assert.equal(stringifyPostgresJsonb(JSON.parse(text)), text);
  assert.throws(() => stringifyPostgresJsonb({ nested: { 'a\u0000': 1, a: 2 } }), { code: 'PDP_IDENTITY_JSON_KEY_COLLISION' });
});

function fixture(failCode) {
  const commands = [];
  const rows = ['A', 'B'].map(name => ({
    id: name, external_product_id: 'external_' + name, market: 'US', domain: 'example.com',
    title: 'Daily Serum ' + name, seed_data: { brand: 'Example', title: 'Daily Serum ' + name, note: '🌹\ud800' },
    destination_url: 'https://example.com/products/' + name, catalog_merchant_id: 'merch_obs_example',
  }));
  return { commands, options: {
    onlyUncovered: true,
    queryFn: async sql => ({ rows: sql.includes('FROM external_product_seeds e') ? rows : [] }),
    withClientFn: async fn => fn({ query: async (sql, args) => {
      if (/INSERT INTO pdp_identity_listing/.test(sql)) {
        commands.push('listing');
        for (const i of [12,13,14,15,16,17,24]) {
          assert.doesNotMatch(args[i], /\\ud[89a-f][0-9a-f]{2}/i);
          JSON.parse(args[i]);
        }
        if (failCode && commands.filter(v => v === 'listing').length === 2) {
          throw Object.assign(new Error('private source payload'), { code: failCode });
        }
      } else commands.push(sql.trim());
      return { rows: [] };
    } }),
  } };
}

test('uncovered backfill commits both listings together and dry run never writes', async () => {
  const { commands, options } = fixture();
  await backfillPdpIdentityGraph({ ...options, dryRun: true });
  assert.deepEqual(commands, []);
  const result = await backfillPdpIdentityGraph(options);
  assert.equal(result.written_rows, 2);
  assert.equal(commands[0], 'BEGIN');
  assert.equal(commands.at(-1), 'COMMIT');
});

test('residual JSON failures report a safe ordinal and roll back, other SQL errors propagate', async () => {
  for (const code of ['22P02', '22P05', '57014']) {
    const { commands, options } = fixture(code);
    await assert.rejects(backfillPdpIdentityGraph(options), err => {
      assert.equal(err.code, code);
      if (code === '57014') assert.equal(err.message, 'private source payload');
      else {
        assert.match(err.message, /listing row 2/);
        assert.doesNotMatch(err.message, /private/);
      }
      return true;
    });
    assert.equal(commands.at(-1), 'ROLLBACK');
    assert.ok(!commands.includes('COMMIT'));
  }
});
