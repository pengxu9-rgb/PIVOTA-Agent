# Backend wire: `market_not_supported` and the A2A door's country refusal

Real HTTP answers from pivota-backend's own routes (and its `ErrorHandlerMiddleware`), written by the backend's
route tests, not by hand. The gateway's contract tests feed each file through the gateway's real create client and
the real tool. `tests/market_not_supported.node.test.cjs` fails on any file here that no test reads.

| File | Backend route | Written by (pivota-backend) | Read by |
|---|---|---|---|
| `prepare_400_market_not_supported.json` | `POST /agent/v2/commerce/purchases/prepare` | `tests/reap_merchant_item_ref_cases.py`, `test_link_prepare_names_a_market_the_rail_does_not_serve[GB-GB]` | `market_not_supported.node.test.cjs` |
| `create_400_market_not_supported.json` | `POST /agent/v2/commerce/purchases` (product link, with an address) | same file, `test_link_create_names_a_shipping_country_the_rail_does_not_serve` | `market_not_supported.node.test.cjs` |
| `create_400_market_not_supported_currency.json` | same, no address: `expected_currency`, with `supported_currencies` | same file, `test_link_create_names_a_currency_whose_market_is_not_served` | `market_not_supported.node.test.cjs` |
| `selection_400_market_not_supported.json` | `POST /agent/v2/commerce/product-selections` | `tests/test_agent_product_selections_routes.py`, `test_the_refusal_lists_the_markets_on_and_reaches_the_wire_in_the_apps_envelope` | `market_not_supported.node.test.cjs` |
| `create_400_shipping_country_unsupported.json` | `POST /agent/v2/commerce/purchases` (catalog ID, the A2A door) | `tests/test_agenpas_shipping_address.py`, `test_the_country_refusal_names_the_markets_that_are_on[CA,US,AU-markets0]` | `orchestrated_purchase_tool.node.test.cjs` |

- Backend: branch `feat/market-not-supported`, all five re-recorded at `9e8dd2c59` (first written at `f5c239fb0`,
  `86686454c`, `88a6b145d`; one recorder: backend `tests/market_not_supported_wire.py`). A market refusal's `detail`
  is exactly `error`, `field`, `value`, `supported_markets` (the backend's `served_markets()`), and
  `supported_currencies` for the currency field only (those markets' currencies). The gateway reads exactly those
  keys (src/services/marketNotSupported.js `readBackendMarketRefusal`); any other set falls back.
- The country refusal's producer (the A2A door's own market check) sits behind the rail router, which normally refuses a
  market that is not on first; that backend test lets the router through to reach it, as it always has.

Each file is `{"status": <http status>, "body": <response JSON>}`. Request ids and timestamps vary per capture.

To re-record after a backend contract change, from a pivota-backend checkout with its test environment:

```bash
export MARKET_NOT_SUPPORTED_WIRE_OUT=<gateway>/tests/fixtures/market-not-supported-backend-wire
python -m pytest -p no:cacheprovider -q tests/test_reap_merchant_item_ref.py -k "market or link_create"
python -m pytest -p no:cacheprovider -q tests/test_agenpas_shipping_address.py -k country_refusal_names
python -m pytest -p no:cacheprovider -q tests/test_agent_product_selections_routes.py -k envelope
```

Then update the commits above.
