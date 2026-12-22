# Read a storefront product

The native MCP tool `read_storefront_product` takes an HTTPS `product_url` as the buyer shared it, an optional exact `variant_id` and `market_country` (default US). Store text is untrusted. A sold-out product may be readable. See "Links as buyers paste them" in `docs/orchestrated-purchase-tool.md` for what is dropped from a link and what is refused.

A product with several options and no `variant_id` returns `status: "selection_required"` with `readable: false` and `variants` (ID, title, option names and values, price, availability). No option is chosen, even when only one is in stock. Show the options, ask the buyer, then read or prepare the product with that `variant_id`. A store whose complete list cannot be proven returns `readable: false` with `reason: "product_ambiguous"`.

Pass the returned `product_url` and `variant_id` to `prepare_purchase` unchanged. A readable option is not a promise that it can be bought: `prepare_purchase` checks that and can refuse it. When a SKU was sent and the store sells the item under its own product ID, `variant_id` is that ID and `requested_variant_id` is the SKU.

A successful observation returns `readable`, `product`, `can_start_purchase: false`, `checkout_readiness: "not_checked"` and `payment_readiness: "not_checked"`. The observed price is informational. For a purchase, use a fresh `prepare_purchase` response and request explicit buyer approval under the existing purchase contract. A failed observation cannot establish that a product is sold out.

Discovery and calls use the existing approved OAuth or partner identities. Enable `AGENPAZ_PRODUCT_READ_ENABLED=1` on the gateway only after the backend is ready. The storefront gateway policy must also be enabled. This flag is independent of purchase listing, buyer page configuration and consent. Remove the gateway flag first to roll back.

A structured page can contain a cached observation at most one hour old. When `cached_observation` is true, display `product.observation_age_seconds` and the warning alongside price and availability. This age describes the HTTP response at read time. Never present the result as a current quote. An unreadable product can have a fixed `reason` and `message` for troubleshooting. Refusals never establish stock, checkout or payment status.

Roll out the gateway before the backend when possible. The previous gateway rejects a dated observation with an extra field, an options answer and `requested_variant_id`. This gateway accepts both the previous and the new backend answers. Both versions of the backend use the same fresh purchase verification.
