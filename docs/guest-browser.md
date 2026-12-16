# AgenPaz guest browser

The gateway submits authenticated product selectors with `guest-browser-v5`.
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
   Run one replica per replay domain. Multi-replica routing requires an atomic
   shared replay cache and routing to the process holding the browser.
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
5. Verify web and worker seller controls, token and checkout dials and the
   buyer consent flow. Enable the explicitly approved agent IDs last.
   Check ChatGPT OAuth tools/list and prepare_purchase, then independently
   verify Chance.ai buyer JWT preview. Stop before start for buyer approval.
   To roll back, revoke new grants first. Drain existing purchases and
   leases with the matching worker and browser before removing the service.

## Private wire contract

Only `POST /v1/inspect` and `POST /v1/open` are available. The signature is
the lowercase hexadecimal HMAC-SHA256 of the action name, LF and exact JSON
bytes using that action's key. Supply it as `X-Cart-Signature`. Requests include
a fresh 128-bit nonce, Unix seconds, public host, pinned addresses, canonical
path, numeric variant and strategy. The open request adds the committed product
digest, USD unit price in cents and SHA-256 of the checkout idempotency key.
The service rejects replay, stale requests and extra fields. No reverse proxy
retries or body caching. No browser session lookup endpoint.

Inspection runs in a fresh profile. It requires a canonical page, one
available USD product with matching structured markup or microdata, and one
visible add button. The browser can load same-host scripts, styles and
bounded product reads. No cart writes occur. The durable purchase key binds
the product and control digest. Open checks them again, allows one matching
GET or POST cart action and checks the checkout's exact variant, quantity,
currency and price from cart JSON or a visible structured cart line. The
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

## Test and limits

Run `GUEST_BROWSER_TESTS=1 node --test tests/guest_browser.node.test.cjs`
with the repository's Playwright browser installed in a sandbox-capable
environment. `TEST_CHROMIUM` can point to an installed Chromium binary.
All storefront responses in the suite are local fixtures. Use the backend
browser contract, live-link and relay suites as the other half of the gate.

Coverage is conditional. Multi-option products, login, anti-bot challenges,
unrecognized cart mutations, external script dependencies, cross-origin
checkout, ambiguous items and unverified totals remain outside this path.
A browser failure never authorizes another purchase. The merchant may
retain an abandoned cart.
