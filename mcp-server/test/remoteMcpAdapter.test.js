import { test } from "node:test";
import assert from "node:assert/strict";

import { createCommerceToolSurface } from "../src/commerceToolSurface.js";
import { createRemoteMcpAdapter } from "../src/remoteMcpAdapter.js";

function rpc(method, params = {}, id = 1) {
  return { jsonrpc: "2.0", id, method, params };
}

function toolText(out) {
  return JSON.parse(out.body.result.content[0].text);
}

test("remote MCP tools/call binds identity/session from verified request context, never tool args", async () => {
  let seen;
  const surface = createCommerceToolSurface({
    async execute(opId, params, ctx) {
      seen = { opId, params, ctx };
      return { session_id: "quote_1", status: "ready_for_payment" };
    },
  });
  const adapter = createRemoteMcpAdapter(surface, {
    allowUnauthenticated: true,
    resolveSessionContext: (req) => req.sessionContext,
  });

  const verifiedSession = { user_ref: "user_verified", acp_session_id: "sess_verified", agent_id: "gemini", claims: { iss: "https://idp.test", sub: "s1", email: "buyer@example.com", email_verified: true } };
  const out = await adapter.handleJsonRpc({
    sessionContext: verifiedSession,
    body: rpc("tools/call", {
      name: "create_checkout_session",
      arguments: {
        idempotency_key: "idem-remote-001",
        quote: {
          merchant_id: "m1",
          items: [{ product_id: "p1", variant_id: "v1", quantity: 1 }],
        },
      },
    }),
  });

  assert.equal(out.status, 200);
  assert.equal(toolText(out).session_id, "quote_1");
  assert.equal(seen.opId, "create_checkout_session");
  assert.deepEqual(seen.ctx, { user_ref: "user_verified", acp_session_id: "sess_verified", agent_id: "gemini" });
  assert.equal(seen.params.user_ref, undefined);
  assert.equal(seen.params.acp_session_id, undefined);

  // Model-asserted identity or money fields in tool args are undeclared: the declared-schema guard refuses
  // the whole call over the wire (isError tool result), and the executor never sees it.
  seen = undefined;
  const refused = await adapter.handleJsonRpc({
    sessionContext: verifiedSession,
    body: rpc("tools/call", {
      name: "create_checkout_session",
      arguments: {
        idempotency_key: "idem-remote-002",
        user_ref: "user_attacker",
        acp_session_id: "sess_attacker",
        quote: {
          merchant_id: "m1",
          items: [{ product_id: "p1", variant_id: "v1", quantity: 1, amount: 999999 }],
        },
      },
    }),
  });
  assert.equal(refused.status, 200);
  assert.equal(refused.body.result.isError, true);
  const errBody = JSON.parse(refused.body.result.content[0].text);
  assert.equal(errBody.error.code, "INVALID_ARGUMENTS");
  assert.match(errBody.error.message, /"user_ref"/);
  assert.match(errBody.error.message, /"quote\.items\[0\]\.amount"/, "model-set money fields must be refused by name");
  assert.equal(seen, undefined, "a refused call must never reach the executor");
});

test("remote MCP write without verified buyer/session returns a non-leaky tool error result", async () => {
  let called = false;
  const surface = createCommerceToolSurface({
    async execute() {
      called = true;
      return {};
    },
  });
  const adapter = createRemoteMcpAdapter(surface, {
    allowUnauthenticated: true,
    resolveSessionContext: () => ({}),
  });

  const out = await adapter.handleJsonRpc({
    body: rpc("tools/call", {
      name: "create_checkout_session",
      arguments: {
        idempotency_key: "idem-remote-002",
        quote: { merchant_id: "m1", items: [{ product_id: "p1", quantity: 1 }] },
      },
    }),
  });

  assert.equal(out.status, 200);
  assert.equal(out.body.result.isError, true);
  assert.match(out.body.result.content[0].text, /USER_AUTH_REQUIRED/);
  assert.equal(called, false);
});

test("remote MCP adapter refuses unauthenticated construction unless explicitly allowed", () => {
  const surface = createCommerceToolSurface({ async execute() { return {}; } });
  assert.throws(() => createRemoteMcpAdapter(surface), /authenticate\(\) or allowUnauthenticated/);
});

test("catalog error guidance survives structured-only clients and the disabled wire stays text only", async t => {
  const { PivotaCommerceError } = await import("../../safety-kernel/src/errors.js");
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const before = process.env[flag];
  t.after(() => {
    if (before === undefined) delete process.env[flag];
    else process.env[flag] = before;
  });
  for (const code of ["CATALOG_SEARCH_TIMEOUT", "CATALOG_BUSY", "CATALOG_ACCESS_DENIED", "CATALOG_AUTH_UNAVAILABLE"]) {
    const error = new PivotaCommerceError(code, { detail: { private: "never-echo" } });
    const adapter = createRemoteMcpAdapter({
      tools: [{ name: "search_catalog" }],
      async callTool() { throw error; },
    }, { allowUnauthenticated: true });
    for (const enabled of ["0", "1"]) {
      process.env[flag] = enabled;
      const out = await adapter.handleJsonRpc({ body: rpc("tools/call", { name: "search_catalog", arguments: {} }) });
      const result = out.body.result;
      assert.equal(result.isError, true);
      const text = toolText(out).error;
      assert.equal(text.code, code);
      assert.equal(text.message, error.userMessage);
      if (enabled === "0") assert.equal(result.structuredContent, undefined);
      else assert.deepEqual(result.structuredContent, { error_code: code, retriable: error.retriable, error: text });
      assert.doesNotMatch(JSON.stringify(result), /never-echo/);
    }
  }
});
