# Magento Open Source guest checkout sandbox

This Compose project runs Magento Open Source 2.4.8-p5, MariaDB and OpenSearch. Only the API development server exposes a port, on 127.0.0.1. The app installs official Luma sample products through the public Magento Open Source package mirror and adds a synthetic 10% guest coupon. The lifecycle test creates an actual local order using Magento's offline check/money-order method. Magento stores the order and closes the quote. No payment partner participates.

With Docker, Compose, Node 20+, internet access to image/package registries and about 8 GB of container memory, run from this directory:

```sh
docker compose up -d
docker compose logs -f app
# After the PHP development server starts
node lifecycle.cjs
docker compose stop
```

For standalone Compose, use `docker-compose` and run the harness with `MAGENTO_SANDBOX_COMPOSE_BIN=docker-compose node lifecycle.cjs`. The first installation downloads and indexes the Magento sample catalog. Subsequent runs retain the app and orders in project volumes. Use `docker compose down --volumes` only to discard these local fixtures and start a fresh install.

The check buys the medium orange Radiant Tee and a Joust Duffle Bag using the same service as the gateway. It requires an exact child SKU, an offered flat-rate method, a negative coupon discount, a positive Michigan sample tax and a final quote in USD. It re-reads the final cart's exact SKU, quantities, currency and grand total before returning. It submits checkmo only to the fixed loopback address and reads the merchant's stored order by ID. The order number, status, chosen SKUs, coupon, amount, currency, payment method and inactive quote are checked. It then cancels this synthetic offline order through Magento's order service, reads back its canceled status, and exercises a mismatched parent/child selection. Missing payment capability or an inconsistent response fails the check.

## Gateway contract

`POST /internal/magento/cart/prepare` uses `X-Internal-Key`. It requires `MAGENTO_NATIVE_CART_ENABLED=true`, a configured `MAGENTO_CART_INTERNAL_KEY`, and one matching record in `MAGENTO_CART_STORE_BINDINGS` (JSON array). Enroll only after authorization and acceptance for the store view, country and currency. Binding fields are `store_id`, `store_url`, `store_view`, `country`, `currency` and boolean `acceptance_approved`. Use the connected store's verified HTTPS base URL, including any installation path. Keep these settings unset in production pending acceptance.

The input supplies the same store ID, named country and currency, a list of exact SKUs and quantities (plus `parent_sku` for configurable items), a Magento-format shipping address, and optionally a billing address, coupon and shipping method. The address must be in the bound country. No other field is required by Pivota: the store decides, and a 4xx from Magento on an address step returns `address_rejected_by_store` with Magento's own message as `merchant_message`. Field values must be plain text. Use the call in `lifecycle.cjs` as an example. This version prepares physical simple and configurable items in one store view and supports same-country billing.

Without a chosen method the service returns current shipping choices. Resubmit the complete selection with the buyer's carrier and method codes to create a fresh quote at current prices. A successful preparation returns the masked guest cart ID, items, method choices, payment method codes and merchant totals. Treat the ID as a private guest-session capability. Keep it out of logs. Failed preparations can leave an unused Magento quote, subject to the store's quote expiry. Mutations have no automatic retries.

A masked cart ID does not provide a browser handoff URL or prove agentic payment eligibility. The product path exposes no order placement, payment credential input or merchant admin token. Offline submission is confined to the local test harness.

## API references

- [Magento configurable cart items](https://developer.adobe.com/commerce/webapi/graphql/schema/cart/mutations/add-products/)
- [Guest shipping and merchant totals](https://developer.adobe.com/commerce/webapi/rest/tutorials/orders/order-prepare-checkout/)
- [Checkout with an offline method](https://developer.adobe.com/commerce/webapi/rest/tutorials/orders/order-create-order/)
- [Magento Open Source mirror](https://mage-os.org/updates/2022-08-29-nightly-repository-now-available-mirror-improvements-and-more/)

## Backend catalog acceptance

The sibling backend includes `tests/test_magento_open_source_sandbox.py`. Run it with `MAGENTO_OSS_SANDBOX=1` to read the actual Luma configurable variant via GraphQL. For authenticated REST, also set `MAGENTO_FIXTURE_COMPOSE_DIR` to the absolute path of this directory. Set `MAGENTO_OSS_FULL_SCAN=1` to traverse every full and incremental page. Use the same Docker context and Compose executable as for the cart test.

The REST test uses a temporary Magento integration restricted to the catalog products resource, which Magento shares between several product operations. The test sends only GETs. It briefly enables standalone Integration bearer authentication inside the disposable fixture and restores its setting in teardown. Run one authenticated catalog test at a time. Following an interrupted run, the fixture command `docker compose exec -T app php /sandbox/catalog-token.php revoke` removes its local integration. Restore the prior value of `oauth/consumer/enable_integration_as_bearer` and clean the config cache before another run. The same test reads salable stock through storefront GraphQL and briefly marks `WS12-M-Orange` out of stock with `stock-status.php` (piped to `php -- WS12-M-Orange 0` in the app container), restoring it with `1` in teardown. After an interrupted run: `docker compose exec -T app php -- WS12-M-Orange 1 < stock-status.php`.

## Guest shopping from a product URL

Use the internal shopper routes for a merchant without a Pivota store record. Both start disabled. No catalog integration token, merchant grant, per-store binding, or catalog sync is used. The existing connected-store endpoint is independent.

The first version supports an HTTPS storefront with Magento GraphQL at the root, the default view and display currency, and an exact, non-redirecting product path. It handles physical simple products and configurable products. A headless site on a different API host, a subdirectory installation, a custom checkout or a different schema can be unavailable. Treat a failed read as unverified. Do not infer that the seller has no stock.

### Product lookup

Set MAGENTO_SHOPPER_ENABLED=true and configure MAGENTO_SHOPPER_READ_KEY in the gateway. A trusted service sends that key in X-Internal-Key to POST /internal/magento/shopper/resolve with a JSON body such as

    {"product_url":"https://shop.example/radiant-tee.html"}

The response contains the normalized product URL, origin, store_view, currency, name, parent_sku and variants. Each variant includes an exact sku, amount in display currency, availability and option labels. Query strings and fragments are discarded. Have the buyer select the exact variant. A simple product uses its own SKU for both fields. The lookup uses Magento's route query so a Search-only product can be read even when a SKU filter omits it.

### Quote

Set MAGENTO_SHOPPER_QUOTE_ENABLED=true and configure a separate MAGENTO_SHOPPER_QUOTE_KEY for a trusted checkout service. The key authorizes a service to release addresses. Never give it to a model or browser. Before sending the quote request, that service must check buyer intent, seller eligibility and permission to share the address with the exact origin. Derive approved_origin and buyer_requested_quote from that decision. Never proxy an untrusted body as an approved request. No buyer-facing caller is enabled by this change.

Send the quote key in X-Internal-Key to POST /internal/magento/shopper/quote. A sample request is

    {
      "approved_origin":"https://shop.example",
      "buyer_requested_quote":true,
      "country":"US",
      "currency":"USD",
      "store_view":"default",
      "items":[{"product_url":"https://shop.example/radiant-tee.html",
                "parent_sku":"WS12","sku":"WS12-M-Orange","amount":22,"quantity":1}],
      "shipping_address":{"country_id":"US","postcode":"48201","city":"Detroit"}
    }

Use one origin and at most 20 unique SKUs. Each URL is re-read before any cart mutation. A changed selection, price or currency requires a fresh lookup. Store address requirements vary. A successful estimate returns shipping_selection_required and shipping_methods. After the buyer chooses, submit a fresh request including shipping_method with carrier_code and method_code. Optional fields include billing_address and coupon. Every request creates a fresh guest cart and may leave an unused quote. Do not retry ambiguous writes.

A prepared quote reports the merchant's current totals. Display those terms to the buyer. The internal response withholds the guest mask and provides order_available=false. There is no payment, order, or browser continuation route. Any future execution must preserve buyer approval, seller policy, payment eligibility and reconciliation through the purchase router. Keep keys, addresses, and guest identifiers out of logs.

### Local acceptance

With the disposable Compose store above running, use node lifecycle.cjs --from-url. This option reads two sample URLs, rejects an unrelated child, prepares a quote, then uses only the existing loopback offline fixture to place, verify and cancel the order. No checkout credential or external merchant is used. From the repository root run node --test tests/magento_guest_cart.node.test.cjs tests/magento_shopper.node.test.cjs tests/door_relay_wiring.node.test.cjs for deterministic checks.
