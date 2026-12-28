# Compact Partner Search Rows (`PARTNER_SHORT_ANSWERS_AGENT_IDS`)

Controls opt-in compact row projection on the native `/mcp` `search_catalog` door (`mcp-server/src/partnerSearchAnswer.js`, `mcp-server/src/partnerProductRow.js`, `src/services/storeProductLink.js`).

## Behavior

- **Default (`PARTNER_SHORT_ANSWERS_AGENT_IDS` unset/empty):** 100% byte-identical to current production; partner API-key callers receive full unprojected product rows.
- **Enrolled callers (`PARTNER_SHORT_ANSWERS_AGENT_IDS` comma-separated tokens):**
  - Supports explicit `agent_id`s (e.g. `agent_abc123`), `mcp_oauth` (all signed-in OAuth assistants), or `*` (all `/mcp` callers).
  - Projects each `products[]` entry to an explicit partner allowlist (`PARTNER_PRODUCT_FIELDS`, including `last_known_price`, `commerce_verification`, `option_names`, bounded descriptions/ingredients, and validated `{ product_url, merchant_domain }` links ready for `prepare_purchase` / `read_storefront_product`).
  - Enforces a progressive `< 50,000` character budget (`ANSWER_MAX_CHARS`), shrinking typical 20-product responses from `~157–160 KB` down to `~15–25 KB` so host LLM tool calls never exceed inline payload limits.
