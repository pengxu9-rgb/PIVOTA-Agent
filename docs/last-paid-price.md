# `LAST_PAID_PRICE_ENABLED` — Paid Checkout Price Hint on Unpriced Search Rows

Implements Step 2 of `last_paid_price_plan_2026_12_25.md` (`src/services/lastPaidPrice.js`), reading completed paid orders written to `public.agenpaz_order_outcomes` (migration 332).

## Contract & Guardrails

- **Switch:** `LAST_PAID_PRICE_ENABLED` (`off` by default; `1` / `true` / `on` enables; always `off` in partner sandbox).
- **Eligible rows:** Only rows on a `find_products_multi` / `find_products` search page where neither a live store read nor a fresh stored snapshot supplied a price.
- **Exact 5-way match:** Same store (`store_host` or `shop_domain`, `www.` folded), same page (`product_path`), same option number (`variant_id`), same market (`market_country`), and same currency (`currency`), from a `completed` (paid), non-skipped order `<= 30` days old. When multiple paid orders exist for the same option, the newest `ended_at` wins.
- **Shape & placement:**
  - Emits `last_known_price: { amount, currency, day, note: "last known price; check the price at the store" }` from `unit_minor` (item price before any personal discount) and UTC day `YYYY-MM-DD` only (never a timestamp, never `"bought"`, and **never** written to `price`).
  - Multi-option products (`variants.length > 1`): attached only to the matching option in `variants[]`. Single-option products: attached to `row.last_known_price` (and `variants[0]` when present).
  - `/ucp/mcp`: omitted as today (`shapeUcpProduct` requires a current price and `commerce_verification.required !== true`).
- **Budget & isolation:** One bounded SQL read per page (`<= 100 ms`), failing open to today's page on timeout or error. `src/services/lastPaidPrice.js` is the sole non-test gateway file allowed to reference `agenpaz_order_outcomes`, and no purchase or checkout module may load it.
- **Schema dependency & activation hold:** `public.agenpaz_order_outcomes` is created by **backend migration `332`** (`db/migrations/332_agenpaz_order_outcomes.sql.disabled`, not migration `255` which is Reap attempt retirement). Keep `LAST_PAID_PRICE_ENABLED` `off` until backend migration `332`, gateway DB role read access, and at least 10 qualifying paid `completed` outcomes are confirmed.
