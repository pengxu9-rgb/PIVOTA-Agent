# Recall measurement

Search a set of products we know we hold, and for each miss name the stage that lost it.

Two scripts, one per service. Neither changes search code.

| Script | Traces |
|---|---|
| `scripts/recall-trace/trace.cjs` (this repo) | The real search doors: what was read, what the backend returned, the policy step, the final page |
| `scripts/ops/search_recall_trace.py` (pivota-backend) | The same request inside the backend, for products missing from its answer |

## Run

```bash
node scripts/recall-trace/trace.cjs --sample 300 --set-out set.jsonl --out rows.jsonl
```

Then in the backend:

```bash
python scripts/ops/search_recall_trace.py --set set.jsonl --rows rows.jsonl
```

- **Settings.** Search flags decide the result, so use the live service's environment. The summary prints the search flags it ran with. A run with other flags says nothing about production. It also prints `gateway_commit`: compare two runs only when you know which version each one measured.
- **Key.** In production, the partner door needs `RECALL_TRACE_AGENT_KEY`. The public door needs none.
- **Doors and page sizes.** The default is `--runs partner:20,partner:5,public:20`. A page of 5 matters because the clarify rule needs 6 rows, so an exploratory query with a small page can come back empty.
- **Pace.** Searches run one at a time, 250 ms apart. `--max-minutes` stops a run and marks its summary `"complete": false`.
- **Output.** `RECALL_SUMMARY` holds counts only. The set and the rows name real products and queries: keep them out of the repo and out of shared logs. With `--out -`, the default, rows go to the job log.

## What a run touches

- **Database:** read-only. Anything that is not a plain read is refused before it is sent, and the session itself refuses writes.
- **Network:** only this process, the backend and the database. Everything else is refused and counted under `refused`. Search paths that call another service therefore run without it.
- **Backend logs:** the deployed backend records every search it answers, one decision and one exposure per product. The tracer sets `request_context.channel` to `recall-trace` on those calls. Leave that channel out of any demand report. The backend script writes nothing.
- **Load:** a miss can cost one extra read of up to 5,000 rows, plus a few repeat searches for a beauty miss.

## The set

A plain random draw of held products, half beauty and half not. If one half is short it stays short. Each product gets up to three queries:

| Kind | Query |
|---|---|
| `title` | The product's title |
| `brand_type` | Brand and kind of product |
| `describe` | The title's words without brand or size |

Read `title` for whether we can find a named product. Many products can fairly answer `brand_type` and `describe`, so a miss there means more when the stage is a recall stage than when it is `below_page`.

The set comes from our own tables, so it can't show products we don't hold. For that, add rows for products chosen elsewhere, with `"held": false` where we lack them.

## Stages

A miss is named by the last place the product appeared.

| Stage | Meaning |
|---|---|
| `not_held`, `not_servable` | We don't hold it, or it isn't cleared to be shown |
| `not_searched` | An empty answer without any read |
| `repeated` | The same words were searched just before, so the page came from cache |
| `timeout` | A source ran out of time or failed |
| `outside_batch` | The recall query matches it, but the read stopped before its position, given in `probe` |
| `no_match` | The recall query doesn't match it. Claimed only when every read was checked again |
| `not_recalled` | Not read, and at least one read could not be checked again |
| `backend` | Missing from the backend's answer. The backend script names the step |
| `relevance` | Read, then judged not relevant |
| `below_page` | Found, but past the last row served |
| `lane_filter` | Read, then dropped before the answer |
| `policy` | Dropped by the policy step |
| `clarify` | Found, then replaced by a question |
| `after_policy`, `door` | Dropped after the policy step, or by the public door |

`reworded` on a row is the query the backend was sent when it differs from the one searched.

## Questions for the first run

These come from reading the code. None has been measured, and none should be fixed until a run shows how much it matters.

- **Title search and "outfit".** The gateway adds "outfit" to clothing and shoe queries. The backend's title search needs every main word in the product title, so it can't match those queries. Title search is off by default (`AGENT_EXTERNAL_SEED_TITLE_PROBE_ENABLED`). Replay the backend misses with it off and on, and compare rows with and without `reworded`.
- **Settings the backend never sees.** The gateway sends `fast_mode` and `allow_stale_cache` only in the URL, but `POST /agent/v2/products/search` reads them from the body, so it uses its own defaults. Replay with `--override '{"fast_mode": true, "allow_stale_cache": false}'` and compare.
- **Small pages.** Compare `partner:5` with `partner:20`. The gap in `clarify` is the cost of the 6-row minimum.

## Limits

- The model rerank is off. It only reorders, so it can move a product between `found` and `below_page` but can't change a recall stage.
- Reads are named by the table they list from. A new search table must be added to `SOURCES` in `observe.cjs`, or its reads go unseen.
- The process is new, so its caches start empty and the first few searches are slower than production's.
