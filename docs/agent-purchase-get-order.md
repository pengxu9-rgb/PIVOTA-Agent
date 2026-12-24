# `get_order` for rail purchases (`pp_…` / `rp_…` / `ap_…`)

`get_order` answers two kinds of id:

- **Kernel orders** minted by this gateway: unchanged, ownership-gated by `kernel._requireOrder`.
- **Rail purchases**: a backend rail-neutral id `pp_<24 hex>`, a Reap id `rp_<24 hex>`, or an A2A token rail id
  `ap_<24 hex>` (the id `start_purchase` can return). These are answered
  by one owner-scoped backend read, `GET /agent/v2/commerce/purchases/{id}` (pivota-backend
  `docs/agent_purchases_routes.md`), made with the CALLER's `X-API-Key` and `X-Agent-User-JWT`. The
  internal key is never used.

Code: `src/services/agentPurchaseReadClient.js` (the read), `safety-kernel/src/protocol/canonicalExecutor.js`
(`get_order`, `agentPurchaseOrder`), `src/server.js` (`buildReadAgentPurchase`: dial and identity check).

## Result

The backend's unified purchase body, less what names the payment provider, plus the fields below. A partner's
answer never names the provider: the body's `rail`, `executor`, `rail_purchase_id` and `rail_state`, the rail body's
own `detail.id` (the rail id) and `detail.state` (the rail state), and any key named after the provider at either
level (`reap_*`, `prava_*`, e.g. `detail.reap_quote_expires_at`, `detail.reap_order_id`) are used inside the gateway
(the AgenPaz link, the reconciliation hold) and dropped on the way out, held answers included (`partnerPurchaseAnswer`
in mcp-server/src/commerceToolSurface.js). The executor's own result and the AgenPaz page's backend read keep them.

Fields:

- `order_id`: always the `pp_` id, even when the caller asked with a rail id (`rp_`, `ap_`).
- `status`: **the unified purchase state**, not a kernel order status. The values are `routing`,
  `needs_payment_method`, `locking`, `awaiting_buyer_authorization`, `placing`, `completed`, `failed`,
  `refused`, `expired`. A completed rail purchase is `completed`, never `paid`. `state` carries the same
  word.
- `source: 'agent_purchase'`.
- `next_action.action_url`: the rail-hosted page the buyer must open (card binding or approval), when there
  is one. It is preserved verbatim through the result sanitizer, as checkout handoffs are.
- `after_sales`: only on a `completed` purchase with nothing left to settle. `handled_by` is always `store`: returns,
  refunds, exchanges and order problems belong to the store that sold the order, and Pivota cannot request them.
  `store_domain` is the purchase's `detail.merchant_domain` (left out when there is none), and `message` tells the
  buyer how to reach the store. No link, and nothing about the store's own return policy. A paid kernel order carries
  the same block without `store_domain`, and a storefront hand-off carries it with the seller's host once its order was
  observed there. `start_purchase` answers never carry it. A leftover `request_after_sales` call is refused in the same
  words whatever id it names and whoever asks, not as retriable, with nothing read or sent (`OPERATION_NOT_ALLOWED` /
  `after_sales_handled_by_store`).
- `after_sales.contact`: only while `AGENT_STORE_SUPPORT_CONTACT_ENABLED=1` (gateway, off by default, read per call) and
  only on a completed rail purchase. How to reach that store, copied from the backend's `store_support`: `email` and/or
  `page_url`, with `source` (`store_page`, or `merchant`) and `checked_at` (UTC). The backend decides which address may be
  given and stops sending one it has not seen for a year. The gateway holds the shape: a plain email address (on any
  domain: a store may publish one at a mail provider), an https page on the store's own host, nothing else. Anything in doubt is left out; with nothing to give the key is absent and
  the block reads as above, and `message` adds that the contact is looked for after an order, so `get_order` may have it
  when the buyer needs the store. It is for the agent's answer to the buyer, never for an AgenPaz page. With a page and no
  email, `message` tells the agent to give the buyer that link, or to prefill the page's form for the buyer to check and
  send; an agent never sends it for the buyer.

  **Release order.** A gateway without this code hands the raw `store_support` object to the agent, so this code is live
  first, wherever the backend may send it (the sandbox too): backend migration 343, backend code, this gateway code with
  its switch off, saved contacts and the by-hand look at them, the backend's `STORE_SUPPORT_CONTACT_READ_ENABLED`, then
  `AGENT_STORE_SUPPORT_CONTACT_ENABLED` here, then the partner docs. **Undo:** turn the backend switch off before the
  gateway goes back to a version without this code.

## Errors

| Situation | Error |
|---|---|
| Not this buyer's, or does not exist | `QUOTE_NOT_FOUND` / `order_not_found` (same as an unknown kernel order). The words say to check the id, and that the store can answer about an order already placed; never to get a new price. |
| Backend unreachable, dial off, timeout, unmapped state | `MERCHANT_UNAVAILABLE` (retriable). Says nothing about the purchase; never start a second purchase on it. |
| The door has no agent API key (MCP OAuth, checkout token) | `OPERATION_NOT_ALLOWED` / `agent_api_key_required` |
| The backend rejects the caller's credentials (401) | `OPERATION_NOT_ALLOWED` / `caller_credentials_rejected` (non-retriable) |
| The request's agent differs from the session's | `STATE_LINKAGE_MISMATCH` / `agent_mismatch` |

## Rollout

1. Merge and deploy the backend ledger (pivota-backend#2552). Set `AGENT_PURCHASE_LEDGER_ENABLED=1` there
   and run `scripts/backfill_agent_purchases.py`.
2. Deploy this gateway (it does not deploy on merge).
3. Set `AGENT_PURCHASE_ORDER_READ_ENABLED=1` on the gateway. The dial is read per call.

To roll back, unset the gateway dial: `pp_`/`rp_` ids then take the kernel path again and fail closed with
`QUOTE_NOT_FOUND`.
