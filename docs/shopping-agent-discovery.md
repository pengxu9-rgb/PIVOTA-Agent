# US Shopping Agent discovery

The first-party Pivota Shopping Agent UI server can request Shopify Global Catalog candidates while its own catalog search runs. This endpoint is separate from the partner MCP, public read, agent checkout and shadow routes. It never creates a cart or order, opens a merchant URL, verifies merchant inventory or charges a buyer. The UI should withhold checkout pending independent seller, variant, availability and price verification. Direct product links remain a separate flow.

## Activation and rollback

The feature ships off. Enable it only for an approved first-party trial after checking the Shopify client scope, quota and data-use agreement. No changes to Shop Pay, checkout or partner settings are needed.

- The gateway requires `SHOPPING_AGENT_SHOPIFY_DISCOVERY_ENABLED=1`. The UI server controls its own rollout with `SHOPPING_AGENT_DISCOVERY_ENABLED=1`. Unset either switch to stop the UI flow. Unset the gateway switch to refuse all calls.
- Set the same fresh `SHOPPING_AGENT_DISCOVERY_SECRET` in the two server secret stores. Use 32–128 random base64url characters without padding. Keep it out of browser bundles, logs, source and partner integrations.
- The gateway uses the existing `SHOPIFY_CATALOG_CLIENT_ID` and `SHOPIFY_CATALOG_CLIENT_SECRET`. The public agent profile comes from `UCP_AGENT_PROFILE_URL`, then `SHOPIFY_CATALOG_DRAFT_PROFILE_URL`, then `https://ucp.pivota.cc/.well-known/ucp-agent`. It honors the existing merchant relay configuration. There is no keyless fallback.
- The gateway requires its existing `DATABASE_URL` and `commerce_kv` table. A one-second atomic counter in the `shopping_agent_discovery` namespace holds only the key `shopify`, a count and its expiry. The pilot admits at most one discovery request per second across the fleet and one in flight per instance. Account for other consumers of the Shopify client before enabling it. A missing or unavailable counter disables the provider. No migration or new cache is required.
- `SHOPIFY_GLOBAL_CATALOG_LANE_QUERY=none` stops query forwarding here and in the partner shadow. The partner shadow’s mode controls only its own reads. The partner sandbox rejects this feature at startup and request time.

## Private contract

The UI server sends `POST /shopping-agent/discovery/shopify` with `Content-Type: application/json` and `Authorization: Bearer <server secret>`, without browser cookies or an Origin header. The body is limited to 1 KiB. Only `query` and `market` are required. The only optional field is `requested_size`.

```json
{"query":"Supergoop! Unseen Sunscreen SPF 50","market":"US","requested_size":"1.7 fl oz"}
```

Provide a product query of 2–160 characters. The route declines queries with recognized contact details, credentials, addresses and links. These checks cannot identify every person's name or sensitive phrase. Never send a complete chat, address, link, payment instrument or buyer/session identifier.

One example response with synthetic values follows.

```json
{"market":"US","products":[{"source":"shopify_global_catalog","product_id":"gid://shopify/p/Abc-12","variant_id":"gid://shopify/ProductVariant/42","source_variant_id":"gid://shopify/ProductVariant/42?shcgid=foo&shclid=bar","title":"Unseen Sunscreen SPF 50","brand":"Supergoop!","variant_title":"1.7 fl oz","options":[{"name":"Size","label":"1.7 fl oz"}],"seller_domain":"shop.example.org","seller_name":"Example Beauty","product_url":"https://shop.example.org/products/unseen?variant=42&_gsid=abc&utm_source=shopify&utm_medium=catalog","price":38,"currency":"USD","in_stock":true}]}
```

The optional `requested_size` follows Shopping Agent's size grammar and is limited to 64 characters. The gateway keeps it local. It moves matching options to the front of each product's variants before the response limit applies. Explicit size, weight or volume labels take precedence over variant titles. The UI must still verify the selected option and seller.

A search asks for ten products. Each returned row represents a distinct native variant. Up to twenty rows are interleaved by product. Brand, variant title, seller name, price in major USD units and stock are optional. An unknown value remains unknown. The price and stock describe a catalog observation only.

Only a matching seller domain or the seller's public storefront host qualifies. The seller domain is lowercase without a leading `www.`. HTTPS product links must pass path, query and native variant checks. A missing variant selector leaves the link at product level. A conflicting selector or attribution value drops the row. Preserve the original link and tracked source ID exactly. Use the bare variant GID for matching only.

The gateway returns `private, no-store`. Do not log, persist, re-index or syndicate catalog rows or tracking data. Respect the [Shopify Catalog usage guidelines](https://shopify.dev/docs/agents/catalog#usage-guidelines) and the [Global Catalog MCP contract](https://shopify.dev/docs/agents/catalog/global-catalog). This endpoint does not grant third-party display rights.

The UI should continue its own search on any non-200 reply or timeout. The gateway has a two-second budget and does not retry. A 404 includes a disabled feature, 401 covers caller authorization, 400/413 reject input, 429 covers capacity or provider throttling, and 503/504 indicate an unavailable or timed-out provider.

## Verification

Run `node --test tests/shopping_agent_discovery.node.test.cjs tests/shopify_global_catalog_lane.node.test.cjs mcp-server/test/hostShopifyCatalogClient.test.js`. The tests inject fixture credentials and a fake Shopify transport. Before rollout, verify the UI can display the selected variant and original attribution without a Pivota product ID, then disable discovery and check that normal catalog search still works.
