# Shopify catalog search update for partner integrations

This change affects `shopify_catalog_results` returned by `search_catalog` on `/mcp` and `/ucp/mcp` for partners with catalog access. Your existing `products` parser can continue to read the same field.

Send only product terms in the query and category. The gateway skips the Shopify lookup when it detects password wording, a postal address or other sensitive details. The primary search still runs with the original request. The filter can miss unlabelled secrets, names, streets without a house number and unfamiliar address formats. Keep personal information out of both fields.

| What the catalog supplies | How to interpret the result |
| --- | --- |
| A unique requested option with confirmed sibling coverage | `matched_shopify_variant_id` identifies the option. |
| A unique observed match without evidence that all siblings and option names were returned | Expect `observed_shopify_variant_id` and `variant_coverage: "unknown"` **instead of** `matched_shopify_variant_id`. Display it as a suggestion. Other choices may exist. |
| A sole listing with ordinary search wording or an unspecified attribute | Its link, tracking, price and stock can appear without either ID. The listing does not confirm that attribute. When the search text continues past the product name and this listing's own options do not account for it, `requested_option_confirmed: false` is present. Do not tell the buyer that the option they named is available. The field is otherwise absent. |
| A sole listing when the search text, read whole, names another value the product lists | Null price and stock. The seller lists that value, and the returned row is a different one. |
| Conflicting options, incomplete data or unresolved alternatives | Allow null price and stock. A shared parent link may be present. Read `catalog_variants` for the original individual links and tracking. |

A search with `price_min`, `price_max` or `in_stock_only` may also return catalog results (switched on separately). Every option in `catalog_variants` then fits the limits at the listed price. `options_outside_limits` names the options that do not, each with a `reason`: `above_price_max`, `below_price_min`, `price_unknown` or `sold_out`. If one of them is what the buyer asked for, say so and do not present another option as it. `variant_coverage: "unknown"` can then appear without an observed ID: the product lists options this answer does not include.

A product can also carry `brand` and `image_url`, when the catalog sends them. Show the picture with its own product only, at the address given, and do not store it.

Preserve supplier URLs and tracking exactly. Treat all catalog prices and stock as informational. Ask the buyer to confirm the option, then use `prepare_purchase` for live purchase details if your integration has purchase access. Never copy either catalog identifier into a purchase request or infer consent from a search.
