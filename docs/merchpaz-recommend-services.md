# MerchPaz mock airport transfer quotes

**T&L supplier E provides mock data only. The disabled development pilot is not production ready.** The native MCP tool `recommend_services` simulates a one-way ride from JFK Terminal 4 to Grand Central Terminal. Nothing here establishes real fares, available vehicles or fulfillment. AgenPaz owns any future buyer confirmation and checkout. There is no booking, payment, order, cancellation, purchase token or cart path in this pilot.

## Agent behavior

- Use the returned `source` label `T&L supplier E` for travel and leisure quotes only. The gateway verifies the private backend source before displaying the label. Never use this label to identify a payment provider or authorize a request.
- Keep service requests separate from retail searches. Do not send trip details to merchandise providers. In a mixed request such as a suitcase plus airport pickup, ask for the transfer details separately.
- Determine the route, pickup time, number of travelers and number of bags in the user's language. Ask when a detail is missing or ambiguous. A missing luggage count is unknown. A zero means the traveler confirmed no bags.
- Respect the one supported route and direction. Do not infer an airport, substitute a nearby destination or promise a special requirement such as a child seat or wheelchair access. Never send names, flight numbers, contact details or payment data.
- Use `pickup_local_datetime` in America/New_York with an explicit offset. The legacy `pickup_time` alias is accepted alone. The tool checks the UTC offset, local calendar and the next 365 days. Confirm which instant the traveler means during the repeated autumn hour.
- Missing or unsupported slots return `CLARIFY_REQUIRED` with `required_fields` and unknown availability. Ask for those fields without guessing. No quote request is sent. Reject retail inputs and personal details entirely.
- Always identify the group base fare in USD, class, capacity and expiration as simulated in the traveler's language. Tolls, airport and congestion surcharges, taxes and gratuity are unverified. Every simulated fare carries `price_completeness: "BASE_FARE_FEES_UNVERIFIED"` and `total_verified_amount: null`. Never present an all-in total or offer a purchase link.

For a group of two with two bags, the following fixed example uses a New York summer offset.

```json
{
  "service_type": "airport_transfer",
  "pickup": "JFK_T4",
  "dropoff": "GRAND_CENTRAL_TERMINAL",
  "pickup_local_datetime": "2027-05-12T15:00:00-04:00",
  "passenger_count": 2,
  "luggage_count": 2
}
```

The gateway converts the time to Unix seconds and sends just the two route codes, pickup time and counts to the [private backend reader](https://github.com/pengxu9-rgb/pivota-backend/pull/3351). Each vehicle must have enough seats and luggage space before price ordering. Both services require the explicit mock contract. Every response and clarification carries `data_mode: "MOCK"`, `production_ready: false`, `transactability_mode: "QUOTE_ONLY"`, `checkout_enabled: false` and `selection_ref: null`.

The independent `availability_status` field is `MOCK_QUOTES_AVAILABLE` for up to five simulated base fares, `NO_MATCHING_MOCK_QUOTES` for an empty list or `UNKNOWN` during clarification. A timeout, authentication failure or malformed response withholds all results without fallback or reuse. Expiry is the earliest applicable supplier deadline, pickup time or local five-minute limit. Never reuse a quote across travelers.

## Access and tests

This pilot is off by default. Both services require the enable flag `MERCHPAZ_RIDE_QUOTES_ENABLED` set to `1` and an explicit external partner list in `MERCHPAZ_RIDE_QUOTE_AGENT_IDS`. Explicit development, test and staging environments are recognized. On managed hosts only the staging project is eligible. Production, partner sandbox and stored-catalog rehearsal are excluded.

Only the authenticated native `/mcp` door may list the tool. A call requires one `X-Agent-API-Key` and one `X-Agent-User-JWT` with verified issuer binding to that same partner. The backend requires an active canonical API key and permits only the configured merchant scope, including on cached authentication. It accounts for service usage. Supplier credentials stay in the backend. This tool is separate from shopper OAuth, public reads, UCP, shared retail caches, and the hosted search trial. The backend must be the approved HTTPS origin. No configuration change is part of this draft.

Run `node --test tests/recommend_services*.node.test.cjs` under the repository network guard. The tests use synthetic travelers, mocked supplier replies and a loopback HTTP server. They do not establish live supply, actual agent routing in any language or production entitlement.
