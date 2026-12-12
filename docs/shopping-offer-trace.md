# Merchant offer measurement in the gateway

Both paths default off. The UI observer and authenticated partner checkout have separate credentials, row scopes and evidence levels. No event on these interfaces authorizes a purchase, certifies a payment, grants catalog reuse permission or verifies an order.

## Controller rollout

1. Deploy the backend contract first. Confirm the purchase endpoint accepts optional `offer_trace` outside its financial idempotency hash and the migration and `OFFER_TRACE_ENABLED=1` are in place. Configure `OFFER_TRACE_TEST_AGENT_IDS` on the backend for internal MCP test agents. Use the normal HTTPS `PIVOTA_API_BASE` and existing private service identity hop. No additional destination is configurable.
2. To exercise the US Shopping Agent, configure independent keys `SHOPPING_AGENT_OFFER_TRACE_SECRET` (UI → gateway) and `OFFER_TRACE_INTERNAL_SECRET` (gateway → backend). Use independently generated secrets with 32–128 characters from letters, digits, underscore and hyphen. Enable `SHOPPING_AGENT_OFFER_TRACE_ENABLED=1` at the gateway and then in the UI. The UI is responsible for the signed tester gate and server-only alias key. The gateway accepts only test observations with market US. Keep synthetic UI rows out of production metrics.
3. To trace the signed-in partner tool, configure a separate `AGENT_PURCHASE_OFFER_TRACE_HMAC_KEY` with the same format. Enable `AGENT_PURCHASE_OFFER_TRACE_ENABLED=1` only after validating both backend endpoints. This flag neither exposes the tool nor enables product links or payment methods. Both switches are refused in the partner sandbox.
4. For rollback, disable the UI switch, then unset both gateway switches before any backend rollback. Keep the HMAC key stable for the full purchase replay window. Changing it changes the correlation IDs. Payment idempotency uses the original key independently.

## Shopping Agent

Only the server proxy calls `POST /shopping-agent/offer-trace`, with a dedicated bearer and one JSON event at most 2 KiB. A successful write has an empty 202 response. The gateway posts only the validated event to `/internal/commerce/offer-trace` using the internal secret. Incoming cookies and buyer credentials are excluded. The deadline is 700 ms with no retries.

The US tester event carries `is_test=true`, request and action UUIDs, event, entry mode, provider, market and optional keyed actor alias. A supplied link can emit a request without disclosing its URL. A recommendation can produce delivery, render or outbound observations. Transient Shopify listings allow an opaque presentation reference and rank without product or merchant metadata. Pivota offers can also emit a seller selection and checkout start with additional scoped HMAC references, quantity, currency and minor-unit price. A changed seller can reference the prior action. Checkout start names the selection action. An outbound click is separate from selection. The legacy hosted order API accepts caller-provided metadata, so metadata there is advisory only.

## Partner purchase

After native `start_purchase` argument and verified identity checks, the gateway derives separate request and action IDs from the authenticated agent, buyer and purchase idempotency key using HMAC-SHA256. This path measures validated buy requests, including requests that fail catalog resolution. It does not measure tool listing, link previews, catalog searches or prompts. Do not use it as an all-search conversion denominator.

Before resolving the item, send a single bounded POST to `/agent/v2/commerce/offer-intents` with the caller's agent key and buyer JWT using the same credentials policy as purchase. Emit no raw UID, original key, URL, product payload, address or session ID in the trace. The server obtains buyer scope independently. The payload contains only opaque `request_id`, `action_id`, selector-derived `entry_mode` and market. An accepted product URL maps to `external_link`. A catalog ID maps to `recommendation` without asserting a prior impression. Both selectors can become cart links downstream.

A timeout or failed intent write records only a fixed warning code. After at most 250 ms, normal item resolution and purchase continue with the same metadata on the existing purchase POST. The backend can create the missing intent alongside the winning purchase. A failed pre-resolution write followed by an unresolved item can leave an unmeasured request. Monitor `purchase_offer_intent_unavailable` and reconcile missing coverage before release. No telemetry failure triggers a second purchase, new payment route or alternate key.

## Local verification

Run `node --test tests/shopping_offer_trace.node.test.cjs tests/orchestrated_purchase_tool.node.test.cjs tests/shopping_agent_discovery.node.test.cjs tests/partner_sandbox_config.node.test.cjs`. Tests use local HTTP and synthetic, mocked upstream responses. On a branch with the native product-link selector the purchase integration also checks that the external link bypasses catalog reads, carries the opaque trace and keeps its existing payment policy.
