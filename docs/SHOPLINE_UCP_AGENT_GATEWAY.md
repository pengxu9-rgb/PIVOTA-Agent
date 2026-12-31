# SHOPLINE UCP Agent-Scoped Gateway Integration (Chance AI Pilot)

This document describes the gateway side of Pivota's Agent-scoped SHOPLINE UCP product discovery architecture. **All new behavior is disabled by default** and gated by independent rollout flags for Profile publishing, scoped search reading, live Lookup verification, and timeout link fallback.

No automatic merchant enrollment, checkout, cart, payment capability, or production activation occurs on deployment.

---

## Architecture and Isolation Invariants

- **One search service, separate authorized copies**: each downstream Agent (starting with **Chance AI**, slug `chanceai`) has its own independent UCP Feed Profile (`https://ucp.pivota.cc/.well-known/ucp-agent-feed/<slug>`), its own backend ingestion source (`shopline-us:<slug>:<env>`), and its own gateway binding.
- **No cross-Agent leakage**:
  - Verified caller identity comes exclusively from `servedAgentIdOf(invokeContext())` after allowlist, synthetic-call, and auth-degraded checks in `mcp-server/src/recallServeDoor.js`.
  - The verified `agentId` is forwarded **only** to the scoped SHOPLINE source through private per-request broker context (`ctx.shoplineContext`), never placed in public search arguments, never passed to unrelated sources, and never captured inside the cached broker.
  - `recallShopline.js` holds no cross-request result cache, and `recallServeDoor` runs outside the shared commerce read cache.
- **Reserved namespace protection**:
  - The legacy global setting `RECALL_SHOPLINE_SOURCE` explicitly refuses any source starting with `shopline-us:`.
  - When scoped mode is configured (`RECALL_SHOPLINE_AGENT_SCOPED=on` or `RECALL_SHOPLINE_AGENT_SOURCES_JSON` set), there is **zero fallback** to `RECALL_SHOPLINE_SOURCE`.
  - Missing, duplicate, malformed, disabled, or mismatched bindings fail closed and yield no scoped results.

---

## Disabled Sample Configuration (Chance AI Pilot)

All values below are illustrative and **disabled by default** pending partner registration, written terms, migration 335, and Lookup contract confirmation:

```env
# 1. Per-Agent Public Feed Profiles (independent from UCP_FEED_PROFILE_ENABLED)
UCP_AGENT_FEED_PROFILES_ENABLED=0
UCP_AGENT_PUBLISH_JWKS=0
UCP_FEED_PROFILE_VERSION=draft
UCP_AGENT_FEED_PROFILES_JSON='[
  {
    "slug": "chanceai",
    "display_name": "Chance AI",
    "profile_url": "https://ucp.pivota.cc/.well-known/ucp-agent-feed/chanceai",
    "enabled": false,
    "version": "draft",
    "key_id": "pivota-ucp-agent-chanceai-REPLACE_ME"
  }
]'

# 2. Agent-Scoped SHOPLINE Search (independent from Profile and Lookup)
RECALL_SERVE_AGENT_IDS=""
RECALL_SOURCE_SHOPLINE=off
RECALL_SHOPLINE_AGENT_SCOPED=off
RECALL_SHOPLINE_MAX_AUTH_AGE_SECONDS=86400
RECALL_SHOPLINE_AGENT_SOURCES_JSON='[
  {
    "agent_id": "agent_0000000000000000",
    "slug": "chanceai",
    "source": "shopline-us:chanceai:sandbox",
    "profile_url": "https://ucp.pivota.cc/.well-known/ucp-agent-feed/chanceai",
    "market": "US",
    "enabled": false,
    "max_auth_age_seconds": 86400,
    "lookup_endpoint": "https://feeds-api.shopline.example/v1/markets/US/lookup"
  }
]'

# 3. Scoped SHOPLINE Live Lookup (off until SHOPLINE confirms Lookup contract)
RECALL_SHOPLINE_LOOKUP_ENABLED=off
RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED=off
RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK=off
RECALL_SHOPLINE_LOOKUP_HOSTS=""
RECALL_SHOPLINE_LOOKUP_ENDPOINT=""
```

---

## Component Overview

### 1. Per-Agent Public Feed Profiles (`src/services/ucpFeedProfile.js`, `src/server.js`)
- Route: `GET /.well-known/ucp-agent-feed/:slug` (keeps existing base `GET /.well-known/ucp-agent-feed` intact).
- Disabled unless `UCP_AGENT_FEED_PROFILES_ENABLED=1` AND the registration has `enabled: true`.
- Unknown or disabled slugs return `404`; malformed registry or misconfigured enabled entries fail closed with `503` and `Cache-Control: no-store`.
- Self-reference `ucp.profile_url` comes solely from trusted configuration (never echoes `Host`).
- Publishes public keys only (`keys` and `signing_keys` identical; private `d` rejected; requires `UCP_AGENT_PUBLISH_JWKS=1`).
- Declares only `dev.ucp.common.feed` and `dev.ucp.shopping.catalog.feed` with `payment_handlers: {}` and `completes_payment: false`. Does **not** declare any unconfirmed Lookup capability.

### 2. Scoped SHOPLINE Search (`src/services/recallShopline.js`, `mcp-server/src/recallServeDoor.js`)
- Enforces `p.source = $5`, `p.mode = 'on'`, `p.last_status IN ('published', 'unchanged', 'partial')`, `p.next_at > now()`, `p.validators->>'agent_profile' = $6`, verified current merchant roster (`(p.last_counts->'feeds'->ms.feed->>'status') IN ('published', 'unchanged')` and `ms.published_at` within `max_auth_age_seconds`), exact committed binding membership (`jsonb_typeof(ms.context->'authorized_feeds') = 'array'` and `(ms.context->'authorized_feeds') @> to_jsonb(s.feed)`), and persistent per-store failure tracking (`COALESCE(s.context->>'last_attempt_failed', 'false') <> 'true'`, `COALESCE(p.last_counts->'feeds'->s.feed->>'status', '') <> 'failed'`, and `s.published_at` within `max_auth_age_seconds`).
- A failed roster or stale grant suppresses the entire source; a superseded store binding is immediately invisible once the new roster commits (even before old-feed retirement or across a crash); a failed store stays suppressed across budget deferrals until a successful publish or verified unchanged refresh clears it; healthy deferred stores stay available while within `max_auth_age_seconds`.
- Validates that any explicit `market`, `country`, or `currency` query parameters on stored destinations match the verified serving scope (`US` / `USD`).
- Requires a fresh, unambiguous caller identity for scoped SHOPLINE grants (`auth_replayed`, `ambiguous_credentials`, `dual_credentials`, `auth_degraded`, `synthetic`, and fallback service keys are rejected with zero DB or Lookup calls) without altering unrelated legacy recall authentication semantics.
- The scoped query keeps the poll deadline (`p.next_at`) in private row metadata. Missing, invalid or reached deadlines suppress the row even if the store and roster snapshots are still fresh.
- Rechecks the request-local caller, allowlist, source switches, exact Agent binding, poll deadline and both snapshot ages before Lookup, after signing, after live reads and seller proof, and at delivery after logging. An expired row cannot survive as a verified, feed-only or timeout link. Other eligible sources remain available and ranks and counts reflect only the delivered rows. These checks use the current request context and configuration plus the timestamps from the scoped query. They do not poll SHOPLINE or reload the feed during search.
- Runs on the `recallServeSurface` (`RECALL_SERVE_AGENT_IDS`) path; combining scoped SHOPLINE with `MCP_FEDERATED_DISCOVERY_AGENT_IDS` (which routes through `rankedPrimary` with `extraSources: []`) is explicitly rejected at enrollment (`shopline_federation_conflict` in `scripts/check_hosted_catalog_enrollment.cjs`).
- Preserves active product snapshot join, active merchant snapshot join, `seller_domain` consistency, market (`US`), currency (`USD`), brand, and `public.seller_may_show(...)` admission.
- Never queries or returns feed prices or availability.
- Preserves normal behavior for unrelated agents and filtered, paginated, or denied requests on both `/mcp` and `/ucp/mcp`.

### 3. Scoped Live Lookup (`src/services/shoplineLiveLookup.js`, `mcp-server/src/recallLive.js`, `mcp-server/src/recallSellerProof.js`)
- Generic storefront checks in `recallLive.js` explicitly skip Agent-scoped SHOPLINE items (`SHOPLINE_META.scoped === true`) so generic storefront scraping can never bypass scoped SHOPLINE Lookup.
- Uses `loadSigningPrivateKey`, `signUcpRequest` (RFC 9421 ES256) and `createMerchantDoorFetch` from `src/services/ucpBuyerAgentClient.js`. With the merchant relay off, Lookup uses pinned public HTTPS. When enabled, the relay carries the signed POST and its remaining time budget. A missing or invalid relay configuration blocks the request without a direct retry. Neither route follows redirects.
- Lookup reads the process signing private key. For dedicated per-Agent private keys, isolate the runtime or extend signer lookup per registration before activation.
- Verifies the loaded private key matches the Agent's registered public JWK before signing, and sends the exact Agent Profile in `UCP-Agent`.
- **Mock Contract Assumptions (Unconfirmed with SHOPLINE)**:
  - Method: `POST`
  - Route template: `/v1/markets/{market}/lookup`
  - Request body: `{ market, currency, items: [{ merchant_id, product_id, variant_ids }] }`
  - Response body: `{ items: [{ status, merchant_id, product_id, market, currency, product_url?, variants: [{ id, sku?, title?, url?, price: { amount, currency }, availability: { available } }] }] }`
  - Lookup checks up to 10 candidates per search. The request and response body share one deadline of at most 1200 ms. Only `SHOPLINE_LOOKUP_TIMEOUT` qualifies for timeout fallback. An ordinary `AbortError` during either stage suppresses the candidate.
- **Serving Rules**:
  - Live network dispatch remains disabled unless `RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED=on`.
  - Applies one explicit serving decision to every scoped row, including partial search paths (a primary outage never bypasses enabled Lookup). Request-wide denials suppress every scoped row for that binding (including candidates beyond the 10-item shortlist cap). Shortlist caps and exhausted deadlines are treated as missing verification (omitted), never as Lookup timeouts.
  - Requires explicit non-empty item `status` (`ok`/`verified`); `null`/missing status, denials, withdrawals, unsupported markets, duplicate replies, selector conflicts (`sku`/`variant` mismatch), or merchant/product/variant/currency mismatches suppress the candidate.
  - Option URL precedence & proof: require positive option evidence (a matching `variant`/`variant_id` selector, a `sku` matching that option's unique known SKU, or a unique variant-specific path distinct from both live and stored parent paths). Reject any option URL carrying a SKU owned by another option, never let a missing expected SKU accept an arbitrary `?sku=` as proof, and check for collisions across final resolved option URLs independent of tracking parameters. Prefer a proven matching live option URL -> proven matching stored option URL; otherwise omit the option URL (or suppress an inconsistent live item).
  - Neutral-parent invariant: apply the neutral-parent rule to the top-level destination actually rendered for multi-variant items (prefer a validated neutral live `product_url`; if Lookup omits `product_url`, require a validated neutral stored parent). Suppress ambiguous multi-variant rows when no safe neutral parent exists without inventing a URL or stripping merchant parameters. Reject any destination contradicting `market`, `country`, or `currency`.
  - Multi-variant products never select the first variant on the buyer's behalf; per-variant live facts are returned in `variants[]` with `buy_status: "link_only"` and `reasons: ["option_not_chosen"]` (or `"shown_options_out_of_stock"`), and are checked by `mcp-server/src/recallSellerProof.js` (clearing all option prices, availability, and `price_range` on blocked or trial-cap verdicts).
  - A real Lookup timeout can return an unpriced link only while the poll deadline is in the future, both `auth_verified_at` and `roster_verified_at` are within `max_auth_age_seconds`, all authorization checks pass and `RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK=on` at admission and each subsequent check through delivery. Enabling the switch mid-request cannot add permission. Turning it off removes only timeout links.

### 4. Outbound Links and Attribution (`src/services/shoplineAttribution.js`)
- `src/services/recallStoredSource.js` remains unchanged and strict for canonical dedupe keys and all other sources.
- Scoped SHOPLINE rows carry a separate validated destination through ranking (`SHOPLINE_META`), then render final links with `renderAttributedShoplineUrl(merchantDomain, rawUrl, trustedSlug)`:
  - Strips all prior `utm_*` and third-party tracking parameters.
  - Appends exactly one `utm_source=<trustedSlug>` (e.g. `/products/classic-tee?sku=456&market=US&utm_source=chanceai`).
  - Preserves allowlisted commerce parameters (`sku`, `variant`, `variant_id`, `market`, `country`, `lang`, `language`, `locale`, `currency`, `color`, `size`, etc.), raw query percent-encoding, and safe `#fragment`.
  - Rejects open redirects, cross-domain hosts, non-HTTPS, IP literals, userinfo, non-default ports, signed URL query parameters, and redirector paths.
- `preserveShoplineAttributionInRedirect(...)` ensures any future Pivota redirect wrapper stamps the validated inner merchant destination before wrapping and never duplicates `utm_source` or opens a redirect.

---

## Rollback

Each gate can be disabled independently without touching code or migrations:
1. Set `RECALL_SHOPLINE_LOOKUP_ENABLED=off` (and `RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED=off`) to stop Lookup calls.
2. Set `RECALL_SHOPLINE_AGENT_SCOPED=off` (or `RECALL_SOURCE_SHOPLINE=off`) to stop serving scoped SHOPLINE candidates.
3. Set `UCP_AGENT_FEED_PROFILES_ENABLED=0` (or `enabled: false` on a specific Agent entry) to withdraw Agent Profile serving.
