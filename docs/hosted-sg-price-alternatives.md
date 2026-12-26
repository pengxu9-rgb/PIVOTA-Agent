# Hosted Singapore price alternatives

**Draft, disabled by default.** A request for Singapore merchant alternatives can produce other offers with SGD prices. It cannot supply missing SGD prices for the original sellers. Keep the ordinary selection available. No automatic second search, exchange-rate estimate, retained result set, seller lookup or checkout change is included.

## Why a separate request

A 19-query public catalog comparison produced 102 of 190 listings with SGD option prices on the usual search and 169 of 190 after adding the merchant-origin filter. Two reviewers graded the pooled top-three titles without rank or source. They both confirmed at least one title on 17 ordinary searches and 16 filtered searches. Wall clocks and powder highlighter lost clear matches. Only 14 titles overlapped across the paired top tens. This small diagnostic sample does not support replacing the usual results.

Shopify defines `ships_from` by the merchant's origin country. The filter does not verify where an item ships from. Keep the delivery country and buyer market set to Singapore. [Shopify Global Catalog extension](https://shopify.dev/docs/agents/catalog/global-catalog-extension)

Shopify's `list_price` is a compare-at amount. Only the exact option's selling price is eligible here. [Shopify Global Catalog MCP](https://shopify.dev/docs/agents/catalog/global-catalog)

## Request and scope

The existing native MCP tool can advertise this optional input to eligible testers. A client may need to refresh its tool list. Use it only when the buyer asks for another search with the narrower merchant selection. The service keeps no prior-query history and cannot check whether a first call occurred. Repeats across calls are possible.

```json
{"name":"search_catalog","arguments":{"query":"silicone ice cube tray","market":"SG","shopify_sg_alternatives":true}}
```

- The default is to omit the field. The only accepted value is Boolean true. Require a first-page, query-only request. Respect the existing budget parser. If a model or quantity is treated as a budget, keep the buyer's wording and decline the follow-up. Never strip constraints to get results.
- The new server setting `SHOPIFY_GLOBAL_CATALOG_HOSTED_SG_ALTERNATIVES_AGENT_ID` takes exactly one existing hosted agent ID. It does not grant search access. It scopes a hosted client, and every account must separately pass the existing tester-only grant. If more testers are approved for that client, they can also qualify. Review current enrollment before any authorized trial.
- Keep the setting absent through review. Require the ordinary hosted allowlist, active verified tester identity, enabled query policy, inactive search shadow and no overlapping recall or federated enrollment. A direct API key, another dialect, synthetic traffic or a caller-supplied identity cannot enable this path.
- The control is removed before the primary lookup. Only the Shopify search adds `ships_from`. Keep one provider search under the existing deadline and concurrency cap. Rejections and timeouts on the optional filter have an independent breaker. HTTP 429 backoff remains shared.
- Check the entire sibling set before projecting display options. Require positive integer SGD minor units on each shown option, keep original attribution and never infer a parent price from a surviving sibling. Omit groups with only sold-out options. A visible price does not establish availability, checkout eligibility or product fit.
- Keep primary errors, partial or degraded results, locked decisions and unsafe responses intact. The optional lookup cannot stand in for a primary timeout. Recheck access before dispatch and reply. For a successful eligible primary response distinguish no additional priced results from an incomplete provider search.
- The existing serve event adds the Boolean `sg_alternatives` on this path. No new identifying fields, query text, titles, URLs or money values are logged.

## Before activation

Repeat through a single approved account after review, release authorization, merge to main and the normal deployment workflow. Compare the normal and follow-up top threes on fresh queries. Count genuine priced hits, wrong models, incomplete responses, timeout rate and latency. Investigate any primary suppression. Keep the trial disabled for other channels. Removing the new setting disables the optional input. No change to tester grants is necessary.

The focused tests are in `tests/hosted_catalog_sg.node.test.cjs` and `tests/hosted_catalog_global.node.test.cjs`. The latter uses a local signed OAuth fixture and a second account as a negative control.
