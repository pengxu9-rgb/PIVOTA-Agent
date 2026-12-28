# Transaction-aware hosted search

This extends [Korean retrieval](hosted-korean-retrieval.md) and the [US store reader](hosted-catalog-store-check.md) for the same single active OAuth tester. Every new setting defaults off. No setting grants access, changes an account, starts checkout or selects an option.

## Chinese and Japanese

The independent `SHOPIFY_GLOBAL_CATALOG_HOSTED_CHINESE` and `SHOPIFY_GLOBAL_CATALOG_HOSTED_JAPANESE` switches add instructions to the existing query field at discovery. The host can express the buyer's request as a single English product search when the destination is known to be the US. It must retain model suffixes, accessory intent, units, quantities, exclusions, filters and the buyer's response language. A host can ignore or cache guidance. There is no gateway translation service, product dictionary or automatic fallback request.

On a qualifying first page a client that still sent the original script can ask the buyer before retrying. Han-only text may belong to either language. The host must use the conversation to determine language. An incomplete Shopify page keeps its warning. Private field labels are screened before the hosted supplier request, without using them to infer language.

## Spending the existing store budget

`SHOPIFY_GLOBAL_CATALOG_HOSTED_TRANSACTION` requires both hosted rank and hosted store read, an unfiltered explicit US first page, a successful primary response and the existing accuracy grant. With each setting explicitly enabled, the gateway prioritizes exact-name options, then titles containing all search terms, for the existing three-variant, 600 ms maximum budget. A stable private queue keeps unresolved options together and leaves the two public lists, their positions and tracking links intact. It caps each seller at two products and respects the remaining response deadline.

The transaction pilot checks local link eligibility before allocating slots. It skips a page already marked gone in the reader's short-lived cache. The reader would otherwise reject every check in that merchant batch. There is no additional storefront request.

The strongest readable match goes first. Remaining slots initially follow supplier order. If one seller occupies two slots, a single read at a different seller can replace the weaker repeat. The first check stays in place and unbound siblings stay together. Among alternatives, an exact search name takes priority and can replace a weaker repeat. A title containing all search words can replace another title at the same level only. A proven option cannot give way to an unbound listing. Every replacement requires an intact option with explicit catalog availability and a positive USD list price. Those observations justify checking the seller. Only the merchant reply can supply a store check.

The reader recognizes a bare host and its www alias as one seller. It never requests a second search or an extra variant. Requests with digits require the full normalized phrase in order, without extra words for a ranking hint. This can miss legitimate long titles but avoids treating a model extension or a different quantity as the requested item.

For a repeated seller with no ranking evidence, mixed-script queries have one extra way to allocate a read. A different seller's intact single option must reproduce all Latin and numeric terms as whole tokens, including a word of at least three letters and a number with a unit or suffix. It can take a duplicate slot that lacks this evidence. This may add one merchant batch within the same variant and time limits. The private tie check cannot establish a match, supply a ranking hint or change a purchase decision.

On an unranked Chinese, Japanese or Korean request without numbers, a different store can also qualify with an identical full title, brand and option label. Partial phrases can describe accessories and do not qualify. The shortlist excludes paths the merchant reader cannot use, including script and JSON endpoints.

For a named product with a numeric identifier and a trailing quantity, a repeat seller can omit the identifier and explicitly list a different amount in the same unit. A different store printing the entire model phrase followed by specifications can get that check. The size there is still unconfirmed. Neither unit conversion nor a claim of compatibility follows from this check. The first check, product order and buyer choice are unchanged.

Raw option and stock conflicts are recorded privately during normalization. The comparison withholds contradictory evidence for both the earlier rank experiment and the new transaction comparison. A default option cannot override an unseen color, a second schema axis or explicit zero stock. Conservative exclusions can also hide consistent but unsupported data shapes.

Only a fresh same-request merchant observation for the intact displayed option can earn a transaction hint. Even an exact search name can omit a buyer constraint. Longer names with shared words can describe the wrong product. The host must check the original request against both lists first and use store evidence to break relevance ties. A changed price is identified explicitly. An unverified primary price cannot become a store reading. Missing, stale or sold-out responses cannot win by reverting to an earlier Shopify snapshot.

The hint identifies positions for inspection. Checkout still requires buyer choice, a fresh purchase preview and consent. A price or stock reading cannot establish delivery, payment acceptance or a successful order.

## Changes to the shared limit

The cached reader exposes the smaller of its original limit and the current one. Each search shares one counter across its merchant batches. Inside the lookup slot, the reader checks the current limit and charges all IDs before calling the merchant. A failed lookup still consumes its slots. A reduction cannot recall requests already dispatched. These limits apply with transaction ranking enabled or disabled.

## Verification

Use the signed local OAuth fixture, the real adapter with synthetic supplier responses, and the hosted reader and ranking tests. Verify that disabling the feature restores the original lookup order. Test live query phrasings independently of host adoption. Offline replay with reconstructed options can estimate which rows get checked, but cannot substitute for observing actual supplier evidence.

Run `node --test tests/hosted_seller*.node.test.cjs` for offline seller coverage. The coverage fixture records the variant IDs that reach the mock merchant transport through the actual reader. It checks that a failed or sold-out seller cannot supply an in-stock hint for a different seller.
