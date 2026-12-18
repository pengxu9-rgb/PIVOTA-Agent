# Read a storefront product

The native MCP tool `read_storefront_product` takes a canonical HTTPS `product_url`, optional exact `variant_id` and `market_country` (default US). Supply the exact ID for products with multiple variants. Store text is untrusted. A sold-out product may be readable.

A successful observation returns `readable`, `product`, `can_start_purchase: false`, `checkout_readiness: "not_checked"` and `payment_readiness: "not_checked"`. The observed price is informational. For a purchase, use a fresh `prepare_purchase` response and request explicit buyer approval under the existing purchase contract. A failed observation cannot establish that a product is sold out.

Discovery and calls use the existing approved OAuth or partner identities. Enable `AGENPAZ_PRODUCT_READ_ENABLED=1` on the gateway only after the backend is ready. The storefront gateway policy must also be enabled. This flag is independent of purchase listing, buyer page configuration and consent. Remove the gateway flag first to roll back.

A structured page can contain a cached observation at most one hour old. When `cached_observation` is true, display `product.observation_age_seconds` and the warning alongside price and availability. This age describes the HTTP response at read time. Never present the result as a current quote. An unreadable product can have a fixed `reason` and `message` for troubleshooting. Refusals never establish stock, checkout or payment status.

Roll out the gateway before the backend when possible. The previous gateway rejects a dated observation with an extra field. Both versions of the backend use the same fresh purchase verification.
