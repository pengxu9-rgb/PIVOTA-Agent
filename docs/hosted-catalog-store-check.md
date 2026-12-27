# Shopify price and stock on hosted US searches

A search can show a provisional merchant reading alongside the catalog snapshot for an individual option. The reading never changes product order, price filters, option identity, attribution or the buyer's selection. Continue to use the buyer's chosen option and prepare_purchase for the actual cart check. A store can still refuse a cart even when it just reported stock.

## Eligibility

The reader is off by default. It requires the single active OAuth tester and every gate in [the accuracy trial](hosted-search-accuracy.md), plus `SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ=1`. The existing merchant-price, list timestamp, UCP search enforce and positive top-K settings must also permit a read. The sandbox refuses the pilot switch. Clearing it stops new checks independently of ranking and search. No partner enrollment or configuration change is included.

Only an explicit first US page with a successful primary search qualifies. When Shopify supplies a partial page, individual incomplete products are skipped and the page warning remains. Other intact products can still be checked. Scoped requests, withheld queries, unknown markets, replays and synthetic calls do not qualify. The gateway verifies current eligibility before dispatch and after the wait. The host sees results only for the current authorized request.

## Merchant and option boundaries

* Only the final deduplicated Shopify rows with evidence from the supplier adapter are eligible. A proven match limits the read to that exact variant. Otherwise all shown options of an eligible listing must fit the remaining allowance together. Each is reported separately. Partial answers leave unanswered options unverified.
* Each store receives its own variant IDs and US market through the existing UCP search client. The original link and attribution stay in the search output. The reader never sends search words, buyer credentials or link tracking to stores.
* The request has a limit of three variants across all stores and at most 600 milliseconds within the existing page budget. The shared host admission and merchant refusal backoff apply. A slow store cannot invalidate another store's timely answer. An HTTP request already sent may finish later. Late answers are discarded.
* No price memo, price writeback, store-page fallback, cart or checkout is used. Endpoint discovery and rate limits may retain merchant host state. Conflicting MCP payloads or mismatched merchant, product, variant, currency or timestamp cannot establish a reading.
* Only `catalog_variants[].store_check` carries the observed USD `amount_minor`, `currency`, boolean `in_stock` and ISO `checked_at`. A missing check is unknown. Sold-out evidence overrides catalog availability for recommendations. A lower listed price never authorizes an order.

The change does not provide a store reading for every result or a shipping, tax, payment or order guarantee.
