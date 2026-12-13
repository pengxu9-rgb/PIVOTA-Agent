# SparkFun guest review in the original browser

This pilot covers one USD item on the SparkFun Magento checkout with Braintree hosted fields. It has no network route and is not registered with the purchase worker. It does not enable a merchant or any production payment setting.

## Recheck the open checkout

Run from the repository root with Playwright CLI installed. Use the same named Playwright session that reached the review screen. Replace SESSION with its name.

```sh
review=$(mktemp)
node integrations/magento-sandbox/sparkfun-review.cjs > "$review"
playwright-cli -s=SESSION run-code --filename="$review"
```

This read-only example checks the original $9.87 quote. It cannot rebuild a cart. A new price requires a new buyer review. Never send the generic checkout URL as evidence of a transferable cart.

## Payment integration boundary

The trusted checkout runner retains a dedicated browser context and the page used for the cart. Pass that page to `pinSparkFunReview(page, expected, { provider })`. The caller must establish product identity from selection through checkout, supply independently verified terms in integer US cents, and keep the returned session private to one buyer. The visible summary identifies an item by label and quantity, not SKU. The guard cannot authenticate a merchant, buyer or payment provider. It compares the displayed shipping and billing sections with their initial state inside the browser. It does not establish an address or a signed quote independently.

- `check()` rechecks the same document, terms, displayed address sections, and empty hosted fields. The default and maximum lifetime is five minutes. Call `close()` if the attempt is abandoned.

## Route selection

Pass `{ provider, route }` from the trusted browser runner. The choice belongs to the purchase, never to the merchant DOM. The provider here is the local authorization adapter, not a remote browser. The adapter owns the current tab and must authenticate the buyer and independently verify the authorization.

| Route | Behavior after approval |
| --- | --- |
| `local_first` (default) | Check all three hosted fields before preparation. If the local adapter is unavailable, explicitly unsupported, or a target is not editable, require verified cart recovery for the Agenzo route. |
| `local_only` | Prepare locally or stop. No partner setup. |
| `agenzo_only` | Go straight to verified cart recovery. No local credential entry. |

The browser module receives capabilities instead of credentials. It does not send a page handle, cookies, card data or address to a remote browser. The existing Python backend's approved-token relay remains the only implemented partner transport. No live adapter is registered with this pilot.

1. `provider.authorize(quote)` returns an approved capability for that frozen quote and page with an expiry in Unix milliseconds. Object identity checks are local consistency checks. The trusted adapter must validate the actual buyer, item identifier, cart, destination, currency and authorized amount.
2. Optional `approval.checkLocal()` is a read-only eligibility check. It can report `ready` or `unsupported`. Other results stop the attempt. The isolated filler receives the three pinned input handles via `approval.prepareFields(targets)`. No credential may be released during eligibility checks. Once field preparation starts, even the first exception or timeout stops route switching. Reconcile an unknown outcome before any further attempt.
3. `approval.agenzo.verifyCart()` must independently recover the merchant cart without sending payment data. It returns a short-lived proof bound to this approval, matching buyer and destination and the complete terms. A URL, a matching price alone, or the original page's contents cannot establish that the remote cart exists. The SparkFun checkout URL opened an empty cart in a second browser. Without recovery the handoff stops.
4. Only the chosen route may redeem the approval. `approval.agenzo.setup(proof)` represents one backend relay into `checkout.setup` using the purchase's idempotency key. It must independently recheck the proof at redemption. `agenzo_confirmation_required` is not an order. This module never issues a confirmation or clicks Place Order.
5. `handoff()` consumes one in-memory review. A live adapter must enforce durable atomic redemption per purchase across workers, restarts and simultaneous reviews, keep the credential within an approved execution boundary, and never log or return credentials. A decline, uncertain outcome, changed terms, or partial fill is not permission for another attempt.

## Offline checks

```sh
MAGENTO_SESSION_TEST=1 node --test tests/magento_session_review.node.test.cjs
```

Set `MAGENTO_TEST_BROWSER=chrome` for installed Chrome. The fixture starts an offline context, fulfills every request locally, and writes only nonpayment markers. To include the backend transport check, also set `MAGENTO_TEST_BACKEND` to a trusted local checkout of pivota-backend and `MAGENTO_TEST_PYTHON` to its test environment's Python executable. The bridge uses the backend's mock transport and synthetic token fixture, exercises the real relay and stops at a simulated confirmation prompt. This does not demonstrate live gateway acceptance.
