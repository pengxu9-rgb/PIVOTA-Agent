# Private Gemini product review

**Hold registration, access and publication.** This draft defines a single product lookup for a named reviewer. Shipping the disabled code does not register Pivota with Google. No agent may operate a personal Gemini session or provide account credentials to a testing tool.

## Review decisions

| Issue found | Implementation |
| --- | --- |
| An ordinary discovery client can see multiple catalog tools. | Only the reserved Gemini registration can enter this review. Both inventory and dispatch enforce one tool. |
| A stale token or a second credential could select a different channel. | The reserved client fails closed when disabled. Mixed authentication is refused before API key fallback. |
| A generic tool result can contain checkout guidance or merchant-controlled metadata. | A static tool schema and a field allowlist rebuild both text and structured results. Store labels remain untrusted. |
| A shared registration edit could interrupt existing clients. | One independent row validates against existing settings. No replacement of legacy maps or purchase entitlements. |
| A generic review receipt can attest checkout scope or multiple tools. | The offline Gemini checker requires the dedicated mode, exact discovery scope and a single read. |

## Registration contract

Use a dedicated confidential OAuth registration only. The [Google Developer Mode guide](https://developers.google.com/connected-apps/mcp/dev-mode/usage) describes manual registration. The [OAuth guide](https://developers.google.com/connected-apps/mcp/oauth) lists three redirect hosts (production, sandbox and test) and both `/r/` and `/a/` paths. Register a single exact HTTPS callback observed by the operator. Never register a wildcard, reuse another client's credentials or grant, or accept a sibling callback during code exchange.

| Private review | Required value |
| --- | --- |
| HTTPS endpoint, OAuth resource and access token audience | `https://commerce.mcp.pivota.cc/gemini/mcp` |
| Protected resource metadata | `https://commerce.mcp.pivota.cc/.well-known/oauth-protected-resource/gemini/mcp` |
| Challenge and protected resource scope | `pivota.discovery` only |
| Authorization server | Existing trusted `MCP_PURCHASE_ISSUER`, configured as a gateway authorization server and verifier |
| Flow | Authorization code with S256 PKCE |

The dedicated path uses the existing commerce origin. No separate DNS record is needed. An unauthenticated POST to the enabled path returns a 401 with the dedicated metadata URL and scope. The metadata lists one issuer. Keep `MCP_OAUTH_RESOURCE` and `MCP_PURCHASE_RESOURCE` at `https://commerce.mcp.pivota.cc/mcp`. The root metadata and native checkout scope stay unchanged. Do not add the private audience to the general allowed resources or public discovery registration. A host that omits the resource, requests another scope or uses the old native audience must stop. Existing native tokens cannot activate this endpoint.

The registration is one JSON array in `MCP_GEMINI_REVIEW_JSON` on both services. The exact order is `[agent, "gemini", "gemini_review", rpm, client, slot]`. The agent ID starts with `agent_url_g_` followed by 16 lowercase hexadecimal digits. The client ID starts with `mcpc_url_g_` followed by 32. The slot matches `GEMINI_[A-Z0-9_]{1,25}`. Dedicated agent key material stays private to the gateway. The per-reviewer instance rate is 1–60 reads per minute. Do not use the generic rollout planner or the purchasing pilot planner to create this registration.

The reviewed backend must support the same registration, live client mapping, audience, grant, and product-read request before enabling the gateway. Keep the registration absent until the following requirements have separate operator approval.

- A dedicated, collision-free gateway key in the existing purchase key slot system and an exact `review-v1` grant in `MCP_REVIEWERS_JSON` on both services. The grant lasts at most seven days. Never add a purchase grant.
- Existing native OAuth, product reads, gateway proof, US market and seller controls. Keep credentials and shopper data out of reports, prompts and logs.
- The existing [PostgreSQL reservation checks](reservations.md), atomic admission, and an explicit non-exempt caller override for the exact OAuth issuer and client. The shared cap is 1–60 requests per minute with at most two in flight. Missing quota enforcement blocks discovery. Never turn off another client's limits.
- Compare ChatGPT and direct partner discovery, authorization, quotas and purchase eligibility before and after proposed changes. Preserve every existing pilot. The dedicated resource accepts POST only and rejects GET and DELETE with 405 when active. Missing registration keeps both its metadata and requests at 404.
- Review the [Connected Apps policies](https://developers.google.com/connected-apps/connected-apps-policy), including source rights, privacy disclosures, static tool registration and prohibited delegation to autonomous agents. The connector reads through Pivota's storefront service. It cannot request checkout, search, invoke another agent or dispatch arbitrary operations.

## What a reviewer can do

The only tool is `read_storefront_product`. It accepts one public HTTPS product page, optional US market and optional exact variant ID. The only accepted query is a supported numeric variant selector. The private gateway POST has `item_source=gemini_review` and `purpose=product_read`. The existing private prepare route handles that purpose independently of checkout. One reservation allows one outbound POST. The buyer receives no checkout link.

A multi-option result must keep all supported choices without selecting one. Prices are observed USD cents. Preserve unavailable products and the age of cached observations. Conditional promotion status is advisory. No discount amount, coupon, terms, payment details or instructions are provided. A refusal or stale observation cannot qualify as a fresh read.

## Human validation after separate approval

1. An eligible tester uses the official [Gemini custom app flow](https://support.google.com/gemini/answer/17209137) in a dedicated test account. The tester controls sign-in, connector authorization and all interactions. Never automate this session.
2. Inspect the actual event log in Gemini Apps Developer Mode. Expect initialize, initialized notification, tools/list and a single read. The only allowed tool is the public product lookup. Stop on extra tools, excess scope, mismatched callback, invalid origin, or an incompatible protocol version.
3. Use an approved single-variant US URL and independently check the merchant, variant and observed cents. Separately check a choice page, a sold-out listing, a cached result and a refusal. Never provide address, payment or purchase data. Check for missing or unexpected credentials and disabled grants using offline fixtures only.
4. For the existing offline checker, use the [redacted capture format](README.md) with `host=gemini`, `mode=gemini_review` for each event, `auth=pivota.discovery`, and only `read_storefront_product` in `names`. Review the matching private transport events for version, status and no-store behavior. A local fixture, direct MCP response or SDK run cannot establish a signed-in Gemini result.
5. Withdraw the reviewer grant on both services when testing ends. A missing registration or withdrawn credential must prevent use of previously cached tool names. Preserve other hosts. Any purchase integration or publication requires a separate review and decision.

## Evidence for a plain URL

Before the read, independently check a single-variant listing and record its exact canonical URL, variant ID and price in USD cents. Keep those facts under `expected` in the local capture. Record the actual submitted arguments under `item`. Never copy a returned ID or price into the expectations. Only `item` is sent to the tool.

The following synthetic fragment illustrates these two fields. It is not a host observation.

```json
{
  "item": {"product_url": "https://shop.example/products/sample"},
  "expected": {
    "product_url": "https://shop.example/products/sample",
    "variant_id": "123",
    "observed_price_minor": 1599
  }
}
```

The checker labels a successful URL-only case `url_only`. An explicit US market gives `url_and_market`. The exact-ID check still accepts an explicit variant ID with an optional US market. Query selectors cannot establish a plain-link read. A cached observation, option list or mismatch in merchant, product, variant or expected cents fails the plain-link check.

## Offline tests

Run these with the gateway and mcp-server dependencies installed. The integration harness uses synthetic token keys, mock upstreams and loopback.

```sh
node --test tests/gemini_product.node.test.cjs tests/mcp_host_readiness.node.test.cjs tests/mcp_platform_packages.node.test.cjs
node --test --test-name-pattern 'Gemini review' tests/integration/mcp_purchase_oauth_clients.node.test.cjs
```
