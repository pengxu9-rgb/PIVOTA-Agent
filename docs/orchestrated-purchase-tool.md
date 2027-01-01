# `start_purchase`: buying through a payment rail on the native MCP door

`start_purchase` opens one purchase for the signed-in buyer through the backend's rail-neutral create,
`POST /agent/v2/commerce/purchases` (pivota-backend `routes/agent_commerce_purchases.py`). The backend picks
the payment rail (Reap, or the A2A token rail) and the rail's own checkout agent places the order on the
merchant's checkout with the buyer's own card. Pivota never holds or moves the buyer's money and does not
ask for the buyer's card number.

Code: `mcp-server/src/orchestratedPurchaseTool.js`, `src/services/agentPurchaseCreateClient.js`, wired into
`mcp-server/src/commerceToolSurface.js` and `src/server.js`.

## ChatGPT discovery and purchase credentials

Connect to `https://commerce.mcp.pivota.cc/mcp` with OAuth. The anonymous
`https://mcp.pivota.cc/mcp` lists catalog tools only. Check authenticated
`tools/list` for both names and the URL fields, then test a read-only prepare.
### Opt-in native OAuth purchase access

The backend must already support hosted consent for OAuth purchases. Deploy the
worker guard and schema before allowing new purchases. Use a dedicated pilot
agent and a provisioned confidential client bound to that agent through the
backend's `scripts/agent_oauth_client.py`. Use the exact callback shown by the
ChatGPT connector. Enter the client credentials in Advanced OAuth settings and
authorize with a signed-in Pivota account. A guest grant cannot buy.

Configure `MCP_PURCHASE_CLIENT_ID`, `MCP_PURCHASE_AGENT_ID` and
`MCP_PURCHASE_RESOURCE=https://commerce.mcp.pivota.cc/mcp` on both services.
The gateway also needs `MCP_PURCHASE_ISSUER=https://api.pivota.cc` and a secret
binding for `MCP_PURCHASE_AGENT_KEY` scoped to that partner. Keep the key,
client secret and tokens out of prompts and logs. Enable
`MCP_PURCHASE_OAUTH_ENABLED=1` on the backend first, then on the gateway.
The normal purchase, consent, worker and pilot gates below still apply.

After refreshing ChatGPT tools, run prepare with a known US variant. Require
`consent_mode=hosted`, `consent_required=true` and the backend's
`consent_version`. Show the selection and price. Only after confirmation,
echo that version unchanged, omitting `payment_preference`. This is the offered
version. Only the buyer can accept on AgenPas. While `tools/list` offers
`collect_shipping`, send it as `true` without an address or email and the buyer
enters both on AgenPas ([Optional hosted shipping](#optional-hosted-shipping)).
Otherwise send the address and email. Catalog-ID starts are outside this OAuth flow.
A new start with stale terms must be prepared again. For uncertain starts,
retry the exact request and key before changing anything. Keep the client and
credential binding active while purchases are open so the same owner can poll.

Ordinary partner JWT starts still require a verified prior acceptance record.
Never infer acceptance from a price confirmation.

### Additional approved OAuth clients

**Never add a previously used client ID to `MCP_PURCHASE_CLIENTS_JSON`, even
if the client is confidential.** Provision a fresh, dedicated confidential
registration before its first grant. Otherwise earlier account-backed grants
for that client could gain purchase access.

Keep the existing ChatGPT settings. Leave `MCP_PURCHASE_CLIENTS_JSON` unset
for a code-only release. Both services use the same optional list of
`[client_id, agent_id, key_suffix]` tuples. These example IDs are fictional.

```json
[
  ["mcpc_example1", "agent_example1", "GROK"],
  ["mcpc_example2", "agent_example2", "GEMINI"],
  ["mcpc_example3", "agent_example3", "MUSE"]
]
```

Use a unique client, agent and suffix for every row, excluding ChatGPT's
reserved client and agent. IDs match `[A-Za-z0-9_-]{1,128}`, suffixes match
`[A-Z][A-Z0-9_]{0,31}`. At most 64 rows and 32768 UTF-8 bytes are accepted.
An invalid list disables all extra mappings. For GROK, bind only that agent's
API key to `MCP_PURCHASE_AGENT_KEY_GROK` in the gateway's secret store. Apply
the same convention to each suffix. A missing or reused key disables the
affected extra clients. The client secret belongs in the host's secure OAuth
settings and its hash in the authorization server. Keep all credentials out of
the list, prompts, logs and PRs.

1. Review and deploy the backend and then the gateway via merges to main
   and the triggered workflows. Preserve existing settings. Confirm ChatGPT
   still works before adding any client.
2. For each approved host, provision a fresh confidential registration and
   a dedicated active pilot agent through the backend runbook
   (`docs/mcp_purchase_oauth.md`). Use the exact HTTPS callback given by the
   host, S256 PKCE, the native resource and `pivota.checkout`. Only enable
   hosts that support the flow. Public registration alone is insufficient.
   In production, an approved `agent_purchase_access` row (migration 333)
   satisfies both A2A and dynamic purchase eligibility when the backend has
   `AGENT_PURCHASE_ACCESS_READ_ENABLED=1` and a usable production snapshot.
   The independent overrides are `A2A_RAIL_PILOT_AGENT_IDS` for A2A and
   `AGENPAZ_DYNAMIC_PURCHASE_AGENT_IDS` for dynamic purchases. Without table
   approval, dynamic purchases require membership in both lists. Agent status,
   applicable caps and seller exclusions still apply.
   Existing partner JWT access is independent. Review caller limits for
   `oauth:https://api.pivota.cc#<client_id>` in
   `MCP_CALLER_LIMITS_OVERRIDES_JSON`. Without an exact entry, the client
   also shares the unregistered OAuth tier.
3. Use reviewed configuration changes, backend first. Test one host at a time
   with a real buyer sign-in. Inspect both purchase tools in the native client's
   list, the full address schema and the approval prompt policy. Additional
   clients advertise `destructiveHint: true` on start. Run only the same
   read-only preparation as ChatGPT during verification. Never infer product
   support from the suffix or a direct HTTP test.
4. Discovery evaluates the gateway configuration and grant. The backend checks
   the live registration and agent key on every purchase operation. To revoke
   urgently, disable the registration in the backend and remove the gateway
   binding to stop advertising the tools. Drain open purchases before routine
   rotation. Replacing a client changes ownership.

## Switches (all default off)

| Switch | What it does |
|---|---|
| `ORCHESTRATED_PURCHASE_TOOL_ENABLED` (gateway, read per call) | Lists and serves `start_purchase` on the native MCP door (`/mcp`). Off: not listed, and a call is an unknown tool. The UCP door never lists it. |
| `AGENT_PURCHASE_ORDER_READ_ENABLED` (gateway) | Lets `get_order` read the purchase back. **Required**: `start_purchase` stays dark unless this is on too, because a purchase it opened must be one the agent can poll. |
| `AGENPAZ_ORDER_HISTORY_ENABLED=1` (gateway and backend) | Enables recent receipt lookup for eligible signed-in buyers. The gateway also requires `AGENT_PURCHASE_ORDER_READ_ENABLED`. |
| `AGENPAS_CHAT_DELIVERY_ENABLED` (gateway and backend) | Lists and serves `add_delivery_details`: the buyer's email and address from the chat, for a purchase that is already open. In effect only while the buyer's page shows both and lets the buyer change them. See [`add_delivery_details`](#add_delivery_details). |
| `PAYMENT_ORCHESTRATOR_ENABLED`, `AGENT_PURCHASE_LEDGER_ENABLED` (backend) | The backend's create and read doors. Off: the create answers 404, which this tool reports as an unknown outcome. |
| Backend rail dials (`A2A_RAIL_*`, `REAP_AGENTIC_*`) | Which rail may take the purchase; see the backend router. |

## The call

Required: `idempotency_key`, `merchant_id`, `product_id`, `quantity` (1–10), `expected_unit_price_minor` and
`expected_currency` (the price SHOWN to the buyer), `consent_version` (the terms the buyer accepted),
`shipping_address` (`name`, `phone`, `address_line1`, `city`, `country`; optional `address_line2`, `state`,
`postal_code`). Optional: `variant_id` (required when the product has more than one variant),
`customer_email` (ignored when the verified credential attests one), and one way to say how to pay:
`payment_preference.rail`, or, while `START_PURCHASE_PAYMENT_METHOD_ENABLED` is on, `payment_method` in its place.

`payment_method` is how the buyer SAID they want to pay: `{"type":"card","network":"visa"}` (or `mastercard`), or
`{"type":"wallet","wallet":"shop_pay"}`. It names no partner: Pivota picks who takes the payment, and neither the agent
nor the buyer is told. Send it only when the buyer said it; keep it unchanged on a retry. It is not the buyer's proof:
that is the card they add and the approval they give on the buyer page. When nothing takes it, the call opens nothing
and answers `OPERATION_NOT_ALLOWED` with `detail.refusal_code: payment_method_not_available` and, when there are any,
`detail.payment_methods`, the ways to pay available instead. If the buyer then adds a card of another kind that can't be
used, the purchase ends before anything is charged and the page sends them back to the chat to choose another card.
The switch changes what every agent is shown, and decides the listing only: a call that sends `payment_method` is passed on either way, so a retry after the
switch goes off still finds its purchase. Deploy the backend that reads the field first, and turn its
`PAYMENT_METHOD_CHOICE_ENABLED` on before this switch. To go back, turn this one off first.

**What arrived** is one log line per `start_purchase` call, `event: "start_purchase_arguments"`, before anything is refused: `fields`,
the names of our own arguments that were in the call, `unknown_fields`, how many others were (a number: their names are the caller's
text), and `payment_method` as our own two words (`card:mastercard`, or `unreadable`). Never another value. A client may reach us
through an app service that keeps a copy of our tool list and leaves out, without an error, an argument the list does not show
(seen on 2026-12-24): then the name is missing here, and the purchase opens as if nothing had been said.

With the switch on, `payment_preference.rail` is not listed (it names partners). A caller that still sends it on a catalog
start is answered as before; a product link refuses it, as before.

`shipping_address.phone` is in international format for every country: `+`, the country code, then the number
(`+14155550100`, `+6561234567`). Ask the buyer for a missing country code; do not guess it. A route that needs it
refuses the call with `refusal_code: invalid_address` and `field: shipping_address.phone`, and opens nothing.

It needs the verified buyer and session (as every user-scoped op), and the caller's agent API key plus the
buyer's `X-Agent-User-JWT` for the backend (the internal key is never substituted).

What the tool derives itself, never from the caller: the storefront host and the catalog key, from OUR catalog
row (the Reap lane's cart-link row rules, `resolveCartLinkPurchaseRow`), which must also list the selected
`variant_id`. The variant goes to the backend as that storefront id (`variant_id`), never as a sku key spelled
here: the backend resolves it to the catalog's own sku, however the catalog spells that variant. The shown price
is sent as given and judged by the BACKEND, after its idempotency lookup: a retry of an unknown outcome
replays the original purchase even if our price moved in between, and only a new attempt is refused
(`PRICE_CHANGED`). The tool deliberately does not refuse a price itself: that would answer the retry
"price changed" without asking, and an agent would re-quote and buy twice.

## The answer

Exactly the shape `get_order` returns for a purchase (`order_id` = the `pp_` id, `status`,
`next_action.action_url`, …), so the agent polls with `get_order`. Neither answer names the payment provider: the
backend read's `rail`, `executor`, `rail_purchase_id` and `rail_state`, the rail body's own `detail.id` and
`detail.state`, and any key named after the provider (`detail.reap_*`) are used inside the gateway (the AgenPaz link,
the reconciliation hold) and dropped on the way out (`partnerPurchaseAnswer` in mcp-server/src/commerceToolSurface.js). When `next_action.action_url` is present, the
buyer must open it (add a card, or approve the purchase). If the purchase was opened but could not be read back
yet, the answer carries the rail id with `status: "accepted"` and `read_pending: true`; poll it with get_order.

## Finding a receipt

When the buyer has a purchase ID, call `get_order` directly. When they need help finding
it, `list_recent_orders` on native `/mcp` reads completed A2A purchases for the current
app and buyer. Both tool discovery and each call require a registered `pilot` or
`pilot_open` partner and current buyer eligibility. Use the authenticated partner key
and verified buyer JWT, or the bound native OAuth client with `pivota.checkout`.
Review, guest, sandbox and discovery sessions cannot list receipts. Known-ID recovery
keeps its existing permissions when history access is closed.

Call with `{}` for the five most recent receipts. The only options are integer
`limit` (1–10) and `before` (the last response's `next_before`, a `pp_` handle).
A null cursor ends pagination. The gateway makes one uncached GET to
`/agent/v2/commerce/purchases/history/recent`. The response has an `orders` array and
`next_before`. Each receipt contains `order_id`, `status`, `merchant_domain`,
`product_name`, `variant_title`, `quantity`, `currency`, `final_total_minor` and
`placed_at` in UTC. Item names and variants can be null.

`completed` confirms placement only. Ask the buyer to choose if several receipts
match, then call `get_order` with the selected ID for current details and an eligible
private receipt link. Restart at the first page if a cursor is invalid. An empty
page or a failed lookup cannot establish that checkout failed. Never start another
purchase to recover a receipt.

## Confirmation and later shipping questions

The confirmation page always shows purchase facts only, even if the buyer reopens it
after delivery. A shipping charge is a payment fact. Never render a shipment state,
package card, delivery estimate or unavailable message on confirmation or preview.
An agent can hold the buyer’s receipt link. The bearer receipt therefore
withholds merchant order destinations. Only a signed-in Shop Pay buyer with
a matching purchase session can see a vetted store link on that receipt.
Keep merchant destinations private when answering in chat or replaying a purchase.

A2A can return a checkout reference that differs from the number in the store email.
Use **Checkout reference** for this untyped value, even if it looks numeric. Never
convert identifiers or match orders by this value. [Shopify explains when the two
numbers are assigned](https://help.shopify.com/en/manual/fulfillment/setup/order-status-page/order-confirmation-numbers).
Use the original purchase handle to recover the receipt. A later store order number
requires a verified mapping from the original checkout, store and stable order ID.

Set `AGENPAZ_ORDER_TRACKING_ENABLED=1` on the gateway and backend for agent reads.
This is independent of recent history and defaults off. For a completed A2A reply,
the pilot marks an available `order_reference` as `order_reference_kind=checkout_reference`.
Checkout and idempotent replay never include shipment data. Only use `get_order` to
discuss shipment status when the buyer asks. If the buyer just completed payment,
confirm placement and supply the eligible receipt.

- For `receipt_only` or a legacy `store_link` result, suggest the store’s
  confirmation email. Both leave delivery unknown. Do not promise an A2A
  receipt button or paste a merchant bearer URL into chat.
- For a future approved `automatic` source, use only reported package facts. Quote
  the last event time when stale, omit estimates and identify partial deliveries.
  Never infer delivery from a completed purchase, a label or the passage of time.
- No live shipment provider or outbound notification is configured in this change.

## Errors

| Error | Meaning |
|---|---|
| `OPERATION_NOT_ALLOWED` / `purchase_not_available` + `refusal_code` | Our catalog row cannot be bought this way (e.g. `variant_required`, `variant_unresolvable`, `native_row`). Nothing was sent for THIS call; its `recovery` warns that if it retries an earlier call whose outcome was unknown, that purchase may still exist. |
| `PRICE_CHANGED` / `purchase_price_changed` | The backend: the price is no longer the one shown, for a new attempt. |
| `OPERATION_NOT_ALLOWED` / `purchase_refused` + `refusal_code` | The backend definitely opened nothing (e.g. `merchant_not_eligible`, `consent_required`, `amount_over_limit`). The A2A door's market refusals carry their own message and recovery: `shipping_country_unsupported` (the purchase can't ship to that country on this route; answered as `MARKET_NOT_SUPPORTED` instead whenever the backend names the countries it ships to, see below, so here only when it names none) and `shipping_market_unknown` (no address, and the currency names no single market). Both say this call opened nothing, and both recoveries say to check, with get_order, a purchase an earlier unknown-outcome call may have opened before starting another: the backend's key-replay check is an unlocked read, so a concurrent call with the same key can open a purchase while this one is refused. Only the country refusal then offers a new idempotency_key, and only if the buyer wants that. |
| `OPERATION_NOT_ALLOWED` / `purchase_idempotency_conflict` | This key already opened a purchase, for details that no longer match the call. The details this tool sends include facts it fills from OUR catalog row, so a retry of an unknown outcome conflicts when that row changed in between: the purchase may exist. When the backend names that purchase, `detail.purchase_id` carries it (the caller's own; read it with get_order). Check it before starting another; a new key only for a different purchase. (Deliberately not the kernel's IDEMPOTENCY_CONFLICT, whose generic words are about a missing key or one another request used.) |
| `OPERATION_NOT_ALLOWED` / `purchase_in_progress` | This buyer already has a purchase of this item that was paid or may have been (it is placing, or held for a check), so this call opened nothing, whatever its key. `detail.purchase_id` names it (the caller's own): read it with get_order and tell the buyer where it stands. Not a retry case, and a new key is not a way around it: it would be a second payment. Once that purchase has completed or failed, a new one can be started. |
| `OPERATION_NOT_ALLOWED` / `purchase_unavailable` + `refusal_code` | The backend door is dark (`not_available`) or an explicit rail choice cannot be honoured (`not_available_on_this_rail`). Repeating the call cannot help; an earlier unknown-outcome purchase may still exist. |
| `OPERATION_NOT_ALLOWED` / `agent_api_key_required` | This door has no agent key + buyer token to send. |
| `OPERATION_NOT_ALLOWED` / `caller_credentials_rejected` | The backend refused the caller's credentials (401), before any write. |
| `CHECKOUT_OUTCOME_UNKNOWN` / `purchase_outcome_unknown` | Anything else (timeout, 5xx, a malformed answer). The purchase MAY exist: retry the exact call with the same `idempotency_key` (it replays the original on its original rail); never start another. |

The tool's backend idempotency keys are namespaced (`mcp-purchase-v1-…`), so a key used on another tool or door
is a different attempt. For the same reason the backend's `409 opened_on_another_rail` (the Reap route's answer
for a key that opened a purchase on another rail) cannot reach the UCP Reap lane through this tool; if it ever
did, the Reap client reads it as an unknown outcome, which never opens a second purchase.

Parity note: a Shopify row goes as `item_source: "cart_link"` (the backend's cart-link lane accepts Shopify and
external-seed rows), while the UCP Reap lane sends a Shopify row through Reap's variant lane by default.

## Native product-link pilot

Enable the backend preparation endpoint first (`AGENT_PURCHASE_LINK_PREPARE_ENABLED` and its
purchase, pilot and worker gates). Set gateway `AGENT_PURCHASE_LINK_ENABLED=1` only for an
environment with the two original purchase switches, working AgenPaz links, consent enabled
and the pilot rail served. Otherwise `prepare_purchase` is absent and `start_purchase`
lists its original ID schema. Those page checks decide listing only: while the gateway switch
and the orchestrated tool are on, a URL-shaped `start_purchase` (and its `collect_shipping`,
while the hosted shipping switch is on) is still accepted and sent to the backend, so an
identical retry of an unknown outcome is never refused locally because a page check flipped.
Remove the gateway switch to stop URL starts. Leave reads and
workers on for purchases in flight. Resolve uncertain attempts before changing the gateway
switch or credential configuration, since a disabled URL tool cannot replay them.

The local buyer page must have distinct `AGENPAS_INTERNAL_READ_KEY` and
`AGENPAS_INTERNAL_CONSENT_KEY` values of at least 32 characters, a nonempty
`AGENPAS_HOSTED_HOSTS` allowlist and valid legal hosts. Disable development fixtures.
Before enabling the pilot, check that the configured public origin serves the page,
the backend accepts both dedicated keys, and the terms and payment pages use the
allowed hosts. The tool checks local configuration and cannot verify remote readiness.

The native `/mcp` tools use the existing authenticated partner key and signed buyer JWT.
The partner's server keeps the key. Neither the public reader nor UCP lists this tool.

For an API-key partner with the live storefront switch on outside sandbox, a URL alone can start
discovery. Quantity defaults to one and the market defaults to US. For Shopify use US/USD, CA/CAD,
HK/HKD or JP/JPY where enabled. For other storefronts use US/USD. After `selection_required`, ask
the buyer to choose and call `prepare_purchase` again with the returned URL, exact variant ID and
same market. Only the fresh selection can be used for the subsequent purchase approval.
An unambiguous embedded Shopify variant selects that variant directly.

Every hosted OAuth client can discover options the same way, US/USD only and with `merchant_domain`,
`quantity` and `market_country` still required. `selection_required` carries no selection and no
`consent_version`. Both come with the exact variant's own `prepare_purchase`. Pass the returned `consent_version`
unchanged. Only the buyer accepts terms. The hosted picker and `collect_shipping` remain US-only.
A hosted link with a prefix, or with a Shopify field such as `ref` beside its variant, counts only for a store that the
backend proves is Shopify.

1. Call `prepare_purchase` with the buyer's chosen item. For example

   ```json
   {"merchant_domain":"shop.example","product_url":"https://shop.example/products/item?variant=111","variant_id":"111","quantity":1,"market_country":"US"}
   ```

   The response's `selection` includes `merchant_domain`, `product_name`, `variant_title`,
   `variant_id`, `quantity`, `market`, `currency` and `unit_price_minor`. The backend checks
   existing product and variant evidence. No new product is imported. Price excludes tax
   and shipping. This read creates no order and reserves neither stock nor price.

2. Confirm the exact seller, product, variant, quantity and price with the buyer. For
   `start_purchase`, replace **both** catalog IDs with the original `merchant_domain` and
   `product_url`. Send the exact `variant_id` and `quantity`, `expected_unit_price_minor`
   and `expected_currency` from the selection, consent version and one new idempotency key.
   Supply the buyer's email and complete US shipping address or use the hosted shipping
   option below when listed. Omit `market_country` and `payment_preference`.
   The backend rechecks the selection on a new start. The preparation result grants no
   authority. An unknown outcome requires the identical start request with its original key.
   Never switch to catalog IDs, another payment method or a new key to recover it.

3. Continue with the existing buyer page and `get_order`. Open the signed AgenPaz URL
   with its fragment intact in an in-app browser tab (SFSafariViewController, Chrome Custom
   Tabs), which keeps the buyer in your app, or in the phone's default browser. Never use an
   iframe or an embedded WebView: passkeys may not load there. Treat the URL as a buyer credential.
   If `reconciliation_required` is true or `retry_allowed` is false, keep polling that same
   purchase and escalate unresolved cases. Never submit another purchase.

### Links as buyers paste them

With `AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED=1`, outside the partner sandbox, `prepare_purchase` and `start_purchase` reduce
a pasted link to the product's own address before the existing URL checks, which all still apply (`src/services/pastedProductLink.js`).
`read_storefront_product` always does. The result does not depend on the calling agent.

- Advertising and affiliate fields (`utm_*`, `gclid`, `cjevent` and the others named in the module) and page-section anchors are dropped. A value
  holding `;` or `?` is refused, since it can start another field.
- Our own click tag (`pvt_click_id`, `pvt_rk`) is dropped too: it stands on store links that we handed out ourselves. An option
  inside such a link came from a listing, so it is not taken as the buyer's choice. Without that option the page is the same
  product on Shopify only, so it counts only for a store the backend proves is Shopify.
- On a Shopify path, `variant=<id>` supplies the variant for a read or a preview. `start_purchase` never takes a variant from
  the link: send the approved `variant_id`. Two different IDs are refused, except in a link with our own click tag: the one
  in it came from a listing.
- On a Shopify path, Shopify's own fields (`ref`, `_pos` and similar), a matching `country` or `currency`, a language or
  collection prefix and the buyer's own market prefix are dropped too (`/en-us/collections/a/products/x` is `/products/x`).
  Another country's prefix, `country` or `currency` is refused. `/de/` can be German or Germany, so it is dropped only when
  the caller names the buyer's market. These parts mean nothing on Shopify only. The shorter address counts only for a
  store the backend proves is Shopify, and never carries another platform's SKU.
- Any other field is refused, not dropped, because it can choose a colour or size.

A link the URL checks already accept is sent exactly as it always was. The backend keys a purchase to its request, so a retry
must stay the same request. For such a link with a prefix and a separate `variant_id`, `prepare_purchase` asks once more at
the product's own address, and only when the backend refused the first address without a reason from the store.
It also asks once more, with the slash, when a slash at the end was dropped and the page says that this is not its address.
And when a Shopify shop answers at another address of its own site (`www.` added or left out, or a site that a brand builds itself
beside its `checkout.` address), the backend refuses with `seller_identity_unverified` and names the shop's main address as
`main_host`. `prepare_purchase` and `read_storefront_product` then ask there once. The answer carries the `product_url` and the
`merchant_domain` to start the purchase with. `start_purchase` never asks twice: it says to call `prepare_purchase` first.

A product name may hold a word like `basket`, `order` or `login` (`/products/basket-tote`). A name made only of such words
and numbers (`/products/cart-add`, `/products/order-1234`) is refused.

If `prepare_purchase` returns a `product_url`, use it in `start_purchase`. Start never drops a prefix itself: it answers
that the prepared address is needed. After a rollback, a purchase that was started from a link only this version accepts
can still be retried: send the product's plain address with the same `idempotency_key`.

A read answers a refused link with `readable: false`, one of `link_invalid_url`, `link_unsupported_path`,
`link_unknown_parameter`, `link_market_conflict` or `link_variant_conflict`, and a message with the next step. Prepare and
start answer `INVALID_ARGUMENTS` with the same message. Nothing is contacted. An unsupported market stays
`MARKET_NOT_SUPPORTED`, whatever the link says.

When the caller named an exact variant and the store's page still lists several, prepare reports `checkout_unverified`,
not `product_ambiguous`: the buyer has already chosen.

Hosted clients cache tool schemas. After this change, refresh the connector's tools so that `prepare_purchase` no longer
lists `variant_id` as required. A client with the older schema keeps working with exact variants.

### Storefront product links and retry guidance

With `AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED=1`, the same URL checks apply to
ChatGPT purchase OAuth and approved partners with signed buyer JWTs. Deploy the
matching backend first. Refresh ChatGPT's connector tools after the gateway
rollout so both schemas advertise `^[A-Za-z0-9_-]{1,64}$` for `variant_id`.

For a supported product page use the exact public item ID, SKU or UUID as a
string. Preserve case, leading zeros and punctuation. The ID must contain a
letter or nonzero digit. Shopify variant IDs, native WooCommerce product and
variation IDs, native BigCommerce form IDs and catalog variants keep their
numeric rules.
The separate Shopify picker and basket tools retain their original selectors.
New non-Shopify storefronts use one unit and US/USD. A valid URL and ID let the backend
check an offer. The seller, item, price and checkout still need independent
verification. No agent can pass a cart, checkout URL or session in the request.

For example, an approved partner can check a product-page URL like this one.

```json
{"merchant_domain":"shop.example","product_url":"https://shop.example/product-page/soap-dish","variant_id":"KRP01076","quantity":1,"market_country":"US"}
```

- `STORE_CHECK_RATE_LIMITED` includes `error.detail.retry_after_seconds` (1 to
  86400) for a verified store check cooldown. Wait at least that long. After an
  uncertain earlier start, check `get_order` first. Retry only the exact same
  attempt using its original idempotency key. The gateway never retries for you.
- `row_variant_unverified` may include `error.detail.verification_reason` such
  as `store_timeout`, `variant_mismatch`, `price_unverified` or `checkout_disabled`.
  No purchase should start without an exact successful preview and buyer approval.
  A generic HTTP 429 cannot establish that a start failed before a write.
- When the call named an option and the store does not confirm it (no
  `verification_reason`, or `variant_mismatch`), `recovery` says how to go on:
  call `prepare_purchase` without `variant_id` (and without `?variant=` in the
  link) to list what the store sells now. An option number from a search can be
  outdated. `read_storefront_product` says the same in `message`.

HTML cart building and private browser checkout have separate settings.
See [the browser checklist](guest-browser.md) for controlled testing.

### `MARKET_NOT_SUPPORTED`

A product-link call (`prepare_purchase`, `create_product_selection`, or `start_purchase` with `product_url`)
whose country, market or currency is well formed but not one this lane serves is refused with
`MARKET_NOT_SUPPORTED`, not `INVALID_ARGUMENTS`. Nothing is opened. It fires when every problem in the call is
of that kind:

- `market_country` (prepare, create_product_selection) or `shipping_address.country` (start): exactly two
  letters, any case, that are not a served market (`GB`, `gb`). Another spelling of a served code (`us`) or a
  padded value (` gb `) is still `INVALID_ARGUMENTS` (create_product_selection: `invalid_request`), as the
  backend reads it;
- `expected_currency` (start): three upper-case letters that are not a served currency (`GBP`);
- the backend's own refusal (`market_not_supported`) for a market its A2A rail has not switched on;
- on a catalog-ID `start_purchase`, the A2A door's `shipping_country_unsupported` when the backend names the
  markets it ships to: `field` is `shipping_address.country`, and `detail.markets` (the same list as
  `supported_markets`) is kept. Without those markets it stays `purchase_refused` (below).

A missing or malformed field anywhere in the call keeps `INVALID_ARGUMENTS`, listing every problem. The tool
result is `isError` with `{"error": {"code": "MARKET_NOT_SUPPORTED", "message", "retriable": false, "detail",
"recovery"}}`, and `detail` is:

| Field | Meaning |
|---|---|
| `code` | `MARKET_NOT_SUPPORTED` |
| `field`, `value` | The first unsupported argument and its code, upper-cased (`shipping_address.country`, `GB`). |
| `supported_markets` | The markets served for this client and operation. When the backend refused, its list: the A2A markets switched on whose currency its rail reads (`served_markets`). When the gateway refused before calling, the gateway's product-link markets (`LINK_MARKETS`). The two can differ while the backend serves a market the product-link lane does not take yet. |
| `supported_currencies` | Present when a currency is named: the currencies of those markets. |
| `problems` | Every unsupported argument, `[{field, value}]`, first one first. |

Do not retry for that market: tell the buyer, and buy only for a market in `supported_markets`. On the catalog-ID
country refusal the recovery is that door's: check first with get_order, and start again with a new
idempotency_key only for an address in `supported_markets` the buyer chooses.

Each request selects one product. Shopify requires a numeric variant ID. First-sight links take one unit.
Use a clean HTTPS product page. A locale or collection prefix and matching `variant`
query or fragment are supported. Standard UTM, gclid, fbclid and srsltid parameters are stripped.
Other parameters and checkout URLs are refused. The gateway never visits the URL. It sends
a product selector to the fixed private backend, which must resolve the merchant itself.

The pilot adapter checks the backend's internal `execution_rail` against its only current
capability (A2A) and constrains the existing create endpoint to that same capability.
It sends `source: "link_policy"` internally so the backend enforces the pilot gate
and records the orchestrator's routing decision without attributing it to the buyer.
There is no automatic fallback. Extending pilot coverage requires matching preparation
and execution support. Catalog ID starts retain their existing payment preferences.

### Optional hosted shipping

If the authenticated app does not have the buyer's contact details, confirm US delivery
with the buyer. When `tools/list` advertises `collect_shipping`, send `true` on a
product-link start and omit both `customer_email` and `shipping_address`. For example,
after the buyer confirms a selection priced at USD 12.34 and accepts the purchase terms

```json
{
  "merchant_domain": "shop.example",
  "product_url": "https://shop.example/products/item?variant=111",
  "variant_id": "111",
  "quantity": 1,
  "expected_unit_price_minor": 1234,
  "expected_currency": "USD",
  "consent_version": "example-v1",
  "idempotency_key": "replace-with-unique-attempt-key",
  "collect_shipping": true
}
```

Every caller of the product-link lane can use it: a direct partner with an API key and a
verified buyer JWT, and every signed-in host on the OAuth door (ChatGPT, Claude, Gemini,
Grok, Meta AI, Chance or any later registration). Nothing is set per host.

Signed-in hosts get one flat schema, since some hosts and model APIs refuse or drop a
top-level `oneOf`: `collect_shipping` is a plain optional boolean and `shipping_address` is
no longer required. The rule between the two is in the description and checked by the
tool. A start with both, or with neither, is refused by field name with what to send
instead, and nothing reaches the backend. For these hosts only, `null` (or `false` for
`collect_shipping`) counts as not sent, because some send every listed field. Direct
partners keep their existing schema and checks.

The same agent and verified buyer are required. The tool sends the consent version
alone in `buyer`, even when the verified credential contains an email. The backend
infers the market from USD and checks the address against that market. Send the buyer
to the signed page. They accept the shipping step's terms there before they provide
contact details. Poll the same purchase for progress. Keep the original request and
key on retries. Never resend with a different contact mode or payment method.

This option defaults off. Enable backend shipping capture first, including
`A2A_SHIPPING_CAPTURE_ENABLED`, internal reads, the checkout and token steps, and a
working consent gate and writer. Check that the buyer page can read, record consent
and submit a US shipping address. In addition to the product-link requirements,
the gateway requires `AGENPAS_COLLECT_SHIPPING=1` and
`AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED=1`. All other starts still require
the usual shipping address.

Turn on in this order, one at a time:

1. `A2A_SHIPPING_CAPTURE_ENABLED` on the backend worker, then on web. With web first, the
   worker ends each waiting purchase at its next poll. Both need the settings above, and
   both start-up lines must say `shipping_capture=on`.
2. `AGENPAS_COLLECT_SHIPPING`, the page's form.
3. `AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED`, the tool's `collect_shipping`.

Turn off in reverse: the tool switch first, wait 30 minutes so open purchases can finish,
then the page's form, web and the worker. Never leave the tool switch on while the page's
form is off. A host with a cached schema can still open a purchase then, its page has no
form, and only `add_delivery_details`, where it is on, can add the address to that purchase.

A backend without the signed-in change answers a signed-in start without an address as not
available, so release the backend first. These settings apply to every caller at once.
Hosts cache tool schemas: refresh the connector afterwards. A host with the older schema
keeps sending the full address, which works as before.

To stop new attempts, pause app submissions and keep capture, page, consent and
polling available while previously opened purchases finish. Resolve unknown results
with identical retries before removing the hosted shipping switch. When that switch
is off, the gateway rejects `collect_shipping` even on retries. If the backend stops
accepting new attempts first, keep the gateway switches on for same-key recovery.
Do not disable the shipping form or backend capture for in-flight buyers.

### `add_delivery_details`

The buyer may give their email and address in the chat or on the AgenPaz page, whichever they like, also after the
purchase was opened without them. While `next_action.kind` is `shipping_address`, the agent sends what the buyer said:

```json
{
  "order_id": "pp_0123456789abcdef01234567",
  "customer_email": "buyer@example.test",
  "shipping_address": {
    "name": "Example Buyer", "phone": "+14155550100", "address_line1": "1 Example St",
    "city": "Example", "state": "CA", "postal_code": "00000", "country": "US"
  }
}
```

Send either field alone when the purchase has the other one. The answer is the purchase, as `get_order` gives it, with
`delivery_details`: `added`, or `already_saved` when the purchase had exactly these (the same call again is safe).

- **It fills what is missing and never replaces anything.** If the buyer already entered an address on the page, or another one
  was added before, the answer is `OPERATION_NOT_ALLOWED` / `delivery_details_already_set` and nothing changes. Only the
  buyer changes details that are there, with "Change" on their page, until they approve.
- **The buyer sees both before approving.** An address can be heard wrong in a chat, so the tool exists only while the page
  shows the email and the address and has "Change" (`AGENPAS_DELIVERY_CHANGE_ENABLED`, [agenpas.md](agenpas.md#ship-to)).
  Turn any of that off and the tool is unknown again.
- The card, the terms, the approval and the passkey or wallet stay on the page.
- The purchase's country was fixed by its price: another one is refused by field name. So is anything the backend finds
  missing or wrong, always as the field and never with its value. Nothing the buyer said is logged or answered back.
- Other refusals: `QUOTE_NOT_FOUND` / `order_not_found` (no such purchase of this buyer), `delivery_details_closed` (it does not ask any more), `purchase_ended`, `shipping_country_unsupported`,
  `not_available`. `MERCHANT_UNAVAILABLE` / `delivery_details_unknown` means it may have been saved: send the same call again.

Who may call it is who may call `start_purchase`, for the same buyer's purchases. While it is listed, the purchase tools tell the
agent to offer both ways; while it is not, they say what they said before, and a host that may not buy is not told of it.

Turn on, each its own step: "Change" on the page first, in its own order (agenpas.md); then `AGENPAS_CHAT_DELIVERY_ENABLED`
on the backend, then here. Turn off in reverse. Hosts cache tool lists: refresh the connector afterwards.

### AgenPaz eligibility for US storefront links

The native MCP tools use the same product-link contract for ChatGPT OAuth and
approved partner agents such as Chance.ai. A partner still needs its own API key
and verified buyer JWT. The ChatGPT pilot credential belongs only to its bound
OAuth client. An agent name or a seller URL grants no access.

On the private hop the gateway adds `X-Pivota-AgenPaz-Policy: guest-browser-v5`
alongside its purchase OIDC identity for eligible product-link preview and
A2A link-policy create. The header identifies the contract version. Only the
backend decides eligibility and only for explicitly approved agents. The
gateway discards caller-supplied policy headers. It sends no policy on catalog
purchases, order reads, picker drafts, or when the identity is unavailable.
An older backend ignores the new header.

Call `prepare_purchase` with the canonical product URL, storefront host, exact
variant ID, quantity and supported market. Display the returned price and ask
for buyer approval. Keep the existing hosted or partner consent flow. On approval
use the same selection and confirmed money with a fresh idempotency key. Omit
`payment_preference`. Retry an uncertain result only under the existing recovery
rules. A store can become unavailable between prepare and start. Never substitute
a different seller, a catalog ID, a different rail, or another agent's credentials.

First-sight links take one unit. Preview is a price and availability check.
Guest checkout and card acceptance remain conditional on the payment partner.
A store need not publish UCP or ACP. The gateway makes no separate discovery
call. The backend can compare the exact item against a store's UCP catalog
when its existing optional catalog check is enabled. The merchant keeps its
checkout, payment provider and order handling.

#### Optional compatibility evidence

On a signed, one-unit guest preview with a selected variant, the gateway
sends `X-Pivota-Checkout-Compatibility: v2` to the backend. The header
requests evidence from the existing check. It adds no store request and
enables no checkout or payment capability. Either service can roll back
independently. An older backend can omit this field.

`prepare_purchase` can return `checkout_compatibility` beside a verified
live `selection`. Each value describes the selected product link only.

| Field | How to read it |
| --- | --- |
| `native_evidence` | The store evidence used to verify the item. Values are `shopify`, `shopline`, `woocommerce`, `bigcommerce`, `structured`, `form` or `browser`. V2 also accepts `shoplazza_ajax` for a matching UUID and `multipart_form` for a numeric item on an exact form POST selection. These identify the merchant add control only. `shoplazza_store_ajax` uses the same UUID control with a pinned storefront and an unknown product brand. `shopline_domain` requires a distinct custom-domain witness and the exact long numeric variant. A tenant witness only applies to its myshopline.com host. No form content or session value is exposed. |
| `ucp_catalog` | `match` means the exact item agreed on price, currency and availability. `conflict` means price or availability disagreed in the same currency. `unverified` means there was no conclusive comparison. |
| `ucp_checkout` | `advertised` means the supported UCP profile declared a checkout capability. `profile_only` means a different version declared checkout without a usable catalog or negotiated route. `unverified` leaves the capability unknown. No declaration establishes order acceptance. |
| `guest_checkout`, `payment` | Both remain `unverified` throughout preview. |

Both UCP fields read `not_checked` when the comparison is off. Missing or
inconclusive evidence leaves compatibility unknown. On conflict, explain
the discrepancy and confirm the price from the verified selection with the
buyer. Never substitute catalog values, change the payment route, infer
buyer consent or send these fields to `start_purchase`. Only report a
completed order after `get_order` confirms completion.

Keep long numeric IDs and UUIDs as strings. For a one-unit US guest preview,
`prepare_purchase` can also take a literal `/products/<handle>?sku=<long-id>`
SHOPLINE link or a Shoplazza `/products/<handle>?variant=<uuid>` link.
Use a single selector and no fragment. A preview with an explicit selector
can discard unique campaign fields (`utm_source`, `utm_medium`, `utm_campaign`,
`utm_content`, `utm_term`, `gclid`, `fbclid`, `srsltid`) before sending the
canonical URL and exact ID. Values must be 1–128 ASCII letters, digits or
`._~-`. Keep market hints separate from campaign fields.
Only a direct SHOPLINE tenant
(`<store>.myshopline.com`) may also include one literal `country=US`
before or after `sku`, or by itself when the exact long SKU is supplied
as a separate `variant_id` string. The gateway preserves the requested US market and
requires fresh tenant evidence from the plain URL. Localized paths stay
unsupported. Never strip a locale or infer the buyer's market. A separate variant ID
must agree. The signed preview must identify the corresponding SHOPLINE
tenant or pinned domain, or a matching Shoplazza AJAX selection. If this
evidence is missing, stop. For a later authorized start use the returned
plain product URL and approved variant ID. Never pass the advisory as input.
Shoplazza and independent merchants with supported static forms return
`form`. A read can succeed while preparation remains unavailable. Do not
construct a cart link or retry with a default variant. The merchant retains
payment and fulfillment. ACP and partner execution retain their separate gates.

Use a clean canonical product URL. The backend supports exact Shopify variants,
simple WooCommerce products and fully specified variations, single-SKU BigCommerce products and verified
platform-independent Product and Offer markup. A checkout template is optional.
The backend can bind a single add-to-cart form instead. Examples include
`/p/<slug>`, `/shop/<category>/<slug>` and `/catalog/product/<slug>.html`.
Never send cart fields, cookies, checkout URLs or authentication tokens in a tool
argument. The partner receives a verified merchant checkout URL internally.
Return only the original AgenPaz buyer URL.

The worker constructs deferred carts only after buyer authorization. A price
preview or a successful start cannot establish that a store permits a portable
checkout. The [isolated guest browser](guest-browser.md) handles supported
JavaScript storefronts. A cookie-dependent checkout requires verified
partner adoption of that same session. A changed selection, challenge,
unverifiable cart or login requirement stops the attempt. Never create a replacement
purchase to bypass such a refusal. No gateway setting enables a backend adapter.

Keep grants empty until the gateway, web and worker support guest-browser-v5.
Verify signed-in ChatGPT and partner previews separately on stores with no
protocol profiles. Stop before start for explicit approval of the item and price.
