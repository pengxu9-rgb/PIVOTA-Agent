# Connect Pivota Commerce to Grok Bot and ChatGPT Dot

Both hosts connect to the same headless gateway at `/commerce/mcp`. Pivota selects offers and prepares checkout. The named merchant handles the buyer's final review, payment and fulfillment. Pivota does not hold buyer funds or serve as Merchant of Record.

## Where the implementation runs

| Area | Executable path and scope |
| --- | --- |
| MCP and buyer identity | `src/server.js::registerHostCommerceRoute` adds the connector beside the native, UCP and public MCP routes. `src/commerceMcpOAuth.js::resolveMcpOAuthIdentity` validates the resource token against the issuer configuration. `src/hostCommerceAccess.js::contextFor` binds the verified buyer to the OAuth client. `mcp-server/src/hostCommerceTransport.js::createHostCommerceTransport` serves the explicit schemas using the SDK. |
| Search, matching and live lookup | `mcp-server/src/hostCatalog.js::createHostCatalog` calls the existing `search_catalog`, `get_offers` and `get_product` operations of `createCommerceToolSurface`. Matching goes through `src/agentSignals/intelligenceReads.js::makeGetOffers` and the backend's offers resolver. `src/services/ucpLiveOfferRead.js::createUcpLiveProductReader` reads the merchant catalog for live variant evidence. |
| Shopify Global Catalog | `mcp-server/src/hostShopifyCatalogClient.js` calls Shopify’s read-only UCP catalog tools. `mcp-server/src/hostShopifyOffers.js` binds each offer to a Shopify product, seller and native variant and projects its price, sale availability, source and observation time. |
| Cart and recovery | `mcp-server/src/hostCheckout.js::createHostCheckout` reuses the existing storefront escalation, `ucpMerchantDoorPricing.js::priceOnMerchantDoor` and `readSellerCart` to validate the merchant cart. `safety-kernel/src/stores/postgresKvStore.js` provides the cross-replica reservation and conditional update on `commerce_kv` (gateway migration `src/db/migrations/052_commerce_kv.sql`). A sealed seller cart ID enables re-reading the same cart. |
| Order evidence | `safety-kernel/src/protocol/canonicalExecutor.js::requireOwnedOrder` checks the kernel ownership record before the gateway's backend tracking and order reads. For storefront handoff, `src/services/storefrontHandoffRecord.js` can report attribution. Only evidence linked to an actual merchant order supports confirmation. `registerUcpOrderWebhookRoutes` and `registerCommercePaymentWebhookRoute` in `src/server.js` continue to handle the existing webhook integrations. |
| Direct payment | The repository has payment-specific implementations, including `mcp-server/src/confirmationAction.js::createConfirmationActionHandler`, the UCP Reap lane and the separate `orchestratedPurchaseTool.js::startOrchestratedPurchase` route. Their credential, merchant and buyer approval requirements apply to those routes. A seller's hosted cart grants neither payment authority nor host-wallet access. This connector offers merchant handoff only. |

The gateway entry point is `src/server.js`. The SDK stdio composition in `mcp-server/src/commerceServer.example.js` is an example with injected upstreams. Historical plans and the target prompt in `AGENTS.md` describe other capabilities. The new catalog and checkout tests inject catalog, merchant or storage fixtures at their boundaries. Those fixtures provide deterministic evidence of gateway behavior. Running the staged buyer flow separately establishes merchant and host interoperability.

The [payment and publication review](payment-and-publication.md) describes which merchant events support order confirmation and what remains for direct payment and directory review.

## Stage the gateway

Use the existing PIVOTA-Agent gateway environment with its authorized upstream commerce services, PostgreSQL, HTTPS ingress and Pivota OAuth issuer. Supply secrets through the existing environment or secret manager. The following example uses reserved development domains. Set their real staging equivalents before startup.

```sh
export HOST_COMMERCE_MCP_ENABLED=1
export AGENT_CHECKOUT_STRICT=1
export MCP_OAUTH_ENABLED=1
export UCP_LIVE_PRODUCT_READ=enforce
export GET_OFFERS_VARIANT_ID=1
export AGENT_CHECKOUT_MCP_STOREFRONT_ESCALATION_ENABLED=1
export AGENT_CHECKOUT_UCP_CURRENCY_FOLLOWS_MARKET=1
export AGENT_CHECKOUT_UCP_ESCALATION_ENABLED=1
export AGENT_CHECKOUT_UCP_MERCHANT_PRICING_ENABLED=1
export MERCHANT_PURCHASABILITY_GATE_ENABLED=1
export AGENT_CHECKOUT_STORE_CART_IDEMPOTENCY_ENABLED=1
export MCP_OAUTH_RESOURCE=https://commerce.example/mcp
export MCP_OAUTH_AUTHORIZATION_SERVERS=https://identity.example
export MCP_OAUTH_ISSUERS_JSON='[{"iss":"https://identity.example","jwksUri":"https://identity.example/.well-known/jwks.json","algs":["RS256"]}]'
```

For Shopify Global Catalog, the gateway sends its public agent profile with every read. It uses `UCP_AGENT_PROFILE_URL`, then `SHOPIFY_CATALOG_DRAFT_PROFILE_URL`, then Pivota’s public profile at `https://ucp.pivota.cc/.well-known/ucp-agent`. The profile must advertise `dev.ucp.shopping.catalog.search`, `dev.ucp.shopping.catalog.lookup` and `dev.shopify.catalog.global`. The isolated staging connector uses Pivota’s public catalog draft profile and Shopify’s keyless tier. On the full gateway, configure both `SHOPIFY_CATALOG_CLIENT_ID` and `SHOPIFY_CATALOG_CLIENT_SECRET` in the server secret environment to use Shopify’s higher-rate tier. Shopify issues an application token for up to an hour. The MCP host authenticates to Pivota using its own resource-scoped OAuth grant. [Shopify Global Catalog](https://shopify.dev/docs/agents/catalog/global-catalog) · [Authentication and rate tiers](https://shop.dev/docs/catalog-api#get-an-api-key)

Global Catalog uses the fixed endpoint `https://catalog.shopify.com/api/ucp/mcp`. Every request carries the buyer country, its currency and a ship-to-country filter. The client requests fresh data for each tool call, retains the seller’s attributed product link when supplied and keeps catalog responses out of persistent storage. Shopify limits caching of prices and availability to 10 minutes. [Shopify usage guidelines](https://shopify.dev/docs/agents/catalog#usage-guidelines)

To request live prices for offers from other matched sellers, set `UCP_LIVE_OFFER_READ=enforce`. The selected primary seller's checkout uses `UCP_LIVE_PRODUCT_READ=enforce`. `get_live_offer` asks these readers for fresh merchant evidence and can share an in-flight lookup. A matched seller without a verified cart route remains discovery-only.

`MCP_OAUTH_RESOURCE` continues to name the existing native door. The gateway derives a separate audience, `https://commerce.example/commerce/mcp`, for this connector. On the backend authorization server, append that exact URI to the existing comma-separated `MCP_OAUTH_AS_ALLOWED_RESOURCES`; keep the native and UCP entries. Use the existing DCR, S256 PKCE, consent and rotating refresh-token flow. The signed grant must include the resource audience, buyer subject, registered client and `pivota.checkout` scope. In a deployment with `MCP_OAUTH_AS_GUEST_SUBJECTS=1`, the consent flow can issue a scoped guest identity without a buyer account login. Returning with the same subject and client permits access to that principal's checkout. Moving to another subject or client requires its own grants. Guest discovery is also available separately through the existing `/public/mcp` where enabled. [Resource server setup](../agent-checkout/MCP_OAUTH_FRONT_DOOR.md) · [Authorization server setup](../adr_mcp_oauth_authorization_server.md)

Set `PIVOTA_API_BASE` to the authorized staging commerce backend and supply its gateway service credential (`PIVOTA_API_KEY`). For merchant-by-market handoff decisions, the Cloud Run service account needs access to the backend ops route, with `PIVOTA_OPS_OIDC_AUDIENCE` matching the backend's `OPS_GATEWAY_OIDC_AUDIENCE`. For local development, that client also accepts a backend-issued `PIVOTA_OPS_ADMIN_TOKEN` through the secret environment. A missing or unavailable eligibility decision prevents checkout.

Configure the existing `CONFIRMATION_SECRET` from the gateway's secret store, stable across replicas. The strict kernel requires at least 16 characters, and the host checkout store uses a key derived from this secret for private checkout lookup and sealing. Rotating it changes the lookup key and prevents recovery of records under the former key. Coordinate existing-checkout recovery before rotation.

Set `DATABASE_URL` to the existing staging PostgreSQL database with the gateway migrations applied. The kernel uses `commerce_kv` for durable commerce state. When provisioning a fresh staging database, apply the kernel table with `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f safety-kernel/migrations/050_commerce_kv.sql`. For browser clients that send an Origin, `HOST_COMMERCE_MCP_ORIGINS` accepts comma-separated trusted origins. Server-to-server connections may omit Origin. These commerce flags also control existing gateway operations. Use a staging environment with the intended settings.

For a container, the repository's root `Dockerfile` installs the gateway and MCP package locks and starts `node src/server.js`. The existing `.github/workflows/build-gateway-image.yml` builds a commit-tagged image. In the sibling `pivota-backend` repository, `infra/gcp/deploy_gateway.sh staging <commit-sha>` is the operator's Cloud Run deployment path. Its default `CONFIG=preserve` keeps existing secret mounts and environment values, so the flags above require a separate staging configuration change. The load balancer in `infra/gcp/setup_load_balancer.sh` routes the commerce hostname to the gateway across all paths.

From the repository root, after configuring the gateway's database and merchant route, start the gateway.

```sh
npm ci
npm ci --prefix mcp-server
node src/server.js
```

Forward the HTTPS hostname above to the gateway. Check the protected resource document and challenge before connecting a host. A client without credentials should receive HTTP 401 and a `WWW-Authenticate` header pointing to the path-specific document.

```sh
COMMERCE_ORIGIN=https://commerce.example
curl -fsS "$COMMERCE_ORIGIN/.well-known/oauth-protected-resource/commerce/mcp"
curl -si -X POST "$COMMERCE_ORIGIN/commerce/mcp" -H 'Content-Type: application/json' -d '{}'
```

## Tools and eligible merchants

| Tool | Input and behavior |
| --- | --- |
| `search_products` | Supply a search query and two-letter destination market. Select using the returned product, merchant and variant references. Read `provenance` and `as_of` on each offer or variant. A Shopify search can return one featured shade. Use comparison to see the other returned variants. |
| `compare_offers` | Copy the selected search result’s `product_id` and its `merchant_id` whenever present. Supply the destination market and any selected variant reference. Use the reported matching and cost coverage to interpret the comparison. |
| `get_live_offer` | Supply the offer reference, market and quantity. For Shopify, select the exact shade or size and pass that variant’s `offer_ref`. The tool re-reads the native SKU in the buyer’s market. A group reference that needs selection returns `variant_required` with choices. |
| `prepare_checkout` | Supply the selected offer reference, market, quantity, expected unit price in minor units and a fresh idempotency key for the request. A supported merchant returns its prepared cart link and review steps. |
| `get_checkout` | Retrieve the principal's checkout by its checkout ID or the original idempotency key, including when the preparation response was lost. |
| `get_order_status` | Look up the principal's linked checkout or an order whose kernel ownership record matches the buyer, client and bound session. Older orders without that linkage are inaccessible. A merchant-hosted purchase can remain unverified, including after the buyer pays. |

With Shopify evidence, `status: live_verified` means Shopify returned the exact seller SKU, its current price in the market currency and an explicit sale-availability signal. With `available_for_sale`, report that Shopify lists the selected shade as available to buy. Exact units on hand, reservation, address-level delivery, tax, shipping and the final total still require seller evidence. A Shopify catalog offer keeps `checkout_path: discovery_only` and its product link opens a listing. A separate Pivota merchant cart route can return `checkout_handoff` after its own checks.

A checkout needs a destination covered by the existing market-currency mapping, an eligible single merchant, its exact variant and a positive merchant-by-market handoff decision. The configured merchant cart adapter must return a matching priced cart and a permitted continuation URL. Other offers can remain discoverable. Inventory, tax, shipping, delivered price and delivery timing can still require review on the merchant site. Only the buyer's actual order at the merchant can produce a confirmed purchase. [Existing storefront cart implementation](../../mcp-server/src/mcpStorefrontCart.js) · [Merchant pricing and URL checks](../../mcp-server/src/ucpMerchantDoorPricing.js) · [Purchasability rules](../merchant-purchasability-gate.md)

When configured, the existing partner-identity, storefront referral and handoff-record services carry attribution through checkout and reconciliation. Their flags include `PARTNER_IDENTITY_FORWARDING_ENABLED`, `AGENT_CHECKOUT_UCP_CART_ATTRIBUTION_ENABLED`, `AGENT_CHECKOUT_UCP_CART_REFERRAL_ENABLED` and `UCP_STOREFRONT_HANDOFF_RECORD_ENABLED`. Commission eligibility comes from the backend's partner/program configuration. A converted referral is evidence of seller activity. Only an authoritative linked order status or fulfillment can confirm the order itself. [Handoff records](../../src/services/storefrontHandoffRecord.js) · [Cart referrals](../../src/services/storefrontCartReferral.js)

## Local verification

From the repository root with both dependency locks installed, run the host gateway, catalog, checkout and transport tests. They use the repository's Node test runner and test-boundary fixtures.

```sh
node --test tests/host_commerce_gateway.node.test.cjs mcp-server/test/host*.test.js
```

Set `HOST_COMMERCE_TEST_DATABASE_URL` to a disposable PostgreSQL database with the `commerce_kv` migration to exercise cross-pool atomic claims in the same test run. Without this variable only that database test is skipped.

For a complete run without merchant or host credentials, run `node --test mcp-server/test/hostCommerceFlow.test.js`. Its SDK client searches for the fixture “Calm Serum,” compares the 30 mL variant, verifies the merchant's price, and observes a change from USD 27.50 to USD 28.00. After revalidation, preparing two units returns `handoff_ready` and a seller cart total of 5,600 USD minor units. The fixture continuation is `https://shop.example/cart/c/cart_1?utm_source=pivota`. Re-reading the cart by its original key recovers that selection, with the payable total still unknown and the order unverified.

## Reproduce a Shopify variant check

From the repository root, set `COMMERCE_MCP_URL` to the staging HTTPS resource and supply a guest or buyer's `COMMERCE_ACCESS_TOKEN` in the environment. With Bash or Zsh and `jq`, select one listing, one seller and one shade from the live results. Replace the placeholders with values from your own search.

```sh
export COMMERCE_MARKET=US
commerce() { node mcp-server/examples/host-commerce.mjs "$@"; }
listing=$(commerce search "<product name>" | jq -ce 'first(.products[] | select(.seller_domain == "<seller domain>"))')
product_id=$(jq -er .product_id <<<"$listing")
merchant_id=$(jq -er .merchant_id <<<"$listing")
offers=$(commerce compare "$product_id" "$merchant_id")
offer_ref=$(jq -er 'first(.offers[] | select(.seller_domain == "<seller domain>" and (.title | ascii_downcase) == "<variant title>") | .offer_ref)' <<<"$offers")
if [ -n "$offer_ref" ]; then
  commerce live "$offer_ref" 1 | jq '{status, provenance, as_of, unit_price, availability, quantity_verified, checkout_path}'
fi
```

A zero-match selection means this variant was unavailable from the current comparison. Use the new response's price, availability and observation time in each buyer conversation. This example creates no cart.

## Reproduce a handoff with an eligible staging seller

The private staging tag permits catalog verification and keeps merchant cart creation disabled. This example requires a separate eligible staging seller with live variant lookup, cart creation and a positive handoff eligibility decision. It uses the SDK's Streamable HTTP client. From the repository root, configure the HTTPS resource URL, buyer's country and an authorized staging OAuth access token in the environment. The token must belong to the same buyer and registered client across calls. Supply `COMMERCE_RECEIPT_EMAIL` through the environment only if the selected path needs a receipt address. The following commands assume Bash or Zsh and `jq`.

```sh
export COMMERCE_MCP_URL="$COMMERCE_ORIGIN/commerce/mcp"
export COMMERCE_MARKET=US
# COMMERCE_ACCESS_TOKEN is supplied through the staging secret environment.
commerce() { node mcp-server/examples/host-commerce.mjs "$@"; }
commerce search "lip tint"
```

Choose the product and merchant returned by search. Enter their exact identifiers on separate lines at the two reads below. Use a returned variant reference as the optional third comparison argument to narrow the results.

```sh
read -r PRODUCT_ID
read -r MERCHANT_ID
commerce compare "$PRODUCT_ID" "$MERCHANT_ID"
```

Choose an exact variant offer reference from those results for the buyer's selected seller. Enter it at the read below. Run preparation only when live verification offers checkout handoff and the buyer wants this selection. The sampled amount and currency come from the seller verification response.

```sh
read -r OFFER_REF
QUANTITY=1
LIVE_OFFER=$(commerce live "$OFFER_REF" "$QUANTITY")
echo "$LIVE_OFFER" | jq '{status, checkout_path, quantity, unit_price, destination_eligibility}'
```

```sh
# Guard the write if verification failed or the selected route only supports discovery.
if echo "$LIVE_OFFER" | jq -e '.checkout_path == "checkout_handoff" and .status == "live_verified"' >/dev/null; then
  VERIFIED_REF=$(echo "$LIVE_OFFER" | jq -er '.offer_ref')
  AMOUNT_MINOR=$(echo "$LIVE_OFFER" | jq -er '.unit_price.amount_minor')
  CURRENCY=$(echo "$LIVE_OFFER" | jq -er '.unit_price.currency')
  CHECKOUT_KEY=$(node -p 'require("node:crypto").randomUUID()')
  commerce prepare "$VERIFIED_REF" "$QUANTITY" "$AMOUNT_MINOR" "$CURRENCY" "$CHECKOUT_KEY"
else
  echo "The merchant has not verified this offer for handoff."
fi
```

Open the returned `continue_url` privately when state is `handoff_ready`. Stop at the merchant's review screen during staging tests. If the response is lost, retain `CHECKOUT_KEY` and recover the existing operation. Enter the recovered `checkout_id` at the read below to check for an observed seller order.

```sh
commerce recover "$CHECKOUT_KEY"
read -r CHECKOUT_ID
commerce order "$CHECKOUT_ID"
```

The host stores finalized checkouts and failed requests for 30 days. `expires_at` is Pivota's access deadline. The seller's own expiry is unknown unless separately supplied. With `AGENT_CHECKOUT_STORE_CART_IDEMPOTENCY_ENABLED=1`, recovery can read a merchant cart from the canonical ledger even when the worker stopped before writing the host receipt. If neither ledger has a seller cart ID, an ambiguous create remains pending and duplicate creation for that key is suppressed. Keep the receipt address and cart link private to the buyer.

## Grok Bot

1. In the desktop sidebar, open **Connect apps**, scroll down and choose **Add a custom connector**.
2. Name it **Pivota Commerce**. Select **Remote HTTPS** and enter the staging gateway URL ending in `/commerce/mcp`. Leave custom headers, client ID and client secret empty for dynamic registration. Save with **Add plugin**.
3. Open **Authenticate** and complete Pivota consent in the browser. In a new chat type `@` and select Pivota Commerce. The installed connector receives the server's shopping instructions at initialization.
4. To save the same workflow as a private Grok skill, paste the body of the bundled shopping skill into that chat and ask Grok to save it as **Shop with Pivota**. Use that name in a subsequent request. [Shopping skill](plugins/pivota-commerce/skills/shop-with-pivota/SKILL.md) · [Custom connector setup](https://docs.grok.com/grok-bot/computer-and-apps) · [Supported MCP features](https://docs.grok.com/grok-bot/mcp) · [Private skills](https://docs.grok.com/grok-bot/skills-routines-and-automations)

## ChatGPT and Dot

1. Open **Plugins**, select **+**, then **Add custom MCP server**. Enter **Pivota Commerce** for the name and describe it as a product comparison and merchant checkout service. Use the public HTTPS connection and the same complete staging URL.
2. Choose OAuth with dynamic client registration. Review the permissions, accept the connection warning, and choose **Create as a plugin**. Complete consent with the staging buyer or scoped guest. From the installed plugin, choose **Try in chat** to test in a standard hosted conversation. For Dot acceptance, open **Dots** in a Dot-enabled workspace and select the connector there. The workspace used for this verification displayed “Get your dot with Pro.” Use **Refresh** on the connection after changing schemas. [ChatGPT Plugins](https://chatgpt.com/plugins) · [Dots](https://chatgpt.com/dots) · [Connection and testing](https://developers.openai.com/plugins/deploy/connect-chatgpt)
3. For local testing with the bundled skill, use the supplied portable package and marketplace. Copy them to a local marketplace and replace the reserved example endpoint in that copy. From the repository root, set `COMMERCE_ORIGIN` to the real staging HTTPS origin and run the following commands.

```sh
export COMMERCE_ORIGIN
PIVOTA_MARKETPLACE=$(mktemp -d)
cp -R docs/host-commerce/.agents docs/host-commerce/plugins "$PIVOTA_MARKETPLACE/"
node - "$PIVOTA_MARKETPLACE/plugins/pivota-commerce/mcp.json" <<'JS'
const fs = require("node:fs");
const path = process.argv[2];
const origin = new URL(process.env.COMMERCE_ORIGIN);
if (origin.protocol !== "https:" || origin.hostname.endsWith(".example")) {
  throw new Error("Set COMMERCE_ORIGIN to your staging HTTPS origin");
}
const manifest = JSON.parse(fs.readFileSync(path, "utf8"));
manifest.mcpServers["pivota-commerce"].url = origin.origin + "/commerce/mcp";
fs.writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
JS
codex plugin marketplace add "$PIVOTA_MARKETPLACE"
```

Restart the ChatGPT desktop app, open the Plugins Directory, select **Pivota development**, and install **Pivota Commerce**. Keep the local marketplace directory while using the installation. Local marketplace availability depends on the client and workspace. Where the client requires a registered connector mapping, use its real `plugin_asdk_app…` ID from step 2 with the documented plugin-creator registration flow and include the supplied skill. Open the workspace’s Dot and check tool discovery and skill execution there. [Package format and local installation](https://developers.openai.com/plugins/build/plugins) · [Headless commerce guidance](https://learn.chatgpt.com/commerce/guides/build-a-plugin)

## Test the installed host

Use an authorized staging merchant and a known in-stock variant. Ask the host to find the product, compare exact variants for the buyer's country, verify one named merchant's current terms and prepare the selected quantity. Inspect the returned cart in the merchant browser and stop at review. Confirm that the item, quantity, price, country and outstanding shipping or tax match the response. Interrupt the flow and ask the host to recover it. Test a second buyer's inability to read the first buyer's checkout. Record tool names, safe references, states and validation results. Keep checkout URLs, tokens and payment details out of shared logs.

| Milestone | Evidence and outstanding work |
| --- | --- |
| Remote protocol | A real guest authorization and the SDK verified initialization, discovery of all six tools, and a scoped lookup at the staging HTTPS endpoint. |
| Grok Bot | Testing reached xAI sign-in. Installation, tool use and merchant browser continuation require an eligible signed-in Grok Bot account. |
| Hosted ChatGPT | The private cloud plugin completed staging guest OAuth. The initial standard-chat run used the indexed-only revision. |
| ChatGPT desktop | The desktop client installed the package in a disposable profile, completed staging guest OAuth and invoked the search tool using its native MCP client. |
| ChatGPT Dot | The workspace reached the Pro upgrade prompt. A Dot-enabled workspace is needed for the dedicated Dot tool test. Merchant browser review also requires an eligible seller. |
| Host payments | This connector hands the buyer a checkout URL. The merchant checkout owns authorization. Grok Link, Shop Pay and ChatGPT Wallet availability depends on the host, merchant and buyer. No host-wallet credential enters these tools. [OpenAI payment guidance](https://learn.chatgpt.com/commerce/guides/accept-payments) |
| Public directory | No submission or approval. Sections 3.5 and 5 of the guidelines require authorized integrations and place restrictions on unofficial connectors, eligible goods and checkout domains. Establish whether Pivota's merchant orchestration qualifies and whether each partner's merchant-hosted checkout satisfies the own-domain requirement. Native Instant Checkout eligibility requires separate partner review. [Plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines) |

The dedicated tag has its own issuer and audience. The shared staging gateway continues to serve its existing clients on their earlier revision.
