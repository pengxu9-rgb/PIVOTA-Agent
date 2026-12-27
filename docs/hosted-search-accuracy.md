# Multilingual search on the hosted Shopify trial

This opt-in pilot helps a multilingual assistant show the most accurate item first for a known US market. Language and shipping destination are separate. English, Chinese, Japanese and Korean are the primary evaluation languages. Malay is an additional coverage check.

## What changes

The eligible native MCP tool description asks the host to express clear product descriptions in concise English for US search. Preserve product names, exact model numbers, units, quantities, colors, negatives and structured filters. Ask about unclear intent. Keep private information out of search. Compare both lists against the buyer's original request and answer in their language.

Some hosts cache the tool description. An explicitly US result page can also offer a buyer-approved English lookup if the first search missed, the terms are clear and the request has not already been translated. This is host guidance. The gateway never initiates that lookup or enforces a cross-call limit. Each call still passes the existing authorization, privacy, query, market and supplier checks. There is no new translation provider, query field or list of product keywords.

The gateway retains the order, identifiers, links and option attribution of every listing. An exact title can hide a conflicting option. Only the assistant sees the original conversation and can judge meaning across both lists. The note calls out incomplete supplier data and one-based positions needing verification. A different option's price or availability cannot support a requested variant. Every item still needs buyer choice and live verification. A cart preview cannot establish delivery, payment or checkout success.

## Scope and rollback

The default is off. The additional setting `SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID` must match the single hosted agent. The existing search tester registry must have one entry and that specific request must have the matching active grant at entry and reply. The experiment follows the sole authorized tester. Clear the setting before replacing that tester. The shadow lane must be off. Direct partner, replacement, recall and federated lists must exclude this agent. Sandbox startup refuses the setting. No grant is created or extended.

The result annotation requires an explicitly supplied US market on the ordinary first-page native path. Deferred broker results and fallback error pages stay unchanged. A translation offer also needs a successful unrestricted page with a clean query and complete provider response. No guidance is returned for a refused request. Removing the setting stops new guidance. A host that caches tool listings may need to refresh them.

## How to check

Run `node --test tests/hosted_catalog_accuracy*.node.test.cjs` with loopback available. The signed test uses a local issuer and simulated suppliers. It checks the tool listing, request isolation, unchanged search arguments and original purchase options. It cannot prove that a host follows the guidance.

Before any expansion, compare native searches, translated searches and the first suggestion actually shown by the host. Include measurements, exclusions, accessories, product editions, and a nonexistent model. Grade titles independently of price and rank. Require a separate live store preview for the exact option, record stale inventory and keep refusals distinct from empty searches. Keep only aggregate measurements. Check other locales and buyer markets separately.
