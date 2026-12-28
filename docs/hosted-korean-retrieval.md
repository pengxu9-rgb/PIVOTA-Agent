# Korean retrieval and cross-source comparison

This extension of [the hosted accuracy trial](hosted-search-accuracy.md) uses the multilingual assistant that already sees the buyer's request. The gateway sends the submitted search to the existing sources. It does not run a translator, infer the destination from Korean text, request a second query field or initiate a second lookup.

## One search for a Korean shopper in the US

With `SHOPIFY_GLOBAL_CATALOG_HOSTED_KOREAN=1`, a fresh tools/list gives the host guidance on the existing query field. If the description budget permits, the tool itself repeats the first-call instruction for clients that omit field descriptions. For a known US destination the host should set the market field to US explicitly and render a clear Korean product description as one concise English noun phrase on the first call. An omitted market defaults to US but does not qualify for response guidance. Keep the model and the requested item type, such as the distinction between a product and its replacement part. Preserve the material, color, quantity, units, dimension roles and exclusions. Keep buyer filters in their fields and respond in Korean. Ask the buyer about ambiguity before searching.

The host should translate compounds by meaning. For an accessory, name the part followed by the compatible model with its exact suffix. Distinguish the number of packs from the units in each pack. Preserve full capacities and measurement roles, such as width in millimetres. Keep inclusions and exclusions attached to the features they modify. A listing that says nothing about a feature leaves its presence or absence unknown. The gateway has no product dictionary and passes the submitted query to the existing sources.

A client with a cached schema can still submit Hangul. The existing search runs once. For a description written entirely in Hangul, the host gets a reminder to compare item type and required features by meaning if no displayed Shopify title contains Hangul. The host also gets a reminder if the request contains two or more distinct words of at least two syllables and no single title contains them all. Spacing and word order can differ. Each check only describes visible spelling. A translated item may still be the right one. Before a buyer-approved English retry the host should use the ordinary retail name for the product and preserve all required modifiers.

When no displayed Shopify title repeats all the number-bearing phrases together, a warning prompts a check of the exact option. On mixed pages, the warning identifies the one-based positions whose titles lack the requested wording. If a number occurs twice in the request, it must occur twice in the same title to clear the check.

The spelling check tolerates spacing, model dashes and comma thousands separators. It keeps fractions, decimals and numeric ranges together in both the request and title. For example, neither `1/2m` nor `.2m` repeats `2m`. The forms `1~2m` and `1m to 2m` describe the same range. A pack count of one and a length of two metres cannot supply that range.

A title can list several models under one family number. When adjacent alternatives separate the same printed number with different labels, the host is asked to check the selected model or size independently. A variant that just repeats the family title cannot disambiguate it. The check covers simple slash, comma and vertical bar lists. It can miss other word orders, scripts or separators.

A differently written equivalent can still trigger a warning. A title can repeat every number for the wrong reasons. The check cannot establish model compatibility, quantities or exclusions. It never classifies a product as a match, suppresses rows, changes seller checks or adds the request or title to the note.

On a successful ordinary page with Shopify results, when no result meets the request the host should show its proposed English phrase to the buyer and ask in Korean before trying it. A suitable match requires no retry. A partial Shopify page keeps its warning. An incomplete primary, a withheld query, a blocked search or a failed provider does not qualify. There is no automatic retry. The host knows whether a translation has already been tried. The gateway keeps no cross-call state. A client using old instructions or ignoring both descriptions can still send the original Korean text.

## Model options

For a request containing digits, a typed model option must include numeric evidence and match a complete ending of the request to earn an exact ranking hint. Put the model last when searching for a compatible part. A shorter model can otherwise appear inside a longer one. Numeric variant titles and labels get the same check even when the seller omits the option axis. Structured measurements, years and counts retain their ordinary comparison. This conservative test can withhold guidance when a valid model comes before the product noun. The listing remains visible.

## Comparing final results

The separate `SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK=1` switch adds a position to inspect when a visible product has a fully matching normalized name, including its brand or a proven option where applicable. The comparison preserves the order of words, models, suffixes and quantities. It abstains on uncertain variants or unsupported option values. It runs after primary filtering, deduplication and [store observations](hosted-catalog-store-check.md). On equal name evidence it prefers a freshly checked option in stock over a priced, available snapshot and then over a listing without both signals. Tied sources may each supply one candidate.

Before the adapter discards provider fields, the comparison checks the product and each variant for conflicting stock or option evidence. A declared option axis must agree with the returned variants in both directions. Missing sibling coverage, unsupported selections and contradictory availability suppress the suggestion. The listing stays visible. Evidence is scoped to the observed product in memory.

No ranking position selects an option, guarantees a match or authorizes checkout. This comparison is deliberately narrow. A longer seller title or a synonym can still be more relevant. The assistant must compare both lists against the buyer's original intent. Both lists, their ordering, URLs, attribution and purchase steps remain intact. No federation or access to a separate ranked endpoint is granted.

### Choosing a result to inspect first

On eligible pages the comparison checks the final listing against its original seller, title, linked option, catalog price, stock and observation time. A copied listing that changed after retrieval loses its priority. Primary offers also lose priority on failed stock checks, suppression or a requirement for further commerce verification.

Among equally relevant exact options with a fresh positive store check, put a confirmed listing price ahead of a changed or missing listing price. A lower new price still needs confirmation. Keep changed prices visible and keep the warning. This preference never overrides a better title or selects the cheapest seller.

In comparison mode only, when both exact comparisons abstain and the first Shopify title lacks requested wording, a later intact in-stock listing may warrant inspection. Require the full phrase in order, allowing limited punctuation between words or a marked brand matching the supplier brand. Preserve codes and quantities. The note is only about wording. It cannot give that result more merchant reads, transaction priority or verified status. The provider arrays remain in their original order.

## Isolation and verification

Both settings are optional, default off and refused by sandbox startup. Guidance needs the existing single active accuracy tester. Response guidance requires the explicit US first page and the existing authorization and privacy checks. Filtered or ambiguous pages skip the new response advice. Both switches also activate a privacy check for Korean personal and credential field labels on the hosted Shopify path before supplier dispatch. It checks the full bounded input before query truncation. No log or instruction contains such fields. Removing a switch stops its new guidance. Hosts can retain descriptions until tool discovery refreshes.

Run `node --test tests/hosted_korean*.node.test.cjs tests/hosted_cross_source_rank.node.test.cjs tests/hosted_rank_adapter.node.test.cjs tests/hosted_catalog_reader.node.test.cjs` with local loopback available. The signed fixture verifies discovery and search, account isolation and revocation. The ranking fixtures check hidden option conflicts, partial data, store disagreements and final positions. Account QA of English renderings measures retrieval for those particular inputs. It does not establish that any client has adopted the new hints.

## Optional ordering for descriptive US searches

`SHOPIFY_GLOBAL_CATALOG_HOSTED_DISCOVERY_RANK=1` is a separate, default-off experiment. It also requires hosted rank, an active accuracy tester and a clean, unfiltered US search. It abstains in store-read, transaction, replacement and deferred-deduplication modes. Keep the original exact comparison for precise option evidence. Sandbox startup refuses the new setting.

On a descriptive English query the experiment compares the requested product noun and modifiers with the already visible listings. It may move one matching Shopify listing to the front of the supplemental list, after deduplication and before numbered warnings. A supported primary title takes precedence. Neither the primary array nor any option list, URL, score, seller or stock value changes. A wording note directs the host to compare the listing. It does not establish an exact option, fresh stock, seller verification or purchase permission.

The product noun must finish the item phrase in the title. A recognized option such as a color can follow the noun. Other recognized details include a shade name starting with the requested lipstick color, a mug capacity with an optional finish, and a sheet-mask ingredient before the matching use clause. These checks use the full ending so that an additional product noun still prevents promotion. This lets “summer dress – red” qualify for “red dress” while “red dress sewing pattern” can qualify for “dress pattern”. An option cannot supply the product noun.

For a Shopify promotion, a visible “for” or “with” clause normally needs to match the requested phrase. The title can describe a watch with a metal bracelet or a single apparent activity such as “for hiking” on an otherwise unqualified search. A family and adult board game can satisfy an adult request when the audience explicitly includes adults and any trailing player count, age and publisher wording fits the supported format. A mug described as coming with a lid requires a positive capacity in the same observed option’s size, capacity or volume field. A compatible size on a standalone lid cannot qualify it as a mug. A separate option label must still pass its own checks. A bracelet alone and a game addressed only to children remain ineligible. The “ing” ending alone cannot reliably identify an activity. A valid listing with an unfamiliar suffix may also miss a suggestion. An existing primary match can retain priority with an additional “with” clause or a common size suffix. Neither confers purchase authority.

The supplier can omit sibling totals. In that case a listing can qualify for a wording comparison only from an observed, available USD option with consistent visible attributes. One option must account for all matching evidence beyond the product title. Missing siblings cannot supply evidence. Explicit partial coverage, dropped options and contradictory seller data cannot qualify. The stricter complete-coverage checks for exact comparisons and live reads still apply. Turning off the discovery flag restores the original order and removes this note.

Run `node --test tests/hosted_discovery_rank.node.test.cjs tests/shopify_global_catalog_serve.node.test.cjs` to check the request and response boundaries.
