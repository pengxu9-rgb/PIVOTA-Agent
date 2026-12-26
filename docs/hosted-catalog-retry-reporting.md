# Reporting a failed primary product search

When a verified hosted tester's native `search_catalog` call ends with a specific primary lookup failure, the client should keep the query and offer a retry. The first-party tool response stays HTTP 200 with `isError: true`. Its text contains a JSON error matching the following structured content.

```json
{
  "error_code": "CATALOG_RECALL_FAILED",
  "retriable": true,
  "error": {
    "code": "CATALOG_RECALL_FAILED",
    "message": "The catalog could not retrieve products. Try again after a short delay.",
    "retriable": true
  }
}
```

## When this applies

The internal operation must be `find_products_multi`, with HTTP 503 and an explicit `error.code` of `BEAUTY_PRIMARY_RECALL_FAILED`. The ordinary kernel classifier must also recognize that upstream code and return retryable `MERCHANT_UNAVAILABLE`. The server marks the actual error object privately. A code in a message, nested detail, RPC argument or session field cannot create that marker.

This 503 can follow a partial seed lookup with zero candidates. Other failures can produce it too. The client should not claim a specific timeout, suggest changing valid filters, present an empty product page, or start an automatic retry loop. Existing explicit 504 handling remains separate.

Only the native hosted adapter supplies the final check. It uses the existing tester-only enrollment, active OAuth search grant and hosted agent allowlist. The grant must be valid at entry and reply. This behavior applies to every eligible hosted tester on deployment, with no new activation flag, user list or entitlement. Direct partner calls, other accounts, public search and UCP retain their existing handling.

## Verification

- The adapter projects a fresh error after the underlying search and any fallback decision. Shared or frozen errors are never edited. No new search, timer, retry or provider request is introduced.
- On the existing MCP completion line, expect `outcome=tool_error`, `error_code=CATALOG_RECALL_FAILED` and `error_class=server`. A received 503 alone gives no reason to set `upstream_timeout`. Use the upstream measurements to diagnose the actual cause.
- The signed test at `tests/hosted_catalog_retry_oauth.node.test.cjs` uses loopback fixtures for the identity, primary error and a ready Shopify result. It checks both catalog discovery settings, withdrawal, scope, lookalike messages and genuine 504 fallback. The adapter test at `mcp-server/test/remoteMcpAdapter.test.js` verifies isolated responses for one shared failure.
- After an authorized release, check a naturally occurring failure or an isolated staging fixture through the connected client. Confirm both representations and the server-side completion agree, then verify the client displays retry advice. Avoid inducing failures on production searches.
