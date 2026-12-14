# Checkout measure job: boundary

`checkout-measure` is a one-off Cloud Run job for the live total check's P0 measurement (probe P). It
opens a store's checkout link in a headless browser, enters a test shipping location, picks the cheapest
rate, and reads the order summary: shipping, tax, fees, discount and total. It shows whether a store's
checkout page states a total we can read before a buyer approves a payment.

Build it from `Dockerfile.checkout-measure`, the same Playwright base as the store-audit image. Run it
only from a reviewed kit: the job is created, run once, and deleted.

## What it never does

- **It never pays or places an order.** Three layers:
  1. **Clicks.** The job clicks nothing but radio inputs. `checkRadio` refuses any other element, and
     re-reads the radio's label in the same step: if it is no longer the one picked, nothing is
     clicked. The job presses no key, types nothing but location fields, and never reloads or goes
     back. A test scans the module source for these calls.
  2. **Requests.** In both modes, a non-GET request that is or may be a submit is refused
     (`submitReason`):
     - order, checkout, pay, payment, confirm, capture, authorize, complete or purchase words in the
       final path segment, any batched Store API path, a `wc-ajax` or admin-ajax `action`, a JSON
       `action`/`method`/`type`, or a GraphQL operation name. Camel case and underscores split
       words, and case is ignored.
     - GraphQL that is anonymous, has an anonymous mutation, or is unreadable or over 1 MB.
     - an admin-ajax call with no action, and a path over 200 characters.

     In **measure** mode, every other non-GET request, to any host, is refused unless its key is on
     that store's allowlist. A key is the method, the host, the path with ids masked, the action
     names, the GraphQL operations and the batched Store API paths; query and body values are never
     kept. The allowlist comes from one dry run of the same steps. An allowlist key that names a
     submit, anonymous GraphQL or an anonymous admin-ajax call is refused at load. A **dry run has no
     allowlist:** it lets the other non-GET requests through and records them, so there the submit
     rule and layer 1 are the only guards. Submits stay refused, and a submit call is never on a
     list, because it cannot be learned without submitting.
  3. **Abort.** The first refused request closes the browser context. The result says
     `blocked_request` and names the key.
- **It opens only a plain product link.** That is a Shopify cart permalink `/cart/<variant>:<qty>`
  with no query, or a Woo `/checkout-link/?products=<id>:<qty>` with no other parameter. An email, an
  address, a discount or a payment choice cannot ride the link.
- **It types nothing on a page it did not expect.** If the landed page is not the target's host (or
  its www twin), or is a login or account page, the job stops before filling anything.
- **It never types into a payment field.** The address filler's selectors reach country, state,
  postcode, city and address line 1 only, and only in the page's main frame. The card *method* radio
  may be selected; no card data exists in the job.
- **It never uses buyer data.** The address is the kit's test location. Name, email and phone are never
  filled.

## What it keeps

Each result line holds:

- parsed figures, with their source: `figures` from the visible text, and `woo` from the Woo blocks
  checkout's own cart store;
- the settle outcome;
- the rate and card-method choice;
- checkbox kinds with a label hash, not the label;
- the domains of cross-origin frames;
- a count of submit-looking controls (never clicked);
- request keys and counts.

It never keeps the page text, URLs beyond the host, cookies, screenshots or the address.

## Network

Its egress goes through the public-only CONNECT proxy (`publicOnlyConnectProxy`), with QUIC off. Every
request URL passes the same public-host check as the store-audit browser. Service workers are blocked,
WebSockets are closed, pop-ups are closed, downloads are refused, and WebRTC may not send UDP outside
the proxy. The browser announces the backend crawler's declared
user agent, `Mozilla/5.0 (compatible; PivotaAgent/1.0; +https://pivota.cc)`. **It does not sign requests:** the job holds no secrets.

## Identity

It runs under its own service account, with no roles beyond writing logs, and holds no database, payment
or internal-API credentials.
