'use strict';

// Mirrored in pivota-backend/tests/fixtures/mcp_purchase_clients.json.
const test = require('node:test');
const assert = require('node:assert/strict');
const { purchaseBindings } = require('../src/services/mcpPurchaseClients');
const cases = require('./fixtures/mcp_purchase_clients.json');

for (const [name, rows, valid] of cases) {
  test('purchase client registry contract: ' + name, () => {
    const expected = new Map([['mcpc_chatgpt', { agentId: 'agent_chatgpt', slot: null }]]);
    if (valid) for (const [client, agentId, slot] of rows) expected.set(client, { agentId, slot });
    assert.deepEqual(purchaseBindings({
      MCP_PURCHASE_CLIENT_ID: 'mcpc_chatgpt',
      MCP_PURCHASE_AGENT_ID: 'agent_chatgpt',
      MCP_PURCHASE_CLIENTS_JSON: typeof rows === 'string' ? rows : JSON.stringify(rows),
    }), expected);
  });
}

test('trimmed legacy IDs remain reserved and supplemental IDs remain exact', () => {
  const env = { MCP_PURCHASE_CLIENT_ID: 'mcpc_chatgpt\n', MCP_PURCHASE_AGENT_ID: 'agent_chatgpt\n' };
  const expected = new Map([['mcpc_chatgpt', { agentId: 'agent_chatgpt', slot: null }]]);
  for (const row of [['mcpc_chatgpt', 'other', 'X'], ['other', 'agent_chatgpt', 'X'],
    ['other\n', 'agent_other', 'X'], ['other', 'agent_other\n', 'X']]) {
    assert.deepEqual(purchaseBindings({ ...env, MCP_PURCHASE_CLIENTS_JSON: JSON.stringify([row]) }), expected);
  }
});

test('purchase client registry size boundaries', () => {
  const client = 'c'.repeat(128), agent = 'a'.repeat(128), slot = 'S'.repeat(32);
  const rows = [[client, agent, slot], ...Array.from({ length: 63 }, (_, i) => ['c' + i, 'a' + i, 'S' + i])];
  const parse = raw => purchaseBindings({ MCP_PURCHASE_CLIENTS_JSON: raw });
  const exact = JSON.stringify(rows).padEnd(32768);
  assert.equal(parse(exact).size, 64);
  assert.equal(parse(exact).get(client).agentId, agent);
  for (const raw of [exact + ' ', JSON.stringify([...rows, ['other', 'agent', 'Z']]),
    JSON.stringify([[client + 'c', agent, slot], ...rows.slice(1)]),
    JSON.stringify([[client, agent + 'a', slot], ...rows.slice(1)]),
    JSON.stringify([[client, agent, slot + 'S'], ...rows.slice(1)])]) {
    assert.equal(parse(raw).size, 0);
  }
});
