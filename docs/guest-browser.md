# AgenPaz guest browser

While `AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED` is on, the gateway submits
authenticated product selectors with `guest-browser-v5`.
The isolated browser process has no MCP tools. Neither the browser nor the HTML
it renders receives buyer contact data, credentials or card data from Pivota.
Only the existing payment partner completes checkout.

## Release checklist

1. Review and merge the backend dependency, backend browser support and gateway
   to main. Keep dynamic grants empty during a mixed rollout. The gateway image
   build can also build `guest-browser:<merge SHA>` when both
   `GATEWAY_IMAGE_BUILD_ENABLED` and `AGENPAZ_GUEST_BROWSER_BUILD_ENABLED` are
   true on the merge push. The build publishes images only. Require an approved
   merge-triggered deployment workflow for each production service. If absent,
   resolve the deployment gap via PR. Never deploy a laptop or branch build.
2. For portable checkouts use `Dockerfile.guest-browser` as an isolated,
   private HTTPS service. Provide a non-root sandbox with Chromium user
   namespaces, resource limits, no cloud data permissions, no metadata access,
   no request body logging, tracing, debug environment or session recording.
   Deny private egress as a second layer. Never disable the browser sandbox.
   Run exactly one instance (Cloud Run max-instances 1); see "One instance"
   below. Use `GET /health` as the startup and liveness probe (`/healthz`
   answers the same, but Cloud Run's front end may not pass it through).
3. Set distinct random secrets `AGENPAZ_BROWSER_INSPECT_KEY` and
   `AGENPAZ_BROWSER_OPEN_KEY` (43–128 base64url characters, no padding) on the
   browser service. The backend web process gets only the inspect key. The
   worker gets both keys. Provision them through the secret manager. Never
   give these keys to the ChatGPT connector, the public gateway or callers.
4. On web and worker set `AGENPAZ_BROWSER_ORIGIN` to the dedicated HTTPS
   origin with no path or trailing slash. Configure `AGENPAZ_BROWSER_CART_MODE`
   as `portable` for the standalone renderer. In `partner` mode use the
   partner-hosted origin below. Validate rendered price and one-item proof
   on test fixtures. Keep browser support off on timeout, unsupported
   egress or a failed handshake. Do not change modes while orders drain.
5. Turn on the gateway flag `AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED` only
   after the backend's browser flags and settings above are on and verified.
   See "Gateway flag" below.
6. Verify web and worker seller controls, token and checkout dials and the
   buyer consent flow. Enable the explicitly approved agent IDs last.
   Check ChatGPT OAuth tools/list and prepare_purchase, then independently
   verify Chance.ai buyer JWT preview. Stop before start for buyer approval.
   To roll back, revoke new grants first, then turn the gateway flag off.
   Drain existing purchases and leases with the matching worker and browser
   before removing the service.

## Gateway flag

`AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED` (gateway and MCP service, off by
default; `1`, `true`, `on` or `yes`, any case) holds the gateway half of the
lane. It is read per `tools/list` and per call, through one function for the
listing and the call-time link gate, so they always agree. Off (unset or any
other value), the gateway is exactly as before the lane:

- `prepare_purchase` keeps its original description, its
  `openWorldHint: false` annotation and the Shopify-only `product_url` wording,
  and so does `start_purchase`'s `product_url`.
- The link gate accepts only Shopify product paths.
- No `X-Pivota-AgenPaz-Policy` header is sent.
- The purchase hop keeps the client's own timeout, capped at 5000 ms.

On: storefront product routes (seller and page host compared without
`www.`), the storefront wording with `openWorldHint: true`, the
`guest-browser-v5` policy header on an identified storefront link hop and
its 8500 ms budget (only when no custom timeout is configured).

Activation order: backend browser flags first, then this flag. Turn it off
first when rolling back.

## Private wire contract

The private service accepts `POST /v1/discover`, `POST /v1/inspect` and
`POST /v1/open`. Discovery and inspection use the inspect key. The signature is
the lowercase hexadecimal HMAC-SHA256 of the action name, LF and exact JSON
bytes using that action's key. Supply it as `X-Cart-Signature`. Requests include
a fresh 128-bit nonce, Unix seconds, public host, pinned addresses, canonical
path and strategy. Discovery omits the item identifier. It reads an empty
JavaScript shell in a fresh profile, requires a single verified item with
no pickers, and returns only its variant and nonce. The backend must inspect
that exact variant separately before quoting it. Neither read can open a cart.
Inspection and open require the exact identifier. Storefront SKUs and UUIDs
preserve case and leading zeros. A bare `/products/<handle>` may name a
non-Shopify item only after the backend establishes Shopify API absence.
An API denial, outage or negative variant response cannot establish absence.
The open request adds the committed product
digest, USD unit price in cents and SHA-256 of the checkout idempotency key.
The service rejects replay, stale requests and extra fields. No reverse proxy
retries or body caching. No browser session lookup endpoint.

Inspection runs in a fresh profile. It requires a canonical page, one
available USD product with matching structured markup or microdata, and one
visible add button. An array or JSON-LD graph may supply the product, brand
and single offer. References resolve within the same script only. The
browser can load same-host scripts, styles and
bounded product reads. No cart writes occur. The durable purchase key binds
the product and control digest. Open checks them again, allows one matching
GET or POST cart action and checks the checkout's exact variant, quantity,
currency and price from cart JSON or a visible structured cart line. The
only POST permitted on bare `/cart` is the explicit form-encoded Big Cartel
`cart[add][id]` operation for that exact ID and one unit. A generic cart
update or a checkout switch is rejected. The
standalone service returns a same-host opaque checkout URL only after a
clean second browser context independently sees the same item. No fallback
or retries after an ambiguous write.

## Partner integration required for session-bound checkouts

This is an integration contract for the partner to implement and certify.
A URL-only checkout provider cannot resume an arbitrary browser session.
Do not enable partner mode based on an HTTP 200 or a successful preview.

Embed the runner and private HTTP handler **in the partner's checkout
process**, using one shared instance per replay domain. Keep the private
browser RPC separate from the existing authenticated payment endpoint.

```js
const { createRunner } = require('./src/guestBrowser/runner');
const { createBrowserServer } = require('./src/guestBrowser/server');
const runner = createRunner({ partner: true });
const privateServer = createBrowserServer(runner);

// Inside this purchase's authenticated checkout.setup handler, before
// opening the URL or touching payment data. The partner supplies the policy.
const session = await runner.takeSession(
  setup.idempotency_key, setup.checkout_url, installPartnerNetworkPolicy
);
// Use session.page for this purchase in the partner's existing checkout.
// Include session.guestCartReceipt in checkout.confirm data only after
// adopting the exact page. Close on completion, cancel, error or expiry.
```

The partner must recognize pending session bookings by the setup key and
route to their owning process. A missing, expired, already claimed or
mismatched booking for such an order is terminal. Never reopen a bare
checkout or rebuild the cart. The callback must establish the partner's
network, guest-only, challenge and payment policies before takeover.
Unclaimed sessions expire in at most 30 seconds. Adopted sessions have a
15-minute hard limit. The partner must close earlier at the end of the
checkout. The backend requires a matching unpredictable receipt, merchant
and card setup and retains all existing ceiling and consent checks.
No receipt travels in the checkout setup request. The partner obtains
it only through the successful local claim.

Use `AGENPAZ_BROWSER_CART_MODE=partner` and
`AGENPAZ_PARTNER_SESSION_VERIFIED=1` only after a partner sandbox test
demonstrates correct adoption, cancellation, expiry and receipt binding.
There is no cross-host cookie export, CDP endpoint or credential transfer.

## Readiness, capacity and one instance

The process loads Playwright, checks both keys and launches a sandboxed
Chromium before it opens its port. A missing install, bad keys or a sandbox
that cannot start exits non-zero and never reports ready. `GET /health` and
`GET /healthz` repeat that launch (no page from any store, a proxy that
resolves no names), one probe at a time across both paths, and reuse a
success for 30 seconds: 200 `{"ok":true,"sandbox":true}` or 503 `{}`. A
failure is never reused. The deploy workflow probes `/health`, because Cloud
Run's front end reserves some paths ending in "z". Every other unsigned
request is 403. Playwright already
passes `--disable-dev-shm-usage` (shared memory in `/tmp`), which does not
weaken the renderer sandbox.

Rendering work and retained partner sessions have separate limits:
`AGENPAZ_BROWSER_MAX_ACTIVE` (inspect and open while they run, default 4)
and `AGENPAZ_BROWSER_MAX_HELD` (unclaimed bookings and adopted checkouts,
default 4, each up to 15 minutes). Values outside 1–32 use the default.
Held checkouts never block inspection. Size memory for active plus held
browsers.

One instance: the nonce cache, the used-binding cache and held sessions
live in the process. A signed request replayed to a second instance inside
its 10-second window would pass that instance's checks and write a second
cart, and a partner can only claim a session from the process holding its
browser. What does not depend on the process is the receipt: each open
returns a fresh 128-bit receipt, and the backend confirms only the receipt
its own open returned, so a session opened by a replay is refused at
confirmation. Several instances would need an atomic shared set-if-absent
with expiry (nonce 25 s, binding 120 s) checked before launch, plus routing
of each claim to the owning process. Neither exists.

## Test and limits

`tests/guest_browser_guards.node.test.cjs` needs no browser: it drives the
real runner, server, interception handler and pinned fetch with fakes and
covers every egress guard. Run the browser suite with
`GUEST_BROWSER_TESTS=1 node --test tests/guest_browser.node.test.cjs`
with the repository's Playwright browser installed in a sandbox-capable
environment. `TEST_CHROMIUM` can point to an installed Chromium binary.
The PR gate's `guest browser (local Chromium, fixtures only)` job runs both
with Chromium and the loopback-only network guard, and fails on any skip.
All storefront responses in the suite are local fixtures and the browser
proxy resolves no names. Use the backend browser contract, live-link and
relay suites as the other half of the gate.

For the paired offline rehearsal, follow the backend
[deferred checkout runbook](https://github.com/pengxu9-rgb/pivota-backend/blob/main/docs/runbooks/agenpaz_deferred_checkout_rehearsal.md).
These tests leave the HTML and browser checkout modes off in production.

Coverage is conditional. Multi-option products, login, anti-bot challenges,
unrecognized cart mutations, external script dependencies, cross-origin
checkout, ambiguous items and unverified totals remain outside this path.
A browser failure never authorizes another purchase. The merchant may
retain an abandoned cart.

## Storefront preview regression checks

[The 50-product fixture](../tests/fixtures/agenpaz-preview-50.json) records
public US product URLs and exact IDs from the 2026-12-18 sample. The previous
run returned 19 previews immediately and 20 after retries. Run
`node --test tests/purchase_link.node.test.cjs` to exercise routing for both
credential types with synthetic replies. The fixture prices and outcomes
are historical. The test never calls a merchant or authorizes a purchase.

After serving revisions and health are verified, compare live results using
the signed-in connector's `prepare_purchase` with US, quantity one, the exact
URL and host, and the ID as a string. Keep first attempts separate from
retries. For `rate_limited`, wait at least `retry_after_seconds`. Stop at the
preview. An unverified result contains no valid selection. Check the returned
consent version on successes and flag price differences for review.

The browser tests use intercepted requests. On Wix a quantity counter does
not establish an option choice. On Squarespace the SKU, UUID and selected
price must agree. Both adapters require a verified same-origin cart form.
The six sampled pages lack that proof and reference external scripts. Real
support for their native requests still needs approved test-store evidence
of the exact request, cart and checkout, plus separate renderer deployment.
Do not extend network access based solely on a platform name.
