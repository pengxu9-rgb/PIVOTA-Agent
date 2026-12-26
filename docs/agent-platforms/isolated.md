# Private product-link pilots

Use this path for one new registration at a time. Keep the existing ChatGPT purchase client and direct credentials in place. The [public review drafts](README.md) and the [global registry cutover](cutover.md) serve separate purposes. Adding a private pilot leaves an absent `MCP_AGENT_ROLLOUT_JSON` absent. No grant, integration approval or settings change follows from a deployment.

## First two reviews

Run the offline guides. Neither command reads credentials or contacts a host.

```sh
node scripts/isolated_url_pilots.cjs guide claude oauth
node scripts/isolated_url_pilots.cjs guide chance direct
```

| Channel | Required evidence before onboarding |
| --- | --- |
| Claude | Confirm a private remote MCP connection, exact approved HTTPS callback from the host, confidential client credentials, S256 PKCE, an individual signed-in account and the exact `pivota.checkout` scope. Hold if the client can only use public registration, localhost or broader scopes. |
| Chance.ai | Confirm a server-side partner integration with one dedicated agent key and a verified, agent-bound buyer JWT. Check issuer, audience, key rotation, a stable subject and a distinct session. Refuse shared service credentials and user aliases that conflict with the subject. |

The same OAuth checks apply to separate approved ChatGPT, Gemini, Grok, Meta AI, Copilot Studio, Perplexity and custom registrations. Use `muse` for Meta AI only after confirming MCP early access. A custom server partner may instead use `direct`. The guide describes Pivota's requirements. Confirm actual client support independently before provisioning each host.

## Ordered release

1. Finish gateway #2868. Verify backend [#3324](https://github.com/pengxu9-rgb/pivota-backend/pull/3324) before the paired gateway. Claude Controller manages the approved main merge workflows. Leave the new settings absent. Check the existing signed-in ChatGPT inventory, one single-variant product read and one prepare. Compare an existing direct partner's inventory and normal authorizations privately.
2. Confirm the [reservation ledger and role checks](reservations.md) on every serving gateway. All instances need the same writable PostgreSQL primary. Check the actual deployment workflow and migration receipt. A missing table or execution privilege must block new work.
3. Only with separate authorization, provision a new agent using the backend's operator procedure. For OAuth use a new `agent_url_o_` identifier, a new `mcpc_url_` client and a distinct secret slot. For direct use `agent_url_d_` and a dedicated issuer binding. Each agent suffix has 16 lowercase hex digits and each client suffix has 32. Never reassign an identifier after retirement. Verify secret uniqueness across primary, supplemental, direct, service, emergency and internal key lists before delivery. Keep raw values in approved secret storage.
4. Compare private redacted inventories before registration. Confirm approval-table eligibility, seller exclusions, rail admission, starter limits, hosted shipping, price and consent requirements separately. The buyer should see delivery and payment only on the hosted page. Require a privacy review before involving external testers.
5. After authorization, supply the same isolated registry on backend web and gateway. There are at most 32 entries and 32 KiB. Each row is `[agent,platform,mode,buyer_rpm,client,slot]`. The OAuth mode is `url_pilot` with a slot matching `[A-Z][A-Z0-9_]{0,31}` for `MCP_PURCHASE_AGENT_KEY_<slot>`. Direct uses `url_partner` with two nulls. Never add these IDs to the primary, supplemental, catalog or global rollout lists. Invalid rows disable the isolated group. Missing credentials cannot restore ordinary permissions.
6. Independently approve named, expiring `MCP_URL_PILOT_BUYERS_JSON` grants on web and gateway. Require a buyer cap from 1–600 RPM and an exact caller override with 1–600 RPM and 1–20 concurrent requests. Require PostgreSQL, `MCP_URL_PILOT_ATOMIC_ENABLED=1`, and [caller enforcement](limits.md). Under observe, assess all existing URL registrations before enabling `MCP_URL_PILOT_LIMITS_ENFORCE=1`. A missing grant or quota leaves eligible signed-in owners with only `get_order`. Owner checks and normal abuse limits still apply. Removing a binding or key also stops owner lookup.
7. Use one approved host first. Stop on inventory drift, stale data, incorrect variants, quota faults or ambiguous responses. Pause by revoking its grant, retaining the binding and credentials for owner recovery. For rollback, drain existing work and [reconcile held reservations](reservations.md#recovery-and-limit-changes). Never retry a payment to determine an earlier outcome.

## Offline change comparison

```sh
node scripts/isolated_url_pilots.cjs compare < "$PRIVATE_REDACTED_CHANGE"
```

Supply one JSON object of at most 512 KiB. Serialize with `JSON.stringify`. Use the following fields only. Keep the input and all identifiers outside the repository.

* `baseline` and `candidate` each contain `web`, `gateway`, `fingerprints`, `overrides`, `first_party`, `limits_mode`, `pilot_enforce` and `atomic`. The two service projections must agree exactly.
* Each service records `primary` as the client and agent pair, `clients` as the supplemental tuples, `rollout` as the global rows, `isolated` as the isolated rows, and `grants_hash` as a private SHA-256 fingerprint of the URL grants. Use null for absent lists. Set `issuer` to `https://api.pivota.cc` and `resource` to `https://commerce.mcp.pivota.cc/mcp` only after verifying those exact values.
* `fingerprints` maps each agent, including existing direct and retiring agents, to a distinct private 64-character lowercase hex credential fingerprint. Preserve retired identifiers. `overrides` contains the compact raw override JSON string. Use the string `{}` for no overrides. `first_party` lists exempt IDs. Use the actual global limits mode and raw switch strings or null for absent switches.
* `addition` is the single new isolated tuple. `quota` contains the two positive integers `rpm` and `concurrency`. The exact caller is `oauth:https://api.pivota.cc#<client>` or `agent:<agent>`.
* `confirmed` contains the ten independent checks in [confirmations](../../scripts/isolated_url_pilots.cjs). Each must be true on independently verified evidence. Include service and emergency keys in the collision check. Unknowns are a hold.

The check permits only one appended row, its fingerprint and its exact caller budget. Even a passing comparison needs human review. The checker cannot inspect a deployment, verify operator attestations or grant access.

## Host qualification

Use the actual signed-in client against [the commerce MCP endpoint](https://commerce.mcp.pivota.cc/mcp). Confirm initialize, initialized, tools/list and exactly four tools. Call only `read_storefront_product` and `prepare_purchase` with a known single-variant US product. Verify the live selection, matching price in USD cents and offered hosted terms. Do not provide contact or address details, call `start_purchase`, accept terms or pay. Keep production probes, fixtures and signed-in host evidence separate.

Capture the five events using the [redaction and provenance contract](evidence.md). Independently obtain the expected opaque registration reference and both serving commits. Use a UTC lower bound from the actual rollout. Check the exact registration and channel locally.

```sh
node scripts/isolated_url_pilots.cjs certify "$HOST" "$CHANNEL" "$REGISTRATION_REF" "$SINCE_UTC" "$BACKEND_SHA" "$GATEWAY_SHA" < "$PRIVATE_CAPTURE"
```

A passing result still requires an independent reviewer to correlate private registration, grant, invocation and serving logs. It cannot establish payment success, host publication or launch approval.
