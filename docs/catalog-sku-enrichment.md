# Offline Shopify SKU enrichment

This module evaluates reviewed seller translations against a bounded catalog snapshot. It has no production registration, seller onboarding, database writes, live reads or purchase actions. It never translates buyer text into a newly asserted SKU fact. Catalog users can search in Simplified Chinese, Traditional Chinese, Japanese or Korean against an English listing with a matching localized title. The result is informational.

## Inputs and trust

Take one seller, one visibility scope, one market, one currency and one revision per build. Use a complete canonical SKU snapshot for each included parent. A trusted operator provides a separate immutable review from an approved source. The reviewer verifies seller ownership and data rights, the exact item and variant, the native brand and product type, all size, quantity, compatibility and option constraints, and any negative modifiers. The review is an input to this offline process. Neither the command nor the feed grants permission. Never issue a review by hashing whatever the importer receives.

| Input | Required data |
|---|---|
| Canonical SKU array | Each row has merchant_id, platform, market, currency, revision, product_key, sku_key, source_product_id, source_variant_id, title and optional brand. Use a positive decimal Shopify variant string, the English listing title and the original SKU identity. |
| Localized title array | Repeat all nine identity and scope fields. Replace title and brand with canonical_digest, locale and native_title. Locale is one of zh-Hans, zh-Hant, ja, ko. The digest covers the complete canonical row. A single language may be present. All siblings of a parent must have identical language coverage. |
| Independent review object | Exact fields active, purpose, review_id, store_host, authority and listings. Only active true and purpose offline_catalog_evaluation are accepted. Each listing pairs sku_key with canonical_url. Require the exact HTTPS store, product path and single variant parameter. |
| Review authority | merchant_id, platform (shopify), market, currency, revision, enabled, locales, valid_from, expires_at, canonical_sha256 and translations_sha256. Times are integer UTC epoch milliseconds, including the start and excluding the end. The two SHA-256 values cover the independently reviewed feeds. |

The digest format is defined by canonicalDigest and feedDigest in src/services/catalogSkuEnrichment.js. Hashes are order-independent at the feed level. They detect changed content. They cannot prove translation quality, detect every mislabeled script, establish the source of a review, or identify a missing sibling absent from both reviewed and received canonical data. Trusted ingest must reject ambiguous JSON, including duplicate keys, before constructing the snapshot. In particular, the JSON preflight is for trusted local exports. It does not verify digital signatures.

## Independent language review

Use a separate validation snapshot from a trusted process. It contains merchant_id, platform, market, currency, revision, purpose (offline_translation_validation), active (true), valid_from and expires_at in UTC milliseconds, validation_id distinct from review_id, model_revision, aliases and rows. Keep this source outside the seller feed, seller review and request. The caller authenticates it. Separate objects or IDs alone cannot establish provenance.

Each alias contains brand, locale and alias. The registry must be scoped and unambiguous. Each row contains sku_key, locale, canonical_digest, native_title_sha256 (raw UTF-8), score (finite from -1 through 1), pass (boolean) and category. The offline experiment uses the following decisions.

- An independent class agreement (agree) can retain a translation even at low similarity. A conflict always vetoes it.
- For an unknown class without a structured class confirmation, pass must be true and the model score at least 0.55. Record unresolved reviewer uncertainty as unknown with pass false. Missing proof always withholds the translation.
- Class agreement cannot bypass the brand alias, model, color, SKU or store checks. The pipeline withholds a whole parent in a locale if a sibling fails. It checks ambiguity against the original feed before filtering.
- Similarity alone can mistake a container for its contents or reject an accurate translation. The threshold is experimental. Do not use it to authorize inventory or certify a production feed. An unregistered brand added to an unbranded title, ambiguous color terms and unsupported attributes still require review.

To compute score rows locally, use Node and a Python environment with numpy, onnxruntime and tokenizers. Tested with Node 24, numpy 2.4.6, onnxruntime 1.32.0 and tokenizers 1.0.1. Supply existing Xenova/paraphrase-multilingual-MiniLM-L12-v2 files for revision 2c4055b12046f11709e9df2c122e59ffbdc2f900. The encoder checks the tokenizer and ONNX bytes before use. It runs each distinct normalized phrase alone on CPU.

```sh
python3 -B scripts/catalog_translation/score.py "$MODEL_DIR" canonical.json translations.json > scores.json
```

Use only trusted local exports. The command returns scores and model revision. It cannot issue a validation snapshot, registry or seller review. Independent reviewers must check the product class in each language, supply aliases from a separate source, and bind the final decisions to the exact scope, SKU and title hashes. Recheck on changes to either feed. Keep all review files local.

## Optional structured facts

When the English or translated title is ambiguous, a separate catalog record can establish the exact product type and options. A trusted operator supplies readSkuFacts. It returns a deeply frozen snapshot with stable identity, independent of the localized title review. Only offline callers may supply these dependencies. Neither a tool request nor the seller title feed can nominate an authority.

- Include merchant_id, platform, market, currency, revision, active, valid_from, expires_at, purpose (offline_sku_facts), a distinct facts_id, review_id, validation_id, canonical_sha256, translations_sha256 and items. Both full feed hashes are necessary because other locales may corroborate the product class. Each item has sku_key, canonical_digest and attributes. Supply one item per reviewed SKU.
- A matching validation row may include structured with attributes, class_confirmed and spans. Each attributes object is a flat record of exact normalized nonempty strings. Include product_type and all variant dimensions from the source schema, including units, brand and model where applicable. Use the same units and field names across languages. A missing, extra or different option fails the join. This checks consistency across sources. The reviewer is responsible for source completeness and authenticity.
- Set class_confirmed only after reviewing the canonical type, intended use, and the exact translated product and options together. A positive class review may resolve an unknown class. A conflict always wins. Leave class_confirmed false for option-only evidence. Uncertainty still blocks a title when the reviewer sets pass false and has no class confirmation.
- Leave spans empty except for a validated non-color option. Currently only one grain field is supported. Its span must contain field, source and translated, bound to exact unique whole phrases. Confirm the source value against the grain attribute and the translated phrase against an independent bilingual record. The validator checks for ambiguous color removal and compares remaining color options in both directions. It will not reinterpret a bare buyer query.
- The external authority must verify that a localized label describes this exact SKU. Equal attribute records cannot detect errors repeated by both sources. Do not generate missing options from similar titles, model scores, or other variants. Loss or expiry of any configured snapshot retires the lookup, including after asynchronous work.

## Local validation

Run with separate regular JSON files. The command reads the current approval window from the clock, refuses missing or expired scopes, and returns aggregate counts only.

```sh
node scripts/check_catalog_sku_enrichment.cjs review.json canonical.json translations.json validation.json
# Include the fifth file when the review contains structured evidence.
node scripts/check_catalog_sku_enrichment.cjs review.json canonical.json translations.json validation.json facts.json
```

The command exits with a failure on an invalid input. No prior index is loaded by the command. An approved empty translation feed contributes no localized matches. Synthetic test fixtures carry an artificial clock and are intentionally invalid under the current wall clock.

## Reader integration

A trusted process calls createReviewedSkuLookup in src/services/catalogSkuPipeline.js with canonical, translations, readApproval and readValidation. Each provider returns its own deeply frozen snapshot with stable object identity while active, or null on revocation. Keep the clock and authorization provider outside the request. Replacing or losing any configured snapshot retires the lookup. Build a new lookup on renewal. Never keep the old lookup as fallback after a failed refresh. Select only an already authorized scope before passing the callback as catalogProductEvidence to the offline reader. A plain lookup produced by createCatalogProductEvidence cannot authorize a translated result.

The reader uses only remaining slots in its existing candidate window. It rechecks current seller, active store and domain, canonical URL, variant pin, SKU, merchant, market, currency and offer evidence. It preserves literal recommendations, rejects ambiguous candidates, and rechecks approval after asynchronous work. Localized matches carry the original offer facts and informational_only. No title authorizes a price claim, checkout or other transaction.

## Tests

```sh
node --test tests/catalog_structured_{sku,colors}.node.test.cjs tests/catalog_{brand,color,translation}_validation.node.test.cjs tests/catalog_sku_enrichment.node.test.cjs tests/catalog_sku_evidence_reader.node.test.cjs tests/catalog_sku_preflight.node.test.cjs
```
