# Shopify catalog search update for partner integrations

This change affects `shopify_catalog_results` returned by `search_catalog` on `/mcp` and `/ucp/mcp` for partners with catalog access. Your existing `products` parser can continue to read the same field.

| What the catalog supplies | How to interpret the result |
| --- | --- |
| A unique requested option with confirmed sibling coverage | `matched_shopify_variant_id` identifies the option. |
| A unique observed match without evidence that all siblings were returned | Expect `observed_shopify_variant_id` and `variant_coverage: "unknown"` **instead of** `matched_shopify_variant_id`. Display it as a suggestion. Other choices may exist. |
| A sole listing with ordinary search wording or an unspecified attribute | Its link, tracking, price and stock can appear without either ID. The listing does not confirm that attribute. |
| Conflicting options, incomplete data or unresolved alternatives | Allow null price and stock. A shared parent link may be present. Read `catalog_variants` for the original individual links and tracking. |

Preserve supplier URLs and tracking exactly. Treat all catalog prices and stock as informational. Ask the buyer to confirm the option, then use `prepare_purchase` for live purchase details if your integration has purchase access. Never copy either catalog identifier into a purchase request or infer consent from a search.
