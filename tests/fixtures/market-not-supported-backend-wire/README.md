# Backend wire: `market_not_supported`

Real HTTP answers from pivota-backend's `/agent/v2/commerce/purchases` door (its routes, its
`ErrorHandlerMiddleware`), written by the backend's own route tests, not by hand.
`tests/market_not_supported.node.test.cjs` feeds each file through the gateway's real create client and the
real tool, and fails on any file here it does not read.

- Backend: branch `feat/market-not-supported`, commit `f5c239fb0`.
- Written by `tests/reap_merchant_item_ref_cases.py` (`_record_wire`), run through `tests/test_reap_merchant_item_ref.py`:
  - `prepare_400_market_not_supported.json`: `test_link_prepare_names_a_market_the_rail_does_not_serve[GB-GB]`;
  - `create_400_market_not_supported.json`: `test_link_create_names_a_shipping_country_the_rail_does_not_serve`.

Each file is `{"status": <http status>, "body": <response JSON>}`. Request ids and timestamps vary per capture.

To re-record after a backend contract change, from a pivota-backend checkout with its test environment:

```bash
MARKET_NOT_SUPPORTED_WIRE_OUT=<gateway>/tests/fixtures/market-not-supported-backend-wire \
  PYTHONDONTWRITEBYTECODE=1 python -m pytest -p no:cacheprovider -q tests/test_reap_merchant_item_ref.py -k "market or link_create"
```

Then update the commit above.
