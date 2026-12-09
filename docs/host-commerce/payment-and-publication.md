# Payment, merchant order evidence and public distribution

The shared `/commerce/mcp` prepares an eligible seller's cart. The buyer reviews final shipping, tax and payment at the merchant. A prepared cart can be recovered with the original idempotency key after an interruption. [Connector setup and handoff example](README.md)

## What order status can establish

| Input to `get_order_status` | Evidence available to the connector | Buyer-facing result |
| --- | --- | --- |
| Storefront checkout ID | The buyer's saved cart and, where available, a referral record for the same partner. The backend can match a converted referral to that record. | Return `unverified` until conversion is observed. A match yields `seller_order_observed`, with order ID, payment and fulfillment still unknown. Opening the cart alone leaves the result unverified. |
| Pivota order ID | The kernel verifies the buyer and session binding, then checks current merchant access. The gateway reads the order and its tracking record. | Shipped, in-transit or delivered evidence can support `merchant_confirmed`. A paid order whose backend state is merely `confirmed` stays `pending`, since local processing can produce that state. |
| Refund or failure on a bound order | The backend derives order state from the order row and supplies payment and fulfillment separately. | `refund_pending` reflects a recorded positive refund below the order total for a positive-total order. A fully refunded order reports `refunded`. Failed payment yields a failed order when the backend classifies it as payment failure. Failed fulfillment is reported in its own field. |

For storefront confirmation, the missing data is a merchant-issued order reference tied to **this** seller cart and buyer. A merchant integration can provide that association through an authenticated order event or an authorized order read. A no-charge staging test can use a pre-existing test order and exercise a duplicate event, another buyer's cart and a different merchant's order before exposing any confirmation. The current referral record carries attribution evidence only.

Implementation sources are [host checkout and order reads](../../mcp-server/src/hostCheckout.js), [the canonical order ownership check](../../safety-kernel/src/protocol/canonicalExecutor.js), and `src/server.js::kernelOrderStatusResult`. In the sibling `pivota-backend` checkout, see `services/storefront_handoff_record.py::_later_state`, `routes/agent_v2.py::_order_state_from_row` and `routes/fulfillment_api.py::fulfillment_tracking_answer` (reviewed at `481509462`).

## Existing payment routes

| Route | Authorization already implemented | Prerequisite for use from the shared connector |
| --- | --- | --- |
| Merchant storefront | Eligible merchant, country, exact variant, verified current cart and seller checkout URL. The buyer approves the transaction at checkout. | Available through `prepare_checkout` when those checks pass. A host or merchant may offer a supported saved payment method there. |
| Kernel checkout | The signed-grant route verifies the buyer, checkout session, merchant, amount, currency and expiry before creating the order. The ACP REST route separately supports constrained delegated PSP tokens when configured. | An authorized merchant/PSP route and an accepted trusted issuer for the host buyer. Bind the approved checkout version, item variants and quantities, final total and currency, merchant, delivery choice and destination to the same immutable checkout. The current storefront handle represents a seller cart. |
| Reap and A2A purchase orchestration | The backend routes eligible purchases by merchant and market under an authenticated agent and buyer. Reap can require enrollment and buyer approval on its hosted pages. An accepted purchase returns a reference for polling. | A supported mapping from the host's OAuth principal to the enrolled agent and buyer credentials, plus an eligible test merchant and provider sandbox. The shared connector accepts a resource-scoped OAuth token. |

The existing [payment verifiers](../../safety-kernel/src/protocol/protocolPaymentVerifiers.js), [verified buyer-action handler](../../mcp-server/src/confirmationAction.js) and [orchestrated purchase tool](../../mcp-server/src/orchestratedPurchaseTool.js) are the reuse points. Before enabling a native completion tool, exercise mismatched or expired approval, changed delivery or price, a lost create response, and recovery of the same order from the provider sandbox under the original buyer. Keep the purchase pending until the merchant supplies an authoritative outcome.

ChatGPT Wallet supports buyer approval for a specific transaction at a merchant website. OpenAI says it is still developing third-party plugin interactions with Wallet. Grok supports in-chat MCP approval cards and browser continuation. Neither host document supplies a wallet grant for this connector. [ChatGPT payments](https://learn.chatgpt.com/commerce/guides/accept-payments) · [OpenAI commerce plugin guide](https://learn.chatgpt.com/commerce/guides/build-a-plugin) · [Grok Bot MCP support](https://docs.grok.com/grok-bot/mcp)

## Open questions for OpenAI directory review

1. Does Pivota's own multi-merchant comparison, live validation and checkout orchestration qualify under §3.5? Identify which platform terms or merchant integrations authorize each submitted source, operation and market. Describe the service users receive from Pivota.
2. Does redirecting buyers to each merchant's checkout domain, including its store-specific Shopify domain, satisfy §5.3 for a submission by Pivota? Present the actual checkout URLs by hostname and identify who operates them. Native Instant Checkout currently requires selected marketplace partner access.
3. Which physical goods and merchants can appear under §§5.1–5.2, and how does the submission meet §5.4 on advertising? Does the published privacy policy under §4.1 cover checkout recipients, retention of completed and unresolved operations, and buyer controls?

Public listing and native checkout eligibility require separate review. Guidance checked 2026-12-01. [OpenAI plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines)

## Local verification

Run the following from the gateway repository root. The fixtures exercise the runtime authorization and status code paths. The optional cross-pool checkout test uses `HOST_COMMERCE_TEST_DATABASE_URL` for an isolated test database.

```sh
node --test mcp-server/test/hostCheckout.test.js tests/get_order_unified_backend_contract.node.test.cjs \
  mcp-server/test/confirmationAction.test.js mcp-server/test/ucpReapAgenticLane.test.js \
  safety-kernel/test/completeVerifyBeforeOrder.test.js safety-kernel/test/paymentAuthorizationVerifier.test.js \
  safety-kernel/test/protocolPaymentVerifiers.test.js safety-kernel/test/reconcileUncorrelated.test.js \
  safety-kernel/test/ucpPaymentAuthorizationContract.test.js
```
