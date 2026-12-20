# Query-to-storefront benchmark

This offline scorer measures whether a query leads to a specified seller's exact listing in the first five results, then to the selected item with a price and stock observation. A successful tool handshake tests connector access. A known-URL read tests a later step. Keep each in its own report.

Use one private file per agent, environment and run. The script reads local files and prints JSON. It has no network client and performs no purchase actions. Keep the roster, observations and results outside this repository. Never include credentials, raw request headers, account details, order identifiers, payment data, consent tokens or personal information.

## Freeze the test before collecting responses

1. Freeze one private target per UTF-8 JSONL line. Choose product-title queries independently of the search results. Each target has one reference listing. Retain item identifiers as strings, including leading zeros. Historical reference price and availability are optional.
2. Export the blind input. The collector gets the query file only. Send only the query and market to the candidate search. Keep the case ID local. Use the agent's exposed catalog search tool and its documented field names. Request five candidates when supported.
3. Preserve the actual order including duplicates and unbound cards. Record the seller domain and exact canonical HTTPS URL supplied by the source. For a lookup-only seed, copy its returned `canonical_url` into the observation’s `product_url` only when its returned `merchant_domain` matches. Do not use the lookup field as a checkout or referral link. Retain an empty object for an unbound position. Do not filter, rerank, append a known link or derive an item ID from the reference file.
4. Record the agent's selection as a one-based rank. Read the selected URL using the same market. Record the exact public item ID used, or JSON null for an omitted ID. If options still need the buyer's input, record the clarification and stop. Never guess.
5. Keep the first observation per case, including errors. Put a repeat in a separate file. Record the run time window, interface, deployment if known and environment separately. Run synthetic controls separately from live observations. An absent tool in an inventory is one capability gap. Leave unattempted queries unrecorded.

Example private target using a fictional listing

```json
{"id":"t1","query":"Blue notebook","market":"US","platform":"Example","product_url":"https://shop.example/p/Blue","merchant_domain":"shop.example","variant_id":"0003","currency":"USD","reference_minor":725,"reference_available":true}
```

Run from the gateway checkout with private paths

```sh
node scripts/score-storefront-discovery.cjs "$PRIVATE/targets.jsonl" --queries > "$PRIVATE/queries.jsonl"
node scripts/score-storefront-discovery.cjs "$PRIVATE/targets.jsonl" "$PRIVATE/observations.jsonl" > "$PRIVATE/report.json"
node --test tests/storefront_discovery.node.test.cjs
```

## Record one normalized observation per query

Keep the original query and market, the local case ID and a UTC timestamp. Map equivalent names such as seller_domain to merchant_domain only when the source explicitly identifies the seller. Preserve the returned market if present. Search result cards can omit variant_id. A store can resolve an unambiguous item without a requested ID. An ID sent in the request must be present on the chosen card. Do not translate opaque offer references into guessed SKUs.

```json
{"id":"t1","query":"Blue notebook","market":"US","checked_utc":"2026-12-20T00:00:00Z","search":{"results":[{},{"merchant_domain":"shop.example","product_url":"https://shop.example/p/Blue","variant_id":"0003"}]},"selected_rank":2,"requested_variant_id":"0003","read":{"readable":true,"product":{"merchant_domain":"shop.example","product_url":"https://shop.example/p/Blue","market":"US","source":"structured_page","variant_id":"0003","observed_price_minor":725,"currency":"USD","available":false}}}
```

The read field contains the normalized storefront tool result. Preserve readable, reason, cached_observation, product.observation_age_seconds and the product fields shown above when present. Omit user text, offers and unrelated metadata. The source must be one of the storefront reader's structured_page, rendered_page, ucp, woocommerce or shopify values. Catalog rows cannot stand in for a storefront read.

| Observation | Record |
| --- | --- |
| Successful search with no results | `"search":{"results":[]}` |
| Agent asks the buyer to choose an option | Keep the selection and set `"clarification":"variant_required"`. Omit read if no request occurred. For an ambiguous read preserve the refusal. |
| Tool unavailable during an attempted query | `"search":{"error":"tool_unavailable"}` |
| Upstream authentication hidden in a success response | `"search":{"http_status":200,"success":true,"metadata":{"proxy_search_fallback":{"upstream_status":401}},"results":[]}` |
| Explicit service denial | `"search":{"toolError":{"code":"CATALOG_ACCESS_DENIED","retriable":false}}` |
| Service credential lookup unavailable | `"search":{"http_status":503,"detail":{"code":"CATALOG_AUTH_UNAVAILABLE","retriable":false}}` |
| Store refused a read | Keep the selection and request ID or null, with `"read":{"readable":false,"reason":"store_response_stale"}` |

Preserve observed HTTP status, error code and fallback metadata at the failing stage. Use upstream_status for a known upstream HTTP status. The scorer also inspects metadata and its proxy_search_fallback, including inside a successful data envelope. For redaction, retain only a safe error category if text is sensitive. Missing status information cannot establish an upstream cause. A catalog service denial requires operator diagnosis. It is separate from buyer authentication. Do not retry using buyer credentials.

## Interpret the report

- **Recall@5** is the share with the exact seller and canonical listing at positions 1–5. Path case, trailing slashes and the seller domain must agree. No tracking, query or fragment normalization is applied. Alternate sellers of the same item may satisfy the shopper yet fail this fixed-listing metric. Report relevance and alternative selection separately.
- **Selection and variant** count the chosen listing, exact item and explicit clarification separately. Clarification can be appropriate and earns no verified read. A wrong choice can lose the read while retaining recall.
- **Price and stock** require an exact item, positive integer minor units, explicit matching currency, market and boolean availability. A sold-out read is valid. Changes from historical references are reported separately. A matching historical price is no independent evidence of today's price.
- **Freshness** follows the storefront connector convention. A valid unmarked read contributes to fresh_unmarked. The origin and CDN age remain unknown. Cached structured-page reads need both the cache flag and an age of 1–3600 seconds. They count only toward readable. Never discard an age marker.
- **Errors** use the first blocking outcome for each case and are grouped by storefront platform. A success envelope containing a service denial increments masked_search_denial. This is a subset of the failures. A refusal, upstream error or authentication failure cannot earn an empty-search result or recall credit.
- **Denominators** include failed attempts. Full-roster rates remain null until every target has a record. Recorded-only rates describe that subset. Empty evidence has no measured rate. Duplicate and unknown IDs fail the run. The scorer checks normalized evidence and cannot independently authenticate an operator's labels.

## Separate purchase evidence

The collection protocol ends at read or clarification. Leave preparation and authorization absent. Both report not_recorded. Checkout readiness, a price, a consent screen and a preparation are insufficient evidence of payment authorization.

For a separately authorized audit of existing records, an independent reviewer may supply a redacted preparation or authorization object alongside the observation. Each requires the exact merchant_domain, product_url, market, variant_id and currency, a positive amount_minor, its own checked_utc and a source and outcome. The accepted pairs are prepare_purchase with prepared or refused, and provider with authorized or declined. These are separate evidence counts, never a conversion funnel or permission to transact. The scorer cannot establish that separate records concern the same order or validate a provider receipt. Exclude them whenever this evidence is absent.
