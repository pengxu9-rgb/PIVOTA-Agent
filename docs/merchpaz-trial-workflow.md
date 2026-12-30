# Original hosted buyer trial

This workflow change is inert. It includes no request, private value, new credential, grant or permission. The service continues its usual image rollout. The optional step has no dispatch path.

## Approval boundaries

Use the designated release controller. Keep this draft and the application draft on hold for independent review. Treat every subsequent request as a special operation requiring Peng's separate authorization for that action and exact head. Green CI for a workflow or an application does not authorize database changes, private settings, entitlement, activation or purchasing.

A request must have one commit on the latest protected main and change only `scripts/ops/merchpaz-request.json`. It is a regular 100644 file with three keys in this order, `action`, `base` and `trial`. Use compact JSON and exactly one trailing LF. The base is the full parent SHA. The trial identifier is `original-20261226`. No account data, free text, arguments, SQL, endpoints, secret names or secret values are accepted. The independent reviewer must confirm that version 1 of each required private approval is the attested original before approving an activation request. Never attach credentials or the underlying records to a PR.

Only the initial merge-triggered production run can act. The job verifies the protected main tip, the merged same-repository PR, its only parent, identical source tree and the application file hashes. No marker change means no request. A later release cannot replay an old marker. Renewals after withdrawal are refused. Do not delete the marker to withdraw. All transitions use the same PR process.

## Operations in this repository

Require the reviewed #2914 application files. Hosted ranking is independent of migration 345. Confirm the sole original hosted agent and tester, no conflicting catalog routes, and no global primary title, transaction, model guard or store-read switch.

1. `rank` binds the accuracy selector to the existing sole hosted agent and enables only the two hosted ranking and discovery flags with the approved scope reference.
2. `rank-with-titles` is an alternative initial request requiring explicit approval for scoped primary titles too. Pick only one initial request. No transition grants search access, adds testers, changes translations, enables the backend index, widens a store budget or changes purchase authority.
3. `withdraw` removes the gateway trial. Follow the paired procedure below.

## Private approval and eligibility

Before either activation, verify the original enrollment privately and retain its original expiry. Both services need the same immutable Secret Manager reference `SHOPIFY_HOSTED_TRIAL_SCOPE_JSON:1`. Confirm the version contains only the original approved search scope with the exact issued and exclusive expiry times. The approval must be independent of the mutable tester registry. The deploy job compares the live single tester, issuer, client and agent with the original gateway revision and checks the seven-day window. The backend authorization service must be enabled with the same issuer. The peer service must be off or using the complete approved trial configuration. Eligibility checks use metadata only. The job cannot attest the contents of a secret, generate an entitlement or repair missing permissions. Missing original evidence, versions, access, or controller confirmation blocks activation. Do not issue replacement credentials or extend access.

## Runtime checks and timing

Confirm the existing deployment identity can read the peer's Cloud Run service and revisions and the original gateway revision. It must also be able to read successful Cloud Run request logs in the production project. The helper sends a fresh marked health request and requires a matching HTTP 200 log on the serving revision before creating any job or changing trial settings, including withdrawal. An empty log read is a hold. The probe contains no account identifiers. Compensation for an activation failure does not depend on a new logging read.

The gateway service deployment role alone does not establish access to web metadata or project logs. The 105-minute job timeout includes the ordinary image rollout. The monotonic clock starts before checkout. Each command must fit within the remaining time after reserving 20 minutes for compensation and five minutes for job completion. The helper rechecks the deadline immediately after the 10% traffic change and again before promotion. Restore operations can spend the compensation reserve. Missing permissions need separate resolution. The workflow grants none.

The new revision starts at zero traffic on the same image. All other configuration and secret references must match. Promotion requires 10% traffic, three successful request logs attributable to that exact revision and healthy responses. The serving commit alone cannot distinguish a configuration-only candidate. If activation fails, the workflow attempts to return traffic to the old revision and restore the prior service template. It may reverse only its own exact trial changes. It checks the replacement revision against the original settings before promoting it and confirming health. Unrelated drift or an unconfirmed rollback requires reconciliation before another image release can inherit the template. Any failure or uncertainty stops the queue for independent reconciliation through a reviewed PR. Do not dispatch a retry or make a manual production change.

Before preview or ranking activation, verify that `STOREFRONT_READ_PRICE_WRITEBACK` on web and both `SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED` and `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED` on the gateway are off. The trial cannot authorize writes to shared offers or shared supplier calls. Withdrawal remains available independently of these switches.

## Early withdrawal

Prepare paired `withdraw` requests on both repositories. Withdraw web preview first and verify its rollout, then withdraw gateway ranking and verify its rollout. If the other side is already off, still verify it. No cross-service writer, simultaneous traffic switch or assumption that editing one registry cancels both is involved. Withdrawal does not require a current tester record, an open trial window or a working database migration. If a gateway accuracy selector remains, removal requires a match with the original approved agent on the pinned gateway revision. A matching current roster alone cannot prove ownership. If the original agent metadata is unavailable or the selector was reassigned, hold for review without deleting the other agent's setting. It removes the local trial settings without trading away consent or restoring an active trial on a failed health read.

`TRIAL_LOCAL_OFF` establishes only the serving local state. The web leg can finish with a warning while gateway ranking remains active. The gateway leg fails if it cannot confirm both sides are off. Partial removal can be completed when the remaining trial settings are identifiable. Never replace or remove an unrecognized private version. A missing read or ambiguous outcome requires reconciliation. Require `TRIAL_BOTH_OFF`, fresh traffic and health checks and independent denial checks on both sides before declaring withdrawal complete. If either rollout fails, report residual access immediately. Keep the shared client, search enrollment and purchase policy unchanged.

## Verification

Use synthetic values only in CI. A configuration receipt cannot establish effective buyer access. After each separately authorized activation check the exact serving revision, traffic, health, purchase safety and the original buyer privately. Verify exclusion of a second subject on the same client, expired and replaced grants and direct callers. Only then repeat nonbinding connected-account tests. Never submit an order, payment or real cart during verification.
