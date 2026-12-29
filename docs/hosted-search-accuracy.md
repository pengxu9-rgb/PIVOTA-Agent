# Multilingual search on the hosted Shopify trial

This opt-in pilot helps a multilingual assistant show the most accurate item first for a known US market. Language and shipping destination are separate. English, Chinese, Japanese and Korean are the primary evaluation languages. Malay is an additional coverage check.

## What changes

The eligible native MCP tool description asks the host to express clear product descriptions in concise English for US search. Preserve product names, exact model numbers, units, quantities, colors, negatives and structured filters. Ask about unclear intent. Keep private information out of search. Compare both lists against the buyer's original request and answer in their language.

Some hosts cache the tool description. An explicitly US result page can also offer a buyer-approved English lookup if the first search missed, the terms are clear and the request has not already been translated. This is host guidance. The gateway never initiates that lookup or enforces a cross-call limit. Each call still passes the existing authorization, privacy, query, market and supplier checks. There is no new translation provider, query field or list of product keywords.

The gateway retains the order, identifiers, links and option attribution of every Shopify listing. An exact title can hide a conflicting option. Only the assistant sees the original conversation and can judge meaning across both lists. The note calls out incomplete supplier data and one-based positions needing verification. A different option's price or availability cannot support a requested variant. Every item still needs buyer choice and live verification. A cart preview cannot establish delivery, payment or checkout success.

## Optional filtering for named models

The primary policy checks requested products in English. A model and a non-English description can bypass that check, allowing unrelated listings through with high confidence. The optional `SHOPIFY_GLOBAL_CATALOG_HOSTED_MODEL_GUARD=1` setting applies only to the active accuracy tester on a clean, unrestricted first US page. Clearing this setting stops the filter independently of the guidance.

The filter recognizes a Latin name followed by a printed series and model code or a compound code. A modifier can precede the model and a product description can follow it in the same request. Expressions of refusal or uncertainty on either side leave the page unchanged, even when the excluded model is absent. The filter checks external seeds and their canonical product records with Latin titles. A conflicting model number in the same series can outweigh a brand match. Compatible variants, shorthand alternatives, incomplete options, local listings and duplicate winners retain their protection. Offer pricing and promotion fields cannot supply a model identifier.

The filter abstains on ambiguous requests such as alternatives and ordinary sizes. It checks both sides of an identifier for exclusions, choices and comparisons. These language cues can only stop filtering. They never choose or translate a product. When other words precede the named model and a listing prints its full identity, the entire page stays visible so a reference model cannot displace another candidate. This conservative rule can preserve unrelated results too. Unfamiliar phrasing can escape the check. Short model codes without a capitalized series can still get through. An identifier cannot prove the requested edition or distinguish a device from an accessory. The existing safety and authorization gates still apply. No additional provider request is made.

When the visible list changes, a note explains the omission and the previous recommendation and confidence no longer apply. Cursors and continuation flags remain usable. An empty response without Shopify rows says `filtered_out`. The existing `own_left_out` count reports the number withheld without logging product or buyer details.

## Scope and rollback

The default is off. The additional setting `SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID` must match the single hosted agent. The existing search tester registry must have one entry and that specific request must have the matching active grant at entry and reply. This general guidance follows the sole authorized tester. Clear the setting before replacing that tester. Optional ranking also requires the independent approval below. The shadow lane must be off. Direct partner, replacement, recall and federated lists must exclude this agent. Sandbox startup refuses the setting. No grant is created or extended.

The result annotation requires an explicitly supplied US market on the ordinary first-page native path. Deferred broker results and fallback error pages stay unchanged. A translation offer also needs a successful unrestricted page with a clean query and complete provider response. No guidance is returned for a refused request. Removing the setting stops new guidance. A host that caches tool listings may need to refresh them.

## How to check

Run `node --test tests/hosted_catalog_accuracy*.node.test.cjs` with loopback available. The signed test uses a local issuer and simulated suppliers. It checks the tool listing, request isolation, unchanged search arguments and original purchase options. It cannot prove that a host follows the guidance.

Before any expansion, compare native searches, translated searches and the first suggestion actually shown by the host. Include measurements, exclusions, accessories, product editions, and a nonexistent model. Grade titles independently of price and rank. Require a separate live store preview for the exact option, record stale inventory and keep refusals distinct from empty searches. Keep only aggregate measurements. Check other locales and buyer markets separately.

## Approval for the original search window

Hosted ranking defaults off. In addition to the sole active search tester and the hosted rank switch, exact comparisons, discovery ordering, primary title ordering and transaction ranking require an independently approved `SHOPIFY_HOSTED_TRIAL_SCOPE_JSON`. Ordinary search access remains governed by its existing OAuth and catalog policy. The approval cannot grant access to search, a store, checkout or purchasing.

The private setting contains exactly one row in the form `[[scope_digest, issued, expires, true]]`. The two Unix timestamps are integers in seconds and must exactly match the original approved search window, at most seven days. The lowercase hexadecimal digest is SHA-256 over the UTF-8 bytes of compact JSON `["shopify-hosted-scope-v1", search_digest, issued, expires]`. The search digest is the existing verified `search-v1` fingerprint. Keep this approval independent of the mutable search registry. Never regenerate it automatically on enrollment, replacement or renewal. No individual values belong in a PR, test report or log.

The request checks its original approval on entry, before ranking and after final projection. A missing or malformed approval, a different subject, a new window, revocation or expiry disables ranking. Rotating both settings during a request also invalidates ranking for that response. Removing the approval disables it without removing the ordinary search grant. Sandbox startup refuses the setting.

## Optional primary title ordering

Keep the service-wide `SEARCH_PRIMARY_TITLE_EVIDENCE` off. It changes the shared search order and remains independent of this trial. The separate `SHOPIFY_GLOBAL_CATALOG_HOSTED_PRIMARY_TITLE` switch defaults off. A value of `1` requires hosted rank, an existing sole active accuracy tester and an explicit US first page. Store-read and transaction modes must be off. Sandbox startup refuses the switch.

The authenticated gateway loopback checks the existing beauty search contract and the original referral offer, including stock records omitted by the mapper. A private, single-use correlation carries no buyer or credential. Only the hosted response may move one visible title after a fresh grant check. The primary cache keeps its ordinary order. Cache hits, remote invokes, partial or changed pages, filters, expired grants and candidates outside the visible page keep that order. No search, stock check, checkout or purchase permission is added.

Run `node --test tests/hosted_primary_title_oauth.node.test.cjs tests/beauty_primary_title_evidence.node.test.cjs tests/hosted_primary_evidence.node.test.cjs` with local loopback enabled. All catalog and identity fixtures are local.
