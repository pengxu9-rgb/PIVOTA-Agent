# Universal Checkout readiness

This is an offline prototype under the gateway's excluded tests directory. No service imports it. Only the separate discovery CLI has an HTTP transport. Existing Catalog and merchant profiles, the direct Shop Pay sender and the buyer routes stay unchanged.

## Review decisions

| Risk | Decision |
| --- | --- |
| A valid Catalog token is mistaken for permission to pay | Check the global tool schema separately. Require Shopify access for the exact Agent Identity. A positive result only indicates discovery. |
| A buyer token crosses services | Keep Shop MCP access tokens at `https://mcp.shop.com/`. Leave the existing [merchant token exchange](https://github.com/pengxu9-rgb/pivota-backend/blob/0f3c28cbca827aeb904f7c0d43fc273701439602/services/payment_orchestration/shop_pay_login.py) isolated pending Shopify confirmation of the intended wallet scopes and completion grant. |
| A broader profile changes existing behavior | Build a separate draft profile with an example URL and no payment completion claim. Do not publish it during offline testing. |
| A checkout link leaks or creates a second purchase | Keep links in the buyer session. No logging, storage, analytics or forwarding to agents. No automatic retries. Offer separate links only on recognized recoverable responses with the original cart IDs and trusted merchant domains. |
| A partial order is mistaken for a paid basket | Track the latest revision per shop in one session. Only display reported outcomes. Require independent merchant order confirmation before fulfillment or refunds. |

## Reproduce offline

From the repository root with Node 22 or 24, install the isolated locked test dependencies once. The tests run without Shopify credentials, popup navigation or a network transport to any store.

```sh
npm ci --prefix tests/universal-checkout --ignore-scripts --no-audit --no-fund
npm test --prefix tests/universal-checkout
```

The contract fixture builds a mock request in memory. It accepts 1–15 distinct merchants with a shared currency. Cart ownership, merchant identity and currency must come from trusted server records in a real integration. The wallet tests use Shopify Checkout Kit 4.0.1 under jsdom with synthetic events and a stubbed popup. The adapter uses the documented Shop Pay element and treats its session URL as opaque. Never supply real cart keys or buyer data to this harness.

The server and browser pieces are exercised together in one test process only. Before connecting them, keep the cart records and raw Shopify response on the server. Bind a one-use presentation to the authenticated buyer, use a private no-store response with no referrer or analytics, and send only the relevant buyer links and trusted display data. Dispose the previous element before switching sessions.

## Read-only discovery

Run `node scripts/probe-ucp-universal.mjs` only inside a trusted process with the intended gateway revision's Catalog client ID and secret already supplied through its normal secret bindings. Never pass them as arguments. Check the revision and bound secret versions separately. The script cannot establish which deployment provided the environment.

The CLI exchanges application credentials at Shopify and sends only authenticated `tools/list` requests to the fixed global endpoint using the existing Catalog profile and Shopify's public draft reference profile. It follows no redirects. It outputs a fixed vocabulary and no raw tool results. Do not enable HTTP tracing.

| Exit | Meaning |
| --- | --- |
| 0 | The reference profile advertised `create_checkout` with an array of string `cart_ids`. No checkout was attempted. |
| 1 | Discovery completed without that tool on the reference profile. Confirm the exact client ID with Shopify. |
| 2 | Missing credentials, token unavailable, denied access, incomplete discovery or unverified schema. Investigate before interpreting access. |

## Release checks after approval

1. Verify early access for the exact Catalog identity. Validate a separately hosted Pivota profile with the draft capability. Repeat discovery with that approved profile before wiring a server transport. No profile URL override exists in the CLI.
2. After separate authorization, use development stores and a test buyer. Verify one and multiple merchants, buyer IP handling on merchant calls, separate currency fallback, popup blocking and abandonment. Stop before Pay until test payment approval.
3. In approved test mode, reconcile each merchant order independently with an authorized order read or authenticated webhook. Verify a matching test refund and merchant order ID. A timeout, ambiguous state or missing record goes to manual reconciliation. Never retry payment or create a replacement automatically.
4. For the separate direct merchant flow, confirm the wallet scopes, eligible instrument selection, buyer consent and completion permission before considering staging. Recheck changed totals, expiry, challenges, duplicates and timeout recovery. Follow [ADR-036](https://github.com/pengxu9-rgb/pivota-backend/blob/0f3c28cbca827aeb904f7c0d43fc273701439602/docs/adr/ADR-036-shop-pay-rail-completes-a-store-checkout.md) for the US pilot and independent sender stop.
5. Before any pilot, assign an operator to watch aggregate refusal, timeout, partial-order and unreconciled counts. Stop new sessions on an ownership mismatch, duplicate or ambiguous outcome, preserve read-only reconciliation and require a separate production decision.

Shopify references include [Universal Checkout](https://shopify.dev/docs/agents/carts-and-checkout/universal-checkout), [Checkout Kit for Shop Pay](https://shopify.dev/docs/agents/carts-and-checkout/shop-pay/checkout-kit) and [buyer-linked tokens](https://shopify.dev/docs/agents/profiles/buyer-linked-tokens).
