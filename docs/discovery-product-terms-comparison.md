# Offline product term comparison

The remote catalog reader accepts `requireAllProductTerms: true` only in its second argument. This option is for controlled tests on a dedicated index. The gateway request schema, agent routing and default ranking are unchanged. No request, server flag or account enrollment selects this experiment. Use a fresh cursor when changing the comparison mode, query, sort, market or index.

## What to compare

Run the same query against the same isolated data, once with the normal dependencies and once with the comparison enabled.

```js
const params = { query_text: 'Nimbrelle Mitt please', market: 'US', limit: 5 };
const baseline = await searchCatalogServingIndex(params, { env, httpClient });
const candidate = await searchCatalogServingIndex(params, {
  env, httpClient, requireAllProductTerms: true,
});
```

Keep both the title and facet tokens mapped as text with a shared analyzer and positions enabled on the title. The brand is included in facet tokens by the publisher. An exact brand filter still uses the keyword field. Use the [isolated publication setup](discovery-index-integrity.md) and limit both calls to a synthetic, trusted index.

- The comparison requires all analyzed words across the title and facets. Text in product summaries and subtitles cannot supply missing words.
- Only a short English request frame at the beginning and an optional terminal “please” can be omitted from a multiword query. An unfamiliar qualifier remains required. Short or ambiguous names keep their original words. Language coverage and ambiguous product names need separate evaluation.
- Explicit numbered codes such as “#01 Fig” and scales such as “1/32” must also match a phrase in the title. A query with “or” requires the full literal title phrase. The text analyzer may normalize punctuation, and a title can describe multiple variants. Check the actual listing identity and variant separately.
- Unsupported negatives and comparison operators, marker-only requests, more than four numeric anchors or over 512 UTF-16 code units produce no matches. A blank string keeps the existing browse behavior. A zero-hit comparison makes no retry on the broader policy.
- Report misses and wrong variants separately. Include cases where a correct code appears only in tags or structured fields, and record the expected loss of recall for those cases. Always retain seller eligibility, source authorization and live price checks downstream.

Run `node node_modules/.bin/jest --watchman=false --runInBand --runTestsByPath tests/services/catalogServingIndex.comparison.test.js` to verify query construction and pagination. The unit tests use a stubbed transport. Measure relevance and latency against a real isolated index before interpreting results.
