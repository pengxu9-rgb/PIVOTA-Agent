# Returning to a Visa review in Shopping Agent

The private test page is `/shopping-agent/visa/review`. Preserve the same signed-in browser session when returning from passkey verification. Closing the verification tab, switching back, reopening the review in a new tab and refreshing the page must all retrieve the same server-side review. A status read never confirms an order.

## First-party host contract

Use the checkout header, styles, money formatter and private review asset from the existing page. The fixture's `shell(true)` loads the private session script. The host provides the following same-origin endpoints under `/shopping-agent/visa/`. They are intentionally absent from the public AgenPaz link router.

| Path | Responsibility |
| --- | --- |
| GET review | A stable, bare page with no URL token or query. Bind the signed-in account to one explicit review flow. Never pick the newest pending order by buyer alone. |
| GET session.js | Serve the private `assets/visa-session.js` script only on this host. |
| GET status | Derive the account, purchase and review from the authenticated session. Check ownership, expiry and the original decision. Reconcile the exact journaled operation by read only. Return one of the states below. |
| POST decision | Validate the origin, session, CSRF header and exact body `{action, review_id}`. Verify the reviewed quote, card, limit, expiry and remaining balance again, then claim one operation atomically. Reject stale or repeated decisions. A lost acknowledgement must never cause a replay. |
| GET passkey | This tab opens during the first click. It may arrive before the decision. Wait briefly for that session's existing challenge or show an unavailable state. Hand off a verified link only once, to the pinned provider origin. Never create a challenge from this GET. |

Require a host-only HttpOnly cookie, HTTPS outside loopback, same-origin requests and the `X-Pivota-Review: 1` header on status and decision. Use private no-store responses, no-referrer, a restrictive CSP and frame-ancestors none. Keep all provider references, passkey URLs, proof and session credentials out of scripts, chat, logs, analytics and exposed state.

## Status projections

- `{status: "review", view}` supplies a pending signed-in review in the existing Visa review format. The first order requires explicit consent. A later order requires a distinct review with a fresh quote and a separate confirmation.
- `{status: "challenge", expires_at}` means that the verified passkey handoff is still available. After handoff, `{status: "pending", expires_at}` means the app is waiting for the original decision. Use Unix seconds and never extend the original deadline.
- `{status: "issued"}` means credential issuance only. No merchant payment, capture, order or conversion can be inferred. `{status: "cancelled"}` ends the review. Other projections stop the flow.

In production, an ACTIVE token alone cannot unlock the next purchase. Require independent broker evidence and the authenticated ledger, check the original grant is active and unexpired, and enforce current capacity. The server is authoritative after reload or a new tab. A return event, the displayed digits and any client-side comparison carry no authority.

The controller makes at most one status request at a time. It pauses in the background, resumes on visibility or focus, and uses bounded backoff. It stops on expiry, repeated failures, disposal or a terminal state. Only the explicit decision callback can submit a write.

## Regression checks

Run `node --test tests/agenpas_visa_review.node.test.cjs tests/agenpas_visa_return.node.test.cjs`. These tests use simulated status replies and the actual browser assets. They require no provider access. The public link app remains unchanged.
