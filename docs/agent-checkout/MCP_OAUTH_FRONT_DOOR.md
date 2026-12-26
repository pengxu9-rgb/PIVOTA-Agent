# MCP OAuth Front Door — keyless frontier-model connection to `/mcp`

**Status (2026-08-14): LIVE in prod.** `https://commerce.mcp.pivota.cc/mcp` 401s with a conformant
`WWW-Authenticate` + `resource_metadata` pointer, and the authorization server is deployed at
`https://api.pivota.cc` — verified live. Two sections below are kept as the historical record and are NOT
current guidance: the original status (2026-06-09: built + tested, 28 unit + 5 e2e green, flag-gated on
`MCP_OAUTH_ENABLED`, not yet enabled) and the managed-vendor comparison under
"[The decision you still own](#the-decision-you-still-own-the-authorization-server)" — that decision is no
longer owned. [`adr_mcp_oauth_authorization_server.md`](../adr_mcp_oauth_authorization_server.md)
supersedes it: we deploy our own `pb-oauth-as` and there is no vendor selection to make.

## Guest checkout and account access

The [resource server](../../safety-kernel/src/identity/mcpOAuthResourceServer.js) verifies the issuer,
audience, signature and token lifetime before extracting scopes and deriving the buyer reference from
issuer and subject. [OAuth resolution](../../src/commerceMcpOAuth.js) freezes the scope array.
`buildOAuthCommerceCtx` in [the gateway](../../src/server.js) carries those grants as `oauth_scopes` on
the trusted session for `/mcp` and `/ucp/mcp`. [The host connector](../../src/hostCommerceAccess.js)
requires `pivota.checkout` and binds the session to issuer, client and buyer. Treat absent scopes as
no grant. Neither caller arguments nor advertised scopes establish permissions.

| Operation | Hosted OAuth behavior |
| --- | --- |
| Vault and saved instruments | No vault operation is listed. The retired `open_binding_page` and `exchange_payment_token` are unknown tools. The [kernel contract](../../safety-kernel/src/protocol/canonicalContract.js) permanently refuses delegated vaulting. |
| Returns, refunds and exchanges | A stale native `request_after_sales` receives `after_sales_handled_by_store` before any order lookup. UCP and host commerce have no such tool. There is no separate refund tool. |
| Order status | The kernel checks ownership before a backend order read. A matching email grants no access. Signed-in purchase pilots keep their separate client, buyer and known-order checks, including owner polling after a pilot grant ends. |

None of these surfaces has an executable account-only vault, after-sales or refund operation.
`pivota.account` cannot activate a retired tool. Any future account-only operation needs an explicit
`pivota.account` check at dispatch, a signed-in buyer and an ownership check before access.
The [inventory regression](../../tests/integration/mcp_oauth_front_door.node.test.cjs) checks listing
and direct calls for checkout and account grants. The [purchase tests](../../tests/integration/mcp_purchase_oauth_clients.node.test.cjs)
cover the registered client and partner paths independently.

### Guest order contact details

`MCP_GUEST_ORDER_PROVENANCE_ENABLED` defaults to off. Coordinate activation with the backend's
handling of unverified contacts. At `1`, an issuer-verified `mcpguest_` subject on native or UCP MCP
sets `metadata.buyer_identity_provenance` to `agent_asserted` only on `POST /agent/v2/orders`.
The marker adds no subject, account details or scopes. The shared order builder discards any
caller-supplied value even with the flag off. Absence of the marker proves nothing about email
verification. This path never sets `buyer_confirmed`. Host commerce hands the cart to the merchant.
The [local order regression](../../tests/mcp_guest_order_provenance.node.test.cjs) covers both routes,
the off state, signed-in controls and issuer-bound order reads against a simulated backend.

## Why this exists

Native frontier MCP clients (Claude, ChatGPT, Gemini) connect to a remote MCP server **only via
OAuth 2.1** — they never use a pre-shared API key. The deployed `/mcp` previously had **no OAuth**
(no discovery metadata, no `WWW-Authenticate` challenge, no token verification), so a real model could
not connect keyless. Codex's prior "MCP without API key" success was the in-process test harness
(`NODE_ENV=test` bypasses channel auth) + an operator **test-identity window** + a **surrogate probe**
— Codex itself filed a `frontier_model_account_level_e2e` *exception* recording that real Claude/
ChatGPT/Gemini account-level connection was not testable. This closes that gap on Pivota's side.

## What was built (this branch: `feat/mcp-oauth-resource-server`)

We are the **OAuth Resource Server**. We do NOT issue tokens.

- `safety-kernel/src/identity/mcpOAuthResourceServer.js`
  - `buildProtectedResourceMetadata()` — RFC 9728 document.
  - `buildWwwAuthenticate()` — RFC 6750 challenge carrying `resource_metadata` (+ injection-safe).
  - `createMcpAccessTokenVerifier()` — verifies the inbound access token against a **pinned JWKS**,
    **audience === this resource** (RFC 8707, blocks token replay across resources), asymmetric-alg
    allowlist, exp/iat/maxAge, optional required scopes → derives `user_ref` (parity with
    `userTokenVerifier`). Fail-closed on every error.
- `src/commerceMcpOAuth.js` (server glue) — discovery routes, the challenge, and
  `resolveMcpOAuthIdentity(req)` returning `disabled | apikey | oauth | challenge`.
- `src/server.js` wire-in (tiny, additive):
  - `GET /.well-known/oauth-protected-resource` (+ `/mcp` suffix variant).
  - `POST /mcp`: when `MCP_OAUTH_ENABLED`, an OAuth Bearer token is **both** the channel credential
    **and** the user identity — no API key, no `X-Agent-User-JWT`. Missing/invalid → 401 + challenge.
    When the flag is off, behavior is **byte-identical** to today (api-key channel).
- Tests: `safety-kernel/test/mcpOAuthResourceServer.test.js` (10),
  `tests/commerce_mcp_oauth.node.test.cjs` (7),
  `tests/integration/mcp_oauth_front_door.node.test.cjs` (5, boots the real app: keyless connect +
  tools/list + discovery + challenge + wrong-aud reject). Existing `safety_kernel_mount` suite still
  green (no regression).

## The decision you still own: the Authorization Server

The resource server points at an AS that must support **Dynamic Client Registration** (RFC 7591),
`/authorize` (code + PKCE), `/token`, and a **user-consent login** (this is who pays). Options:

- **Managed (recommended):** Stytch / WorkOS AuthKit / Auth0 / Descope / Scalekit / Clerk — they ship
  MCP-auth + DCR + consent + JWKS. Fastest, lowest auth-risk. You create an account; we set its issuer
  + JWKS in env. ← recommended
- **Self-hosted:** we build DCR + authorize + token + consent + key signing. No third party, but it is
  auth-critical code and meaningfully more work; needs the adversarial review loop.

## Enabling it (after the AS exists)

Set on the prod Agent (Railway → Pivota Agent):

```
MCP_OAUTH_ENABLED=1
MCP_OAUTH_RESOURCE=https://commerce.mcp.pivota.cc/mcp
MCP_OAUTH_AUTHORIZATION_SERVERS=https://<your-AS-issuer>
MCP_OAUTH_ISSUERS_JSON=[{"iss":"https://<your-AS-issuer>","jwksUri":"https://<your-AS>/.well-known/jwks.json","algs":["ES256"]}]
# optional: MCP_OAUTH_SCOPES=pivota.checkout   MCP_OAUTH_RESOURCE_NAME="Pivota Commerce"
```

`MCP_OAUTH_RESOURCE` is an IDENTITY, not just a reachable address — it is the `aud` every token is bound
to, matched byte-exact. It moved from `https://pivota-agent-production.up.railway.app/mcp` to the branded
host above on 2026-08-13 (verified live 2026-08-14). Only line 1 of this block is a real value; the
issuer/JWKS lines remain placeholders, and note the ADR's correction that `pb-oauth-as` signs **RS256**,
not the `ES256` shown here. Before changing the resource again:

- It defines **two** identifiers — the UCP door's is derived as `${origin}/ucp/mcp` and separately
  advertised. Handle them as a pair.
- The AS gates **`/oauth/authorize`** — not minting — on a byte-exact `MCP_OAUTH_AS_ALLOWED_RESOURCES`
  allowlist; list both there FIRST or clients get `invalid_target`. It is the AS module inside the
  `pivota-backend` repo (`services/mcp_oauth_flow.py`), deployed on Railway service `web`.
- Because only authorize is gated, removing an entry is **not** a kill switch, and the window is **not**
  bounded: refresh is rotating and each rotation rewrites `expires_at = now + REFRESH_TTL_SECONDS`, so an
  actively-refreshing client keeps minting a de-allowlisted audience indefinitely. Only hand-revoking rows
  in `mcp_oauth_refresh` stops it.
- Changing the resource HOST is a forced re-authorization, not an overlap. `MCP_OAUTH_RESOURCE` is
  single-valued and the accepted set is `{this door, the native door}` on one host — not two hostnames. At
  the flip, connected clients 401, rediscover, and re-run OAuth. Schedule it.
- It is also the third and last derivable origin for the UCP buyer-agent profile URL — but only when
  `UCP_AGENT_PROFILE_URL` is unset and `UCP_BUYER_AGENT_PROFILE_ENABLED` is on. Production sets that
  variable explicitly, so the coupling is latent today.

Then: redeploy → `GET /.well-known/oauth-protected-resource` returns 200 → connect Claude/ChatGPT to
`https://…/mcp` (it discovers the AS, runs DCR + consent, gets a token) → it can `search_catalog`,
`create_checkout_session`, and (when `AGENT_CHECKOUT_STRICT_SUBMIT_PAYMENT_ENABLED=1`)
`complete_checkout_session` — all with no API key.

## Open review items (before enabling on real traffic)

1. **acp_session_id binding under OAuth.** `buildOAuthCommerceCtx` uses a token session claim if
   present, else the `Mcp-Session-Id` transport header; if neither, money ops fail closed
   (USER_AUTH_REQUIRED). Confirm the chosen AS/transport always yields a stable per-session id, or the
   kernel's single-use/charge-once isolation degrades. **Needs the adversarial review.**
2. **Audience/resource value** must exactly match what the AS mints (`MCP_OAUTH_RESOURCE`).
3. Keep `complete_checkout_session` gated by `AGENT_CHECKOUT_STRICT_SUBMIT_PAYMENT_ENABLED` until the
   keyless paid canary is run (reuse the test-mode canary already proven by Codex).
4. Rotate/scope the live PSP key; the `X-Checkout-Token` legacy channel bypass (`requireExternalInvokeAuth`)
   is still present — track its removal separately.
