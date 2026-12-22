# Catalog matching contract · Phase 3 draft

**General search activation and wider access remain blocked.** These safeguards also affect agents already receiving catalog results. Review that path separately before release. Both modes currently have zero matching exceptions. Results are from controlled fixtures.

## Run and interpret

From the repository root with gateway and MCP dependencies installed, run both commands. All transport, database and merchant boundaries used by the new suite are synthetic. The preload also blocks external network access.

```sh
node --require ./tests/_support/netGuard.cjs --test mcp-server/test/matchingContract.test.js
MATCH_CONTRACT_STRICT=1 node --require ./tests/_support/netGuard.cjs --test mcp-server/test/matchingContract.test.js
```

[The suite](../mcp-server/test/matchingContract.test.js) is automatically discovered by the PR Node runner. The second command rejects every baseline exception. Its setting is local to tests. The original baseline passed 19 groups and failed 11 in strict mode. Phase 2 passed 21 groups with known exceptions and 16 in strict mode. The initial Phase 3 draft passed 19 of 21 strict groups. With source coverage checks, both modes pass 22 of 22 groups, including all 12 unique positive cases through each provider with search enabled and disabled. These counts do not measure production accuracy.

## What Phase 3 changes

[The shared comparator](../src/services/catalogOptionEvidence.js) evaluates a single product observation. It separates evidence for a requested attribute from enough evidence to identify a single option. The primary policy keeps uncertain products eligible for display without treating them as a reason to stop retrieval or assert a definitive miss. Legacy ranking still retrieves candidates. An untyped code alone cannot resolve a competing color.

- Compare whole option labels on one sibling, including a reversed shade code and units printed together by the seller. Never compute an equivalent volume or add package sizes. A lone size abbreviation needs the separately declared option names to establish an alias match. Storefront requests those names. Global Catalog and native rows can supply them when available.
- The [component tests](../mcp-server/test/catalogOptionEvidence.test.js) compare 55 candidate cases in both orders using the declared schema and observation premises. Separate wire tests use serialized seller data. Native contract probes map declared names to `options`. Controls cover absent names, missing Fit, duplicate observations, conflicting sizes and differing pages from the same seller.
- M24 changes an apparel policy decision. Only for general apparel search, an exact product title with independent apparel evidence followed by a size can interpret a delimited `Adult / L` in the variant title as sizing when that size agrees. Other fields, other sizes, independent sensitive terms and ordinary search retain the existing checks. Review this boundary independently.
- M36, M44b, M44c and M44f keep the parent without a promoted price or a named primary decision. The stripped rows remain stripped. For all 12 unique positives, the same probe now requires both abstention on a stripped row and success on a separate complete observation. This changes the old assumption that a raw singleton can prove a named option. The full observation control supplies explicit pagination and matching sibling revisions uniformly. It does not read the fixture coverage or snapshot premise.
- [Backend #3245](https://github.com/pengxu9-rgb/pivota-backend/pull/3245) carries a reported sibling count or completed connection plus a consistent revision through native search. Missing coverage stays unknown. Storefront checks the first connection for completion. Global Catalog requires an affirmative count or exhausted connection for a proven option. A losslessly observed response with unknown coverage can rank a single informational candidate and label it with `observed_shopify_variant_id` and `variant_coverage=unknown`. It cannot mint `matched_shopify_variant_id`, a private proof or a live price read. Partial and conflicting data veto even that candidate. Each provider observation stays bound to the original normalized object, its ordered sibling references and contents, source, market and currency. Copies cannot initiate a live variant check.
- A product matching every search term can skip a generic second query even when a named option remains unconfirmed. This preserves the one-read limit in the hosted shade regression. Other permitted sources still use the ordinary policy.
- The 10,000-case partner census checks both the original request and a product-only lookup. The latter retains all 10,000 informational leads. The former retains 9,414 leads. Only the 586 independently conflicting structured size, color, width or format cases keep the fields on the option alone. All 156 missing-attribute cases keep the lead without proving the missing attribute. Each comparison checks the original URL, tracking pair, price and stock. See the [partner notice](catalog-partner-notice.md).
- The gateway carries validated native evidence through the transport cap. A canonical best offer can surface an option only when its own connected listing proves the matching singleton. Other SKUs, raw revisions, stock and payload prices are never promoted from the stored blob. Multi-option canonical products need separately eligible sibling data.
- General literal first pages get a final relevance check after policy and row removal. [Shared subject comparisons](../src/services/catalogSubject.js) can retain an already retrieved listing for a related product phrase or an English plural. Native search also accepts the supplied classification. Federated catalog search uses title words and preserves explicit brand and seller constraints. These weak matches cannot set a named decision, select a variant, rewrite provider queries or expand source permissions. The vocabulary is bounded and does not recover products that providers omitted. Partial pages do not imply a definitive miss. Empty pages lose stale positive match claims even with routing disabled. Search diagnostics expose bounded evidence counts. The invoke log separates parallel seed and canonical elapsed times without adding them twice. With general search and the existing database deadlines enabled, the seed arm shares the configured canonical deadline and still honors shorter per-query timeouts. Measure cold/warm results and tool-level timeouts before expanding access.
- The same comparison can affect existing partner results even with general search disabled. No new enrollment, source access, payment, live price or consent authority follows from these changes.

## Option confirmation follow-up

Shopify documents product `options` as inferred and says they "might not always be present". Its own search example returns one row beside a list of every size and color. Neither page documents a per-product variant count.

- A row is confirmed only with complete siblings, declared option names and every listed value present on some returned row. Otherwise the same row is `observed_shopify_variant_id`. Losing Fit no longer turns "Tee L" into proof. A generated test removes evidence and checks that no confirmed match appears.
- The Global Catalog adapter keeps the listed values. When the whole request reads as listed values, one per option, and one of them is not the returned row's, that row's price is withheld. Both sides are spelled the same way first (`#23`, "extra large", "2x large", "pack of 3", "12 ounce", a size or number label). If the request can be read in several ways, each reading must name something this row is not: "Tee red rose m" on Red / M, when the product lists Red Rose and Rose M. A value that only starts or ends the request ("extra large" ends with "large") withholds nothing. This needs no vocabulary. Prefer it over adding words to `colors`, `clothing` or `finish` in `listingConflict`. Those lists remain only for products that do not list their values.
- `requested_option_confirmed: false` marks a kept sole listing whose own options, spelled as above, do not account for the buyer's extra words. Some spellings could also mean another value: a padded number ("02" for 2), oz for a value printed in ml, a shade without its code ("plum" for #2 Plum), swapped words in a color or size ("grey heather"), and "cal king" for California King. These confirm the row only when the product lists that option's values, this row's among them, and no other listed value fits. A list of 250 values may be cut short, so it does not count. "us 9" is confirmed only on an option named US Size, because a plain 9 can be a UK or EU size.
- A listed value always wins over a looser spelling. When Cal King and California King are both listed, "cal king" on the California King row withholds the price. This is intended. The same goes for "us 9" on 9 when US 9 is listed, and "black" on Jet Black when Black is listed.
- Both checks skip a list of more than 50,000 characters and stop after a fixed number of comparisons. The price then stays, and the row is unconfirmed unless its own values account for the words.
- Not covered. A native row whose source reports a complete count still needs no option names, so `catalogDecision` trusts it without them. The backend Shopify and WooCommerce writers compare the option count before they record coverage. Stored seeds do not. Require names, or the same comparison, before a seed writer records coverage.

## Stored listings that carry the shop's option list

The storefront feed states no variant count, so a stored listing can never show complete siblings. It does name every option and every value. Native search can pass these on as `listed_options` (backend switch `SEARCH_LISTED_OPTIONS_ENABLED`, off by default). This route needs that switch and general search. Neither is on.

- `listedChoice` names one served row when the buyer's words match every one of its options, and still match only that row if the shop sold **every combination** of the values it lists. A sibling we never saw is then a different option by definition. Example: `red rose m` stays open when the shop lists Red, Red Rose, M and Rose M, even if only one such row exists.
- It requires `all_values_seen: true`, the same rows as the list, unique option names and at most 1,000 combinations. Every option must be named by the buyer. A single `Size: One Size` is not filled in for them.
- It can only add a match. When it names nothing, the row is judged as if the list were absent. So an old list cannot reject, hide or demote a product, and a missing combination is never read as "not sold".
- Stock, format and measurement checks still apply to the named row. It grants no price, purchase or live-read authority.
- Kept rows gain `selected_options` for display. The raw list, a count or a snapshot is never added, so the result does not pass as complete coverage. The transport keeps 8 rows and 3 offers per product. When it cuts a row that this rule or a complete set of rows names, that row takes the last place, with its own offer if it has exactly one. The first row and price stay. This part needs only general search.
- Native rows only. Shopify documents Global Catalog product options as inferred, so partner rows keep the rule above.
- [The tests](../tests/listed_options.node.test.cjs) read real backend search output from `tests/fixtures/search_listed_options_v2.json`. The backend test of the same name checks that its search still produces that file. Update both copies together.

## What Phase 2 changes

- The legacy catalog and federated adapters compare complete structured option labels after the product name, optionally prefixed by the brand. They resolve before the display cap. The guard requires a consistent set of recognized option roles, one matching sibling and distinct IDs. Ambiguous wording, unrecognized roles, negative requests and known omissions block selection. A declared count mismatch or dropped sibling suppresses a lead for the affected product. Product pagination does not imply incomplete siblings. An undeclared omission is still possible. Full schema, snapshot and coverage guarantees belong to the next adapter phase.
- A shared bare page can appear as `product_url`. The legacy partner projection preserves the original informational fields of an intact single-option product. This fallback supplies no proof to live recall. If only option links exist, retain them on `catalog_variants` without manufacturing a parent. When one option is proven, `matched_shopify_variant_id` identifies the informational price and stock, with the supplier's original attribution. It cannot stand in for purchase arguments, price verification or consent.
- Under the optional recall handoff, only a private, intact catalog match can initiate the variant read. A common page, serialized row or affiliate link supplies no such authority. Verify each merchant page and variant independently of response order. Require a fresh answer for the requested market and currency, explicit stock and the same variant ID. A verified result includes `variant_id`. Deduplication keeps the winning source's own evidence.
- A projected UCP response must retain the original positive policy decision to permit supplementation. An informational discovery card cannot become a native priced UCP product.
- M07 retains a supplied parent for a padding difference such as `#02` versus `#2 Plum`. It establishes no equivalent code or selected option. The paired role conflicts use buyer language without test annotations.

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

The suite checks fixture consistency and compares **observable** scoring behavior on 55 cases. M39–42 and M44g concern policy or link availability and use separate path tests. The raw scoring harness passes no private completeness markers. M36, M44b, M44c and M44f exercise the missing-evidence path in both flag modes. Separate real-client tests cover declared count mismatches, malformed siblings, unrelated invalid items and pagination. The scorers receive neither expected decisions nor the fixture's role annotations. A strong primary decision can stop retrieval. A price on a single remaining option can look like a verified choice. Both are risk indicators. Neither proves an actual buyer selection. Continue testing each consumer against the expected fields independently.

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

Tests cover simulated API-key and hosted OAuth contexts and serialized response objects. They do not establish external host availability or actual signed-in operation. The legacy probe grants the handoff in a stub and uses a recording reader. In both flag modes the legacy path now requests 110002 for Plum in either order and neither variant for a bare product name. Supplemental federated rows stay out of the primary shortlist. The tests also inject reordered and duplicated prices, missing IDs and copied vetoes.

## Ownership and exit criteria

| Work | Tests | Remove the corresponding exceptions when |
|---|---|---|
| Consumer safeguards | P01, P05, P09–12, P15, P18 | The offer key, shortlist, price association and host output are safe under reordering, duplication, lost metadata and revocation. Prove copied state stays safe or enforce a tested boundary preventing such a copy. |
| Source adapters and matcher | P02–07, P13–14 | Typed evidence reaches the matcher. All adjudicated examples and the 27 ambiguous product families retain valid positives. Compare explicit option decisions separately from listing visibility. |
| Routing and operations | P08, P16–17 and policy probes | Distinguish partial results from an exhausted miss, preserve scope and isolate budgets. Run enabled load and rollback tests with cache versions isolated. |

The fixture checks include deliberate invalid expectations. These component tests cover representative cases in each family. Further required work includes independent raw-parser labels, mutation testing of the shared engine, actual host serialization, cold and warm cache replay, schema drift, realistic load, and release-cohort holdouts. Each escaped defect needs a reproducer and a positive neighbor. Keep original product census coverage, including independent domain exclusions. Freeze targets before filtering and report losses by stage, source, host and market. Do not let abstaining on every ambiguous input hide declining product recall.

## Replacing the old ranker

`catalogDecision` still combines the shared comparator with `exactProductRank`, which holds lists of shades, sizes, finishes and formats. [The comparison](../src/services/catalogMatchComparison.js) computes the same decision without those lists and logs where the two differ. It never changes a result.

- It reads the policy's rows and recorded decisions before `named` rows replace the page, so a row the old ranker removed is still counted. While general search is off the policy makes no such decision (`action: not_applied`), and both sides are computed on the rows it would have judged.
- It covers the search policy only. Hosted source matching and query expansion also use `catalogDecision` and are not measured.
- `stop_changes` is null when a skipped row could change the answer.
- The two agree on all 60 contract cases. The contract does not cover product names that themselves contain an option, such as Lipstick #02 Fig.
- On the 10,000-case census, 5,739 cases must not be named. The current decision names none of them. Evidence alone names 1,114, mostly finish, width, format and partial shade words such as Soft Matte against High Shine. The current ranker was tuned on this census, so its zero is not an independent result.
- So the old ranker cannot be removed yet. `tests/catalog_cross_source.node.test.cjs` holds that count as a limit that may only go down.
- Prefer source evidence over new words. A seller's list of option values can identify a finish or width without a vocabulary.
- Before removal, require a reviewed sample of production disagreements by source and market, no unexplained `stop_changes`, and new independently judged examples. This log cannot judge which decision is right.

