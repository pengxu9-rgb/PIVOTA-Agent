# MerchPaz airport transfer quotes

The native MCP tool `recommend_services` compares development fares from **T&L supplier E**. It covers one direction from JFK Terminal 4 to Grand Central Terminal. A traveler can compare prices and capacity. No vehicle is held. AgenPaz owns any future buyer confirmation and checkout. There is no booking, payment, order, cancellation, purchase token or cart path in this pilot.

## Agent behavior

- Use the returned `source` label `T&L supplier E` for travel and leisure quotes only. The gateway verifies the private backend source before displaying the label. Never use this label to identify a payment provider or authorize a request.
- Keep service requests separate from retail searches. Do not send trip details to merchandise providers. In a mixed request such as a suitcase plus airport pickup, ask for the transfer details separately.
- Determine the route, pickup time, number of travelers and number of bags in the user's language. Ask when a detail is missing or ambiguous. A missing luggage count is unknown. A zero means the traveler confirmed no bags.
- Respect the one supported route and direction. Do not infer an airport, substitute a nearby destination or promise a special requirement such as a child seat or wheelchair access. Never send names, flight numbers, contact details or payment data.
- Use New York local time with an explicit offset. The tool checks the UTC offset, local calendar and the next 365 days. Confirm which instant the traveler means during the repeated autumn hour.
- Report the group fare in USD, the class, capacity and expiration in the traveler's language. Clearly call these development quotes. Fees are unverified. The tool provides no price guarantee. Ask for a fresh quote after expiry. Do not imply that a quote is a reservation or offer a purchase link.

For a group of two with two bags, the following fixed example uses a New York summer offset.

```json
{
  "service_type": "airport_transfer",
  "pickup": "JFK_T4",
  "dropoff": "GRAND_CENTRAL_TERMINAL",
  "pickup_time": "2027-05-12T15:00:00-04:00",
  "passenger_count": 2,
  "luggage_count": 2
}
```

The gateway converts the time to Unix seconds and sends just the two route codes, pickup time and counts to the [private backend reader](https://github.com/pengxu9-rgb/pivota-backend/pull/3351). Quotes carry integer USD cents and timestamps in Unix seconds. `test_quotes` contains up to five matching options in ascending fare order. `no_matching_quotes` means no option passed the reader's checks. A transport or validation error leaves availability unknown. Expiry is the earliest applicable supplier deadline, pickup time or local five-minute limit. Never reuse a quote across travelers.

## Access and tests

This pilot is off by default. Both services require the enable flag `MERCHPAZ_RIDE_QUOTES_ENABLED` set to `1` and an explicit external partner list in `MERCHPAZ_RIDE_QUOTE_AGENT_IDS`. Explicit development, test and staging environments are recognized. On managed hosts only the staging project is eligible. Production, partner sandbox and stored-catalog rehearsal are excluded.

Only the authenticated native `/mcp` door may list the tool. A call requires one `X-Agent-API-Key` and one `X-Agent-User-JWT` with verified issuer binding to that same partner. The backend requires an active canonical API key and permits only the configured merchant scope, including on cached authentication. It accounts for service usage. Supplier credentials stay in the backend. This tool is separate from shopper OAuth, public reads, UCP, shared retail caches, and the hosted search trial. The backend must be the approved HTTPS origin. No configuration change is part of this draft.

Run `node --test tests/recommend_services*.node.test.cjs` under the repository network guard. The tests use synthetic travelers, mocked supplier replies and a loopback HTTP server. They do not establish live supply, actual agent routing in any language or production entitlement.
