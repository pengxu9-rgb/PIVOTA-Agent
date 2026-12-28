# Singapore Malay wording for hosted Shopify search

This trial is **off by default**. When a Malay description can be interpreted completely, Shopify receives a short English rendering in the ordinary catalog request. The gateway keeps the original query for the primary search, deduplication, relevance diagnostics and exact option selection. The translation alone cannot establish what variant the buyer requested.

## Eligibility and rollback

The private server setting `SHOPIFY_GLOBAL_CATALOG_HOSTED_SG_MALAY_AGENT_ID` must exactly match one existing hosted agent. It grants no access. Every search requires the existing native MCP OAuth tester enrollment, account grant and listed Shopify source. Enabling this setting would affect **all eligible testers of that hosted agent**. Verify the approved population before any trial. The sandbox refuses the setting.

Keep it unset during review. Removing it stops new translations and withholds translated results that are still in flight. A request already sent to Shopify cannot be recalled. The ordinary Shopify kill switch still applies. No credentials, client inputs or deployment configuration are added by the patch.

Only an explicit Singapore first page with SGD and no restrictions qualifies. A request with a seller, price, stock, category, other filter or deferred deduplication retains the existing path. So do direct partners, UCP, other markets and accounts outside the trial. A provider shadow or overlapping direct, ranked, replacement or federated route for the agent disables translation. An optional Singapore merchant-origin search must keep the original words.

## What the renderer accepts

The local grammar consumes a product noun, compatible attributes and at most one trailing positive whole metric measurement. It accounts for every word, keeps unit case and digits, and does no conversion. Material, size and feature terms depend on the product family. There is no generative service, fallback dictionary for individual unknown words, second Shopify request or rank adjustment.

| Example | Shopify wording when eligible |
| --- | --- |
| berus gigi buluh | bamboo toothbrush |
| beg galas kalis air 25 L | 25 L waterproof backpack |
| acuan kek bulat 24 cm | 24 cm round cake pan |
| beg galas tanpa zip | Original wording, unsupported exclusion |
| beg galas X20 | Original wording, unknown model |
| beg galas 20 L 30 L | Existing budget and query policies, no translation |

Unknown words, unsupported capitalization, mixed-language terms outside the vocabulary, ranges, fractions, ambiguous units, and incompatible or repeated attributes cause abstention. A brand that is also a common Malay noun can still be ambiguous. Existing privacy and budget checks apply before rendering and again on the English query. A normalized, redacted or truncated original cannot qualify. An overlength original is withheld from the trial before the primary validation runs. An overlength English rendering leaves a valid original unchanged.

## Verification

- Run `node --test tests/sg_malay_query.node.test.cjs tests/hosted_catalog_sg_malay.node.test.cjs tests/hosted_catalog_sg_malay_oauth.node.test.cjs` with local loopback available. The signed fixture mocks the issuer, primary and catalog. It makes no external request.
- Check that one eligible description and one supported measurement use the same shipping market, currency, limit, deadline, breaker and provider filters. Check a non-tester, direct partner, expiry, access denial, disabled setting and timeout fallback.
- The existing serve event can add only `sg_malay_rendered: true` for a plan with translated wording. It records a rendering decision, including a plan blocked by a breaker. It does not prove a provider call or delivery. Do not record either query, product text or buyer identifiers. Returned Shopify suggestions include a translation disclosure and the existing option guidance.
- After a separately authorized release and activation, compare against the original wording on new synthetic tasks. Measure confirmed top-three matches and listings with a visible positive SGD option on those matches. Report abstentions, losses, non-matching exact models, incomplete responses and timeouts separately. A title and option price do not establish stock or checkout readiness.
