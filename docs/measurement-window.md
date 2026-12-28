# Gateway measurement windows

This change ships off. One JSON file in the gateway image can select one existing measurement for one UTC day. The selector cannot assign an agent, enable ranking, change purchasing permissions, request prices or withhold results. It makes no change to Cloud Run service configuration.

## Activation review

Check current settings privately before choosing a window. Use the designated release controller for each release and rollback. Require the exact reviewed head, explicit approval in that chat and a merge to main followed by its normal deployment workflow. Preserve all prior holds. Leave the manifest off during any other rollout. Rehearse the selected mode with staging traffic or controlled fixtures first.

1. Verify the intended service is gateway, the deployment has an explicit production or staging label and an ordinary gateway revision name. Both legacy measurement variables must be absent. A configured value, including off, vetoes the window. Legacy behavior stays in effect. Skip if the existing recommendation live mode is withholding prices.
2. Pick a stable period with an eligible baseline, log budget and time to reverse through another PR. Plan a future start after deployment verification. The absolute time limit runs from the reviewed timestamp even if rollout is delayed.
3. Preview the one-line file with `node scripts/preview-measurement-window.cjs <measurement> <environment> <YYYY-MM-DDTHH:mm:00Z>`. The command prints JSON only. The activation PR should change only `src/config/measurementWindow.json` and include the intended scope, UTC interval, baseline and rollback reviewer. Use the same process for the one-line off change printed by `node scripts/preview-measurement-window.cjs off`. Restore off before any later window.
4. The controller verifies revision, traffic, configuration, purchase safety and the first eligible events after activation. Select only approved numeric and boolean fields for analysis. Existing hosted events have identifiers. Never export complete log bodies.

## Select one mode

* `hosted-relevance` corresponds to `SHOPIFY_GLOBAL_CATALOG_HOSTED_RELEVANCE_SHADOW=1`. Require one existing authorized hosted tester and testers-only OAuth. Leave accuracy, ranking, discovery, transaction, model guard and store reads off. Existing identity and grant checks still run. Direct, expired, revoked and deferred responses are ineligible. From `shopify_global_catalog_serve`, use `relevance_shadow_ms` and the fields in `relevance_shadow`. Track skipped and unavailable separately. Divide top changes by completed comparisons only. These counts cannot judge whether a new order would be better.
* `recommendation-prices` corresponds to `RECO_OLD_PRICE_WITHHOLD=shadow` and covers the eligible recommendation path service-wide. From `recommend_old_price` in shadow mode, sum rows, live, cache, stored_fresh, stored_old, stored_undated, unavailable, unchecked, unpriced and lose_price. The lose_price count estimates potential suppression and includes unverified prices. It does not establish an incorrect price. Check category totals against rows. Compare price verification calls with the same request mix before activation.

## Pause and rollback

For either experiment, inspect the first ten eligible requests. As proposed review thresholds, require at least 100 comparable eligible requests for an estimate and a stable baseline. Pause for rising errors, latency, logging cost or missing events. Stop immediately for new exposure, result changes, extra remote calls or a purchase-safety regression. Bring the prepared off PR to the controller. Expiry is automatic at 24 hours on the next gate evaluation, including on a stale revision. In-flight logging may finish later. Expiry has no effect on pre-existing environment overrides. Verify that the incremental fields or events stop. Never extend the tester grant to obtain a larger sample.

## Local rehearsal

Run `node --test tests/measurement_window.node.test.cjs tests/window_signed.node.test.cjs tests/window_prices.node.test.cjs`. Each test file runs in its own process. Signed calls use a local issuer and mocked suppliers. Tests set the manifest in memory for the test process only. Repeat with `SIMULATED_TARGET=production` to run the identical local simulation against the production label. This does not contact production.
