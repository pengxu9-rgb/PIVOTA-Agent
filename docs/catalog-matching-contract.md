# Catalog matching contract · review draft

**Release status: blocked.** This change adds offline tests and fixtures only. A passing baseline means the observed failures remain inside a known set. Do not activate search or expand access on that basis.

## Run and interpret

From the repository root with gateway and MCP dependencies installed, run both commands. All transport, database and merchant boundaries used by the new suite are synthetic. The preload also blocks external network access.

```sh
node --require ./tests/_support/netGuard.cjs --test mcp-server/test/matchingContract.test.js
MATCH_CONTRACT_STRICT=1 node --require ./tests/_support/netGuard.cjs --test mcp-server/test/matchingContract.test.js
```

[The suite](../mcp-server/test/matchingContract.test.js) is automatically discovered by the PR Node runner. The second command is an intentionally failing readiness check on the baseline. Its setting is local to tests. On ca4dfd8af with these tests, baseline passes 19 groups and strict fails 11. The groups overlap. These counts do not measure production accuracy.

- An unfamiliar case, provider or failure type fails the baseline when observed outside its explicit exception list. A correction can pass immediately. Remove the corresponding exceptions in the same fix so the defect cannot silently return.
- Require separate review of any new exception or expected label change, including a concrete counterexample and a neighboring positive. Do not regenerate expected results from the implementation.
- Before activation require strict success on every supported route. Replace legacy proxy checks with assertions on the richer consumer contract as it ships. Legacy feature-off behavior that contradicts safety requires an independently reviewed fix or evidence the path is disabled for the release cohort. A clean strict run alone cannot prove coverage of unimplemented fields or real integrations.

## What a decision means

[The 60 adjudication cases](../mcp-server/test/fixtures/matching-v2.json) contain only synthetic data. M01–M44 are the base set. Six explicit role conflicts and ten evidence variations complete it. The comparison annotation is a test premise for evaluating a comparator separately. A parser sees only the raw buyer request and permitted context. Never pass expected roles, witnesses or result labels to retrieval.

| Fact | Contract |
|---|---|
| Product | Keep plausible parents even when the requested option cannot be resolved. A different product or a policy denial cannot supply a target. |
| Requested attributes | Distinguish unknown, supported, contradicted, unrequested, suppressed and inapplicable. Bind all constraints to a single sibling within one source, seller, product, market and coherent snapshot. Preserve conflicting evidence as uncertainty. |
| Witnesses | Stable option IDs that demonstrate every explicit buyer constraint together. Multiple witnesses are valid. No witnesses can also mean missing evidence. |
| Unique match | Require one witness, all relevant axes resolved, all competitors ruled out, a coherent snapshot and complete relevant siblings. An independently authorized lookup of an explicitly requested unique ID can demonstrate that ID only. A discovery match never selects on the buyer's behalf. |
| View | A rich host can show a permitted parent or a proven option. Omit an unsafe representation. Preserve attribution. Affiliate or parent links cannot establish live price, availability, purchase rights or consent. |
| Search outcome | All fixture searches are partial. Never assert a definitive miss. Scope exhaustion, sibling coverage, applicable axes and snapshot consistency are independent. |

Defaults are a US listing, one seller and source, a permitted parent link, stable native row IDs, coherent snapshot and complete siblings unless overridden. `axes` is independently supplied schema evidence. Null means unknown. Omitted Fit on a Size + Fit product is distinct from a Size-only product. `intentForComparison: null` means the relevant roles remain ambiguous. `{}` means no option requested. M03 and M11–15 deliberately leave the same title ambiguous until the buyer supplies a role in the paired case. A unique choice needs positive evidence, including size or amount units and literal code digits.

The suite checks fixture consistency and compares **observable** scoring behavior on 55 cases. M39–42 and M44g concern policy or link availability and use separate path tests. Today's scorers do not receive the fixture's schema, snapshot or completeness annotations. A strong primary decision can stop retrieval. A price on a single remaining option can look like a verified choice. Both are risk indicators. Neither proves an actual buyer selection. The future matcher must be tested against every expected field independently.

## Source and host capability map

[Gateway wiring](../src/server.js) composes the wrappers for both native MCP and UCP. A primary response may already be projected. Re-evaluate policy before disclosure and preserve scoped vetoes when copying or reusing a response.

| Source or consumer | Available evidence and limits | Required boundary |
|---|---|---|
| [Primary catalog](../src/services/catalogDiscovery.js) and [first-page policy](../src/findProductsMulti/policy.js) | Product titles and variable option fields. Rank and `catalog_match` can narrow results or prevent fallback. | Keep product relevance separate from a verified variant and from permission to consult another source. |
| [Storefront](../mcp-server/src/federatedStorefront.js) | At most five products. Variant pagination up to 100 per product. Siblings may share the page URL. Mixed rejected rows can disappear. | Carry omissions before filtering. No option identity from a common link or search exhaustion from HTTP success. |
| [Global Catalog](../mcp-server/src/hostShopifyCatalogClient.js) | Strict discovery validates raw variants. Normalization can discard one invalid sibling. [Grouping](../mcp-server/src/federatedCatalogMatch.js) caps displayed options at 20. | Evaluate before truncation. Preserve verified tracked links and mark incomplete groups. Never infer an authorized parent by stripping a query. |
| [Legacy catalog](../mcp-server/src/globalCatalogServeDoor.js) → [recall](../mcp-server/src/recallServeDoor.js) | Listed callers can supply catalog rows to the broker and an authenticated handoff can enable a live shortlist. | No first-sibling link, price or SKU default. Never transfer proof between offers. |
| [Federated discovery](../mcp-server/src/federatedDiscovery.js) | An enrolled, ranked caller ranks primary rows before adding provider rows. A store scope bypasses ranked primary. | Preserve scope, late vetoes and grants. Supplemental items do not enter that primary shortlist. |
| [Affiliate](../src/services/recallAffiliate.js) and [other stored feeds](../src/services/recallShopline.js) | Approved affiliate output is a public link only. Other stored feeds may participate in legacy recall under separate permissions. | No price or offer upgrade from feed fields. A new feed needs its own fixtures and evidence declaration. |
| [UCP](../mcp-server/src/ucpResponseShaper.js) and [item IDs](../mcp-server/src/ucpVariantIds.js) | A product card requires price. A product ID can appear as a variant ID. Real choices can use a composite ID. | Keep verified product-grain behavior. Withhold unsafe cards. Do not manufacture a price, real variant or consent. |

Tests cover simulated API-key and hosted OAuth contexts and serialized response objects. They do not establish external host availability or actual signed-in operation. The legacy probe grants the handoff in a stub and uses a recording reader. Both flag modes requested 110001 with Fig first and 110002 with Plum first. The federated control requested neither. An injected reordered price response and a copied veto illustrate failure modes without establishing that these transformations occur in production.

## Ownership and exit criteria

| Work | Tests | Remove the corresponding exceptions when |
|---|---|---|
| Consumer safeguards | P01, P05, P09–12, P15, P18 | The offer key, shortlist, price association and host output are safe under reordering, duplication, lost metadata and revocation. Prove copied state stays safe or enforce a tested boundary preventing such a copy. |
| Source adapters and matcher | P02–07, P13–14 | Typed evidence reaches the matcher. All adjudicated examples and the 27 ambiguous product families retain valid positives. Compare explicit option decisions separately from listing visibility. |
| Routing and operations | P08, P16–17 and policy probes | Distinguish partial results from an exhausted miss, preserve scope and isolate budgets. Run enabled load and rollback tests with cache versions isolated. |

The fixture checks include deliberate invalid expectations. These component tests cover representative cases in each family. Further required work includes independent raw-parser labels, mutation testing of the future engine, actual host serialization, cold and warm cache replay, schema drift, realistic load, and release-cohort holdouts. Each escaped defect needs a reproducer and a positive neighbor. Keep original product census coverage, including independent domain exclusions. Freeze targets before filtering and report losses by stage, source, host and market. Do not let abstaining on every ambiguous input hide declining product recall.
