# Backend wire: the starter caps' `agent_daily_limit_reached` (429)

Real HTTP answer from pivota-backend's rail-neutral create (and its `ErrorHandlerMiddleware`), written by the
backend's route test, not by hand. `tests/orchestrated_purchase_tool.node.test.cjs` feeds it through the gateway's
real create client and the real `start_purchase` tool, and fails on any file here that it does not read.

| File | Backend route | Written by (pivota-backend) |
|---|---|---|
| `create_429_agent_daily_limit_reached.json` | `POST /agent/v2/commerce/purchases` | `tests/test_agent_commerce_purchase_create.py`, `test_an_agent_approved_only_in_the_purchase_access_table_opens_a2a_and_a_suspension_closes_it` |

To record again, in pivota-backend:

```
AGENT_DAILY_LIMIT_WIRE_OUT=<this folder> python -m pytest tests/test_agent_commerce_purchase_create.py -k purchase_access_table
```
