# Promotion-aware Agent checkout

## Agent outputs

The [shared JSON schema](../contracts/agenpaz-promotion-v1.schema.json) describes two different response fields. They are outputs only. The client cannot supply a price override, evidence, coupon, or an approval. Existing buyer identity, per-agent access, seller checks, exact selection, quantity, unit price, currency, hosted terms and idempotency checks still apply.

* [Conditional offers](../contracts/agenpaz-promotion-v1.json) can accompany a successful product read or an exact preparation as a top-level `promotion`. Missing data means unknown. Treat every offer as advertising, even on a verified product. An amount is in the product's currency minor units. A percent is in basis points. The minimum quantity describes the advertised paid count. A threshold can be inclusive, exclusive, or unresolved. Ask before changing a cart, code, service, plan, account, or tender. Do not present an earned gift, future credit or a possible code as money saved.
* Conditional information and the tool guidance belong to the agent. Picker, basket and buyer pages have no promotion prompts, threshold shortfalls or requests to add items. Product pricing and spend limits stay unchanged. Even a valid conditional offer on an older quote is ignored by the buyer routes.
* [Itemized review](../contracts/agenpaz-promotion-checkout-v1.json) is `promotion_breakdown` on the authenticated Shop Pay review only. Gross items minus item savings plus net shipping, fees and tax must exactly match the review total. Shipping savings have already been deducted from net shipping. A missing or malformed component or an unusable `pay_by` invalidates this review. The existing Pay action echoes the total, currency, instrument, terms and fingerprint. Only merchant-confirmed savings appear during this review. No promotion step, button, waiting period or automatic payment retry is added.
* A provider returning only a total or a maximum cannot guarantee a discount. Never promise specific benefits on such a path. A real merchant read is evidence at that instant and does not lock a price across a later submission.

## Store cart check

`promotion` says what a store advertises. An optional top-level `cart_check` on an exact preparation says what the store's own cart charged for that variant and quantity. `checkout_verified` stays `false`: a cart is not a checkout.

* The gateway asks for it with `X-Pivota-Cart-Check: v1`, only on the preparation of one named item. The backend answers only a gateway that asks, and only while its own switch is on. Either side can be released or rolled back alone.
* `status: checked` carries `source`, `variant_id`, `quantity`, `currency`, `items_minor`, `discount_minor`, `subtotal_minor` and `checked_at` ([example](../contracts/agenpaz-cart-check-v1.json)). A `discount_minor` of 0 means the store applied no automatic discount. `status: not_checked` means unknown, never no discount.
* The gateway checks every field against the selection. A check that does not fit becomes `not_checked`; it never fails the preview and never changes the price, the spend limit or a buyer page. The gateway adds one fixed `note` of its own that says how to read the result. No text from the store is passed on.

## Compatibility and rollout

The example payloads and the schema under `contracts` must be identical in the backend and gateway. The gateway accepts legacy responses unchanged, drops malformed optional hints, and rejects inconsistent merchant breakdowns. There are no new purchase tools, checkout inputs or gateway settings. Do not broaden agent or buyer access.

The backend defaults discovery and checkout enforcement off. Tool descriptions change even when these features are off. Recheck signed-in discovery after deployment. Roll out compatible readers before enabling any new response. Keep the private browser extension off until the updated guest browser image is serving. It can extract a limited set of visible US banner patterns during an already approved inspection. The optional read has at most 100 ms and leaves 150 ms for inspection to finish. Late hints are discarded. The checkout opening path does no hint work. It sends no code, merchant prose, cookie, cart key or extra merchant request. An unsupported offer remains unknown.

Claude Controller handles each separately authorized merge and its main-triggered workflow. Review checkout and deployment health before enabling the backend switches. For rollback, disable new signals before removing readers. Existing purchase reconciliation must continue.

## Verification

Run the promotion, purchase-link, signed-in MCP, basket, selection and AgenPas page tests with fixture backends. The private browser tests use local Chromium. After an authorized rollout, compare a real signed-in product read and exact preparation with the backend contract. Do not start a purchase or pay as part of that smoke check.

## Product reads and conditional offers

Both the shared purchase client and MCP suppress the entire optional promotion on a product with `observation_age_seconds`. Its price remains a dated observation. A fresh response must also pass the closed v1 offer validation. Conflicting percent and cash amounts, cash values on free shipping, missing quantity breaks and unsupported noncash or membership claims invalidate the optional block. Missing hints leave eligibility unknown. An agent must never deduct a promotion from an observed price or promise eligibility.

Only an existing isolated, non-partner reader configured with `AGENPAZ_BROWSER_READ_ONLY=1` can wait for missing structured product evidence. The wait is at most 750 ms inside the original inspection deadline. The same page, SKU, price, availability and network checks still apply. A separate private browser deployment would be required for those changes to take effect there. No deployment or activation is implied by the gateway release.

Rendered promotion evidence remains separately gated. A hidden or struck-through message, an incomplete banner, competing shipping minimums and unsupported terms contribute no benefit. When only the equality rule disagrees, the threshold boundary is unknown. No promotional lookup invokes an additional visit, checkout action or buyer step in this browser.
