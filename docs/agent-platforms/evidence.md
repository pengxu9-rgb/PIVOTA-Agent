# Private URL pilot evidence

Use this offline check after an approved signed-in host test. Run it once per dedicated registration. Never use a direct MCP probe, a sandbox run or the discovery receipt to establish host readiness. This command reads one redacted JSON object from private stdin. It does no network I/O and has no purchase, registration or deployment operation.

```sh
node scripts/url_pilot_evidence.cjs "$HOST" "$SINCE_UTC" "$BACKEND_SHA" "$GATEWAY_SHA" < "$PRIVATE_CAPTURE"
```

Choose the exact host identifier from [the host list](README.md). Set the UTC lower bound from the reviewed release in millisecond ISO form such as `2026-12-26T05:00:00.000Z`. Independently identify both serving commits and use full 40-character lowercase Git SHAs in backend then gateway order. The checker rejects events before that bound or in the future.

Keep the input and source material outside the repository. Serialize the projection as UTF-8 with `JSON.stringify` using at most 64 KiB. Indentation is allowed. Duplicate keys, unexpected fields and lossy JSON representations fail. Exclude credentials, personal details, headers, raw IDs for users and clients, descriptions, raw responses and free text. Never strip a negative signal to obtain passing evidence. Stop if the original response contains an error, stale or cached data, more than one possible choice, sandbox metadata, contradictory item fields, consent acceptance, a payment action or an order.

## Capture contract

Use exactly these top-level fields.

| Field | Value |
| --- | --- |
| `host`, `source`, `endpoint` | Exact host identifier, `signed_in_host`, `https://commerce.mcp.pivota.cc/mcp` |
| `auth` | `pivota.checkout` for a dedicated OAuth registration in `url_pilot`. A direct `url_partner` uses `verified_partner_jwt` and must be `chance` or `custom`. Chance requires the direct route. |
| `mcp_early_access_confirmed` | Include only for `muse` and require true |
| `events` | Five matched host and gateway records, in the sequence below |
| `tools` | The actual signed-in inventory projected with `tools.map(contract)` from [the verifier](../../scripts/url_purchase_pilot.cjs). Retain names, four annotation hints and the full input schemas without descriptions. Never generate this field from the reference definitions. |
| `item` | `product_url`, `variant_id` of a known single-variant public product. Use a canonical HTTPS URL without query or fragment. No reserved sample domains. |
| `read_args` | Actual submitted `product_url` and `market_country` set to US. The read must resolve the variant independently. |
| `prepare_args` | Actual submitted `product_url`, `merchant_domain`, `variant_id` from the read, `quantity` set to 1 and `market_country` set to US |
| `read` | `readable`, `can_start_purchase`, `checkout_readiness`, `payment_readiness`, `product` |
| `prepared` | `consent_required`, `consent_mode`, `consent_version`, `selection` |

Keep exactly `product_url`, `merchant_domain`, `variant_id`, `market`, `currency`, `available`, `observed_price_minor` and `source` in `read.product`. Keep exactly `merchant_domain`, `variant_id`, `market`, `currency`, `quantity` and `unit_price_minor` in `prepared.selection`. Require the same available item at a matching positive USD price and a hosted consent offer. Stop after prepare.

Each event has exactly the three fields below plus `at`, `platform`, `mode`, `decision`, `completed`, `private_no_store`, `protocol_version`, `run_ref`, `registration_ref`, `backend_sha` and `gateway_sha`.

| method | tool | status |
| --- | --- | --- |
| initialize | null | 200 |
| notifications/initialized | null | 202 |
| tools/list | null | 200 |
| tools/call | read_storefront_product | 200 |
| tools/call | prepare_purchase | 200 |

Use UTC timestamps in the same format as the lower bound, in nondecreasing order. Confirm the exact platform, authorized mode, both serving SHAs and negotiated MCP version on every record. Use distinct opaque 32-character lowercase hexadecimal references for the run and registration. Keep each reference constant across all five records. Map references to original events privately. `decision` must be `allow`. Mark `completed` true only after checking success on both the host and gateway, including an empty 202 notification response. Set `private_no_store` true only after checking the corresponding response uses private, no-store caching.

## Interpreting a result

A successful receipt reports `content_validated` and `independent_correlation_pending`. The supplied fields are attestations. A reviewer must still match the host, actual registration, buyer grant, lifecycle, request arguments and successful responses against private records and serving revisions. Keep that sign-off separate. A passing receipt alone cannot establish host access, successful payment, distribution approval or release authority.
