# SparkFun guest review in the original browser

This pilot covers one USD item on the SparkFun Magento checkout with Braintree hosted fields. It has no network route and is not registered with the purchase worker. It does not enable a merchant or any production payment setting.

## Recheck the open checkout

Run from the repository root with Playwright CLI installed. Use the same named Playwright session that reached the review screen. Replace SESSION with its name.

```sh
node integrations/magento-sandbox/sparkfun-review.cjs > /tmp/sparkfun-review.cjs
playwright-cli -s=SESSION run-code --filename=/tmp/sparkfun-review.cjs
```

This read-only example checks the original $9.87 quote. It cannot rebuild a cart. A new price requires a new buyer review. Never send the generic checkout URL as evidence of a transferable cart.

## Payment integration boundary

The trusted checkout runner retains a dedicated browser context and the page used for the cart. Pass that page to `pinSparkFunReview(page, expected, { provider })`. The caller must establish product identity from selection through checkout, supply independently verified terms in integer US cents, and keep the returned session private to one buyer. The visible summary identifies an item by label and quantity, not SKU. The guard cannot authenticate a merchant, buyer or payment provider. It compares the displayed shipping and billing sections with their initial state inside the browser. It does not establish an address or a signed quote independently.

- `check()` rechecks the same document, terms, displayed address sections, and empty hosted fields. The default and maximum lifetime is five minutes. Call `close()` if the attempt is abandoned.
- `handoff()` is single-use for this review. It requires a provider already attached to the original page. The local provider interface is a proposed integration contract. There is no live Agenzo adapter here.
- A trusted adapter must verify authorization itself, enforce the correct buyer, merchant, cart, amount, currency, expiration and durable single-use redemption, and keep credential handling entirely within its own authorized boundary. It must own the browser from the start or supply an approved in-session mechanism. No browser handle, private cart state, cookie, or payment credential is serialized to a remote provider by this module.
- `provider.authorize(quote)` represents the provider's own approval UI. An approval retains the original page and frozen quote references, an expiry in Unix milliseconds and a provider-owned `prepareFields()` function. These local identity checks are not cryptographic proof. The provider must recheck the destination and terms at entry time. Its interface must never return credentials. A new attempt after an unknown outcome requires reconciliation.
- `prepared_not_submitted` only means the provider reported field preparation. There is no order submission path here. Never enable a live route based on a mock result.

## Reproduce the browser test

```sh
MAGENTO_SESSION_TEST=1 node --test tests/magento_session_review.node.test.cjs
```

Set `MAGENTO_TEST_BROWSER=chrome` to use installed Chrome. The test starts a new offline context, intercepts all requests, and serves local HTML for both origins. It uses nonpayment markers, with no merchant or provider traffic, buyer data, or real authorizations. The live browser check and the offline exercise are independent.
