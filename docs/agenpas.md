# AgenPaz: the buyer's own checkout pages

AgenPaz (working name) is Pivota's buyer-facing checkout page. A partner chat app hands the buyer an AgenPaz link;
the buyer reviews the purchase on our page, adds a card and approves the purchase on the payment partner's own
hosted pages, and watches the order get placed. The card number is typed only on the payment partner's page: our
pages have no card fields anywhere, and we do not ask for or keep the card number.

Underneath, the backend runs the purchase state machine on the A2A payment rail, and (behind
`AGENPAS_RAILS` + `AGENPAS_CONSENT_ENABLED`, both off by default) on the Reap rail
(pivota-backend `docs/agent_purchases_routes.md`). The gateway reads the purchase and shows it, and, while consent is
on, records the buyer's acceptance of Pivota's terms through one internal write (see "Terms and privacy consent").

Code: `src/agenpas/` (routes, link tokens, view projection, reader, dev fixtures, page assets). It is mounted
in `src/server.js` with a few lines, and `start_purchase` and `get_order` (`mcp-server/src/commerceToolSurface.js`)
add the link.

## Flags and environment

All read per request; no restart needed.

| Variable | Default | Meaning |
|---|---|---|
| `AGENPAS_ENABLED` | off | Off: every `/agenpas` path falls through to the app's normal not-found (byte-identical to before), and `start_purchase`, `get_order` and both tool descriptions are exactly as before. |
| `AGENPAS_LINK_SECRET` | none | HMAC-SHA256 key for link tokens, at least 32 characters. Missing or short: no link is minted and every link is refused (the page says AgenPaz is unavailable). |
| `AGENPAS_LINK_TTL_SECONDS` | 1800 | Link lifetime. Clamped to 60..1800 (30 min is a hard maximum, also enforced on verify). |
| `AGENPAS_PUBLIC_BASE_URL` | none | The https origin minted links point at, and the ONLY host the AgenPaz routes answer on. None: no link is minted and no route is served. It is also the token's audience (`aud`). `http://localhost` is accepted only while the dev fixtures are actually enabled. **The host is exclusive** (while `AGENPAS_ENABLED` is on): on it (matched by host NAME, so any port, a trailing dot and any case count; only the `Host` header decides, `X-Forwarded-Host` is ignored), every request answers 404 (`X-Agenpas-Guard: front`) unless it is a GET/HEAD of exactly one AgenPaz route shape (or, only while `AGENPAS_CONSENT_ENABLED` is on, a POST of exactly `/agenpas/api/p/<id>/consent`; OPTIONS is always refused, so no preflight is ever answered): `/agenpaz/p/<id>` and `/agenpas/p/<id>` (any id of plain characters `[A-Za-z0-9_-]`, so a malformed one gets the friendly "isn't valid" page), `/agenpas/api/p/<id>`, the exact checkout assets registered in `src/agenpas/router.js` (and `/agenpas/dev/start` with the fixtures armed on a loopback Host). The shape is matched on the RAW request path, and any path containing `%`, `..`, `\` or `//` is refused, so no decoder downstream can resolve it elsewhere. This runs ahead of every other gateway middleware and route (the internal UI, `/health`, the APIs, `/mcp`); the internal UI's static handler also skips the host, and an admitted path the AgenPaz router does not serve gets `X-Agenpas-Guard: back`. The routes themselves answer only on the exact origin (its port included). So no other gateway page shares the origin where the buyer's link token is kept. Give it a host name of its own (a dedicated origin): a host that also serves other gateway traffic would lose that traffic. Other hosts are unaffected. |
| `AGENPAS_INTERNAL_READ_KEY` | none | The dedicated key the gateway presents (`X-Internal-Key`) on the backend's internal buyer read. None: every read is unavailable. |
| `AGENPAS_HOSTED_HOSTS` | empty | Comma-separated exact host names the payment partner serves its hosted pages from. Empty refuses every hosted URL (the page shows no button, only "Getting the secure page ready"). |
| `AGENPAS_EMBED_HOSTED_PAGES` | off | Off: hosted pages open in a popup or a new tab. On: the page frames them (see below). |
| `AGENPAS_COLLECT_SHIPPING` | off | Inside `AGENPAS_ENABLED`. On: when the purchase lacks a shipping address or email, the page asks for it (see "Shipping address"). Off: the page says "Go back to the chat to add your address", and the write route does not exist. |
| `AGENPAS_CARD_PICKER_ENABLED` | off | Inside `AGENPAS_ENABLED`, and only while `AGENPAS_CONSENT_ENABLED` is on too (the approval terms come first; without them every waiting order would read "not available"). On: while the backend says an A2A purchase waits for the buyer's card (its `card_choice`, behind the backend's flag of the same name), the page shows the card it will pay with, lets the buyer pick another saved card and confirms it on Approve (see "Card choice"). Off: the write route does not exist (the host guard refuses it) and the view has exactly its old members. Turn it on together with the backend's flag on `web`, before the backend's worker. |
| `AGENPAS_ONE_WINDOW_ENABLED` | off | On a computer, on: the card page's window goes by itself once the card is in, or takes the approval page that follows it (see "Hosted pages cannot be framed"). Off: as before, and the view has exactly its old members. Phones are the same either way. No order with any other switch. |
| `AGENPAS_BROWSER_MEMORY_ENABLED` | off | Only while `AGENPAS_CARD_PICKER_ENABLED` is in effect, and only where the backend offers it (its flag of the same name; turn that one on first). On: the card step can remember the buyer's browser, so a card added through one assistant is there for the next (see "The remembered browser"). Off: no notice, no cookie, the consent body is as before; saved cards of a purchase already made for a browser still show only there. |
| `AGENPAS_SHIP_TO_ENABLED` | off | Inside `AGENPAS_ENABLED`. On: an A2A purchase's name and shipping address (the backend's `ship_to`, behind its flag of the same name) are shown wherever the buyer accepts the approval's terms or approves, and without them that step offers nothing (see "Ship to"). Off: the view has exactly its old members, whatever the backend sends. Turn the backend's flag on FIRST and this one off first: on alone, every A2A approval is blocked. |
| `AGENPAS_DELIVERY_CHANGE_ENABLED` | off | Only while `AGENPAS_SHIP_TO_ENABLED` and `AGENPAS_CARD_PICKER_ENABLED` are in effect. On: the buyer's email is shown with the address, and while the backend says they may still be corrected (its `can_change_ship_to`, behind its flag of the same name) the card choice has "Change" beside them (see "Ship to"). Off: the write route does not exist (the host guard refuses it) and the view has exactly its old members. **Turn the backend's on only while every gateway instance is one that has this flag**: from then on it refuses an approval that does not name the details the buyer saw, and an older gateway names none. Turn it off there before the gateway is rolled back to an older version. |
| `AGENPAS_CHAT_DELIVERY_ENABLED` | off | Only while `AGENPAS_DELIVERY_CHANGE_ENABLED` is in effect (so is all it needs). On, with links minted for the A2A rail and the purchase tools on: the tool `add_delivery_details` is listed, and the purchase tools tell the agent that the buyer may give their email and address in the chat or on the page (docs/orchestrated-purchase-tool.md, "add_delivery_details"). The page itself is the same. Off: the tool is unknown and every description is as before. |
| `AGENPAS_CONSENT_ENABLED` | off | On: the card and approval screens can take the buyer's acceptance of Pivota's Terms of Service and Privacy Policy (`POST /agenpas/api/p/<id>/consent`), the API view gains a `consent` member, and `start_purchase` / `get_order` (and, with the Reap rail served, UCP `create_checkout`) each gain one sentence. Off: that route does not exist (the host guard refuses it exactly as before), the view has exactly its old members, and every description is byte-identical. See "Terms and privacy consent". |
| `AGENPAS_INTERNAL_CONSENT_KEY` | none | The dedicated key (`X-Internal-Key`, at least 32 characters) the gateway presents on the backend's internal consent write. Separate from `AGENPAS_INTERNAL_READ_KEY`, which stays read-only. Missing or short: every consent write is unavailable (503; nothing recorded). |
| `AGENPAS_LEGAL_HOSTS` | `pivota.cc` | Comma-separated exact host names the terms and privacy links may point at (https, default port, no user-info, exact host, the same check as hosted pages). A link anywhere else drops the offer: "not available right now". |
| `AGENPAS_RAILS` | `a2a` | Comma-separated rails links are minted for (`start_purchase`, `get_order`). `reap` is honoured ONLY while `AGENPAS_CONSENT_ENABLED` is on: that is enforced in code (`config.rails`), so a Reap buyer can always accept the terms on our page first. A value that leaves no servable rail (a typo, or `reap` alone with consent off) falls back to `a2a`, with one warning per value (`agenpas_config` / `rails_fallback`): a2a is never dropped silently, only by a list naming another servable rail. |
| `AGENT_PRODUCT_SELECTION_ENABLED` | off | The product picker (`create_product_selection`, `POST /agenpaz/api/s/<sel_id>`; Chance fix plan step 5, `src/selection/`). Listed and answered only while this, AgenPas, the product-link lane and the two settings below are all set; otherwise the tool is unknown and the path is the front guard's 404. The picker is served on THIS host (`AGENPAS_PUBLIC_BASE_URL`): `<origin>/agenpaz/s/<sel_id>#s=<token>`. An agent that opens `buyer_url` in its own in-app browser or WebView passes `opens_in_app: true`: the link then carries `?in_app=1` and the page offers "Open in your browser" (a 5-minute link for the same selection, from the `transfer` action, to open or copy), because card and passkey screens can fail in embedded views. Display only; the transfer link never carries it (step 6). |
| `AGENT_PRODUCT_BASKET_ENABLED` | off | The basket (`create_basket`, ADR-035 D7, `mcp-server/src/basketTool.js`): several product URLs from up to 5 stores, one approval with a limit per store. Listed and answered only while this AND everything the picker needs (the row above) are on; otherwise the tool is unknown. Answers each store's state and each line, and a `buyer_url` to `<origin>/agenpaz/b/<bsk_id>#b=<token>` (signed with the picker's secret under its own prefix, `src/basket/token.js`). The page (`src/basket/router.js`, `POST /agenpaz/api/b/<bsk_id>`) lets the buyer choose every line's option, checks each store (the backend's per-store check: price, stock and the checkout's own allowance ceiling as the store's limit) and records ONE approval with a limit per store. Placing each store (phase B2) is not built: keep this off until it is. |
| `AGENT_SELECTION_LINK_SECRET` | none | The picker tokens' HMAC secret (launch link: at most 24 h and never past the selection; session: 30 min, in `X-Selection-Session`, no cookie). At least 32 characters and NOT `AGENPAS_LINK_SECRET`; otherwise the picker is off. |
| `AGENPAS_INTERNAL_SELECTION_KEY` | none | The dedicated key for the backend's internal selection routes (`/agent/internal/commerce/product-selections`). At least 32 characters and not the read or consent key; the backend refuses a shared key too. |
| `AGENT_SELECTION_DOOR_READ_ENABLED` | off | The picker's live door read (Peng 12-16). On, the store's own UCP door (`lookup_catalog`, start_purchase's reader, `src/services/startPurchaseDoorRead.js`) is asked about every available variant just before eligibility and about the pick just before quote and approve, and what the store said goes to the backend (`door_reads` / `door_read`). The backend decides what it proves, only while its `A2A_DOOR_LIVE_PROOF_ENABLED` is on: a mirrored product's variant without a fresh stored seed proof is then sold on the store's live answer. A door that says nothing sends nothing. |
| `AGENT_SELECTION_CHAT_CHOICE_ENABLED` | off | The option the buyer names in the chat, also when the item page is already open. On, a `variant_id` the agent puts in `create_product_selection` is sent as the buyer's own word (`chosen_in_chat`; the `?variant=` of a shared link is not one), and the answer says `option_from_chat`: `set`, or `not_changed` once the buyer approved. The page opens on that option and checks its price at once, so one tap goes on to checkout; it reads again when the buyer comes back to it, and a tap on an older view is refused and shows the new one. The same option named again changes nothing, so the buyer's own pick on the page stays. An option the page cannot offer is said ("The option from your chat isn't available here"). Turn on the backend's switch of the same name first and this one last; the other way round to turn off. With the backend's on, a purchase that the agent opens itself with the product's link closes that buyer's open item pages for the product, and they read "Continue in your chat". |
| `AGENPAS_DEV_FIXTURES` | off | Local development only: canned purchases instead of the backend. It cannot arm on a managed platform (`K_SERVICE`, `K_REVISION`, `RAILWAY_*`, ...) or in a production environment (`src/config/platform.js`), whatever its value, and it serves only requests whose Host is loopback (`127.0.0.1`, `::1`, `localhost`). |

The backend read also uses `PIVOTA_API_BASE`, through the private backend hop.

## Abuse valves (the API)

Process-local, like the public read tier's limiter:

- a token bucket per client IP (120, refilling 30/s: some fifty buyers at once behind one carrier NAT address, each page
  reading about every two seconds during a purchase), checked before any token work, and one per link token (10, refilling
  2/s; a page polls every 1..15 s). Over either: 429 `rate_limited` with `Retry-After`;
- the buyer's presses (the POSTs below) have buckets of their own, so what pages read never refuses one: per client IP 30,
  refilling 5/s, and one per link token for each kind of press (the terms: 10, refilling 10 a minute);
- the image route has its own bucket per link token (5, refilling one per 5 s; a page asks once per load), after the
  same IP bucket, and caches each store image per URL;
- a single-flight read with a 1 s cache per (agent id, purchase id): however many pages poll one purchase, the
  backend sees at most one read per second (unavailable answers are cached too, so an outage is not amplified), and each
  answer is dropped from memory when its second is up. The buyer's name and address (`ship_to`) are never kept, not for a second:
  while the page shows them, a poll is its own backend read, at most one per buyer and purchase per second on an instance. A
  faster ask (a second tab, say; one page waits a second after each answer) is kept until that second is up and is then
  answered by the next read, which all that wait for it share. One that is still too soon then gets 429. A page that draws no address, and a purchase whose
  address is null, do not spend it;
- refusal logs are sampled: the first 5 per reason per minute, then one line with the count not logged.

## Routes

| Route | What |
|---|---|
| `GET /agenpaz/p/:purchaseId?preview=<preview>#t=<token>` | The checkout page. Links minted before 12-15 say `/agenpas/p/`; that path serves the same page, permanently, because a link sent in a chat outlives any deploy. Buyer-facing paths say "agenpaz". The optional preview supplies a limited summary in the initial HTML for chat apps. The buyer token stays in the fragment. The page shows the expired / invalid screen from the authenticated API's 410 / 404. A malformed id: friendly 404 page. No secret configured: friendly 503 page. With `in_app=1` in the query (the agent opened the page in its own in-app browser or WebView), the card, approval, passkey and Shop sign-in steps show a small "Trouble paying in this app? Open in your browser": a sheet with this page's own link (the same token, until it expires; never `in_app` or the preview) to copy or open in Safari or Chrome. A fallback only, display only. |
| `GET /agenpas/api/p/:purchaseId` | JSON for the page. Token ONLY in the `X-Agenpas-Link` header (a `?t=` query is ignored). 200 view, 404 `link_invalid` / `not_found`, 410 `link_expired`, 503 `unavailable` with `Retry-After`. |
| `GET /agenpas/api/p/:purchaseId/image` | The purchase's product image (see "The product image" under "Backend contract"). Token ONLY in `X-Agenpas-Link`. 200 the image bytes (JPEG, PNG or WebP), 404 `no_image` / `link_invalid`, 410 `link_expired`, 429, 503. |
| `GET /agenpas/assets/:name` | Exact filenames from the asset registry. The checkout script, style, logo variants and font are same-origin. The public preview PNG permits cross-origin display. Scripts, styles and logos are sent compressed (brotli or gzip, as the browser asks; `src/agenpas/packedAsset.js`), here and for the item and basket pages. |
| `GET /agenpas/dev/start?scenario=<name>` | Dev fixtures only: mints a fixture link and redirects to it. |
| `POST /agenpas/api/p/:purchaseId/shipping-address` | `AGENPAS_COLLECT_SHIPPING` only. The buyer's shipping address and email, JSON, token in `X-Agenpas-Link` only. 200 next view, 415 not JSON, 413 over 4 KB, 400 bad JSON, 422 `{field_errors}`, 409 `address_already_set`, 409 `consent_required` (the step's terms are not accepted yet), 409 `address_not_requested` (the gateway's own fresh read shows no form: held, placing or later, the `rp_` rail, an unsatisfied shipping block, the address already given), 409 `address_not_taken` (any other backend 409, e.g. collection turned off while the page was open); in every 409 nothing is sent on, 429, 404, 503. |
| `POST /agenpas/api/p/:purchaseId/card-choice` | `AGENPAS_CARD_PICKER_ENABLED` only. The card the buyer approves with: exactly `{"handle": "<24 hex>"}`, `{"new_card": true}` (with `card_network` where the page asked which kind) or `{"saved_card": true}` (back from a new card, below), JSON, token in `X-Agenpas-Link` only, the exact public Origin (and Sec-Fetch-Site same-origin when sent) or 403, 10 a minute per link (one Approve is up to 4 POSTs). 200 next view, 400 `invalid_card_choice`, 415, 413, 409 `card_choice_not_offered` (the gateway's own fresh read shows no choice with that card; nothing sent on), 409 `card_choice_stale` (the backend's cards changed, or its worker holds the purchase this moment: the page sends the same card again, three times at most), 409 `card_choice_closed`, for `saved_card` also 409 `purchase_busy` (send it again in a moment) and 409 `new_card_added` (it has 15 a minute of its own: one press is up to 7 POSTs), 429, 404, 410, 503. |
| `POST /agenpas/api/p/:purchaseId/ship-to` | `AGENPAS_DELIVERY_CHANGE_ENABLED` only. The buyer's corrected email and address, before the approval: the shipping-address write's JSON, whole; only `phone`, `region`, `postalCode` and `addressLine2` may be left out. The card choice's checks (token in `X-Agenpas-Link` only, the exact public Origin, Sec-Fetch-Site same-origin when sent, or 403) and its pace, 10 a minute per link. 200 next view, 422 `{field_errors}`, 409 `address_changed` (the page had drawn other details than the purchase holds now), 409 `ship_to_closed` (approved, or not waiting any more), 409 `purchase_busy` (send it again in a moment), 415, 413, 400, 429, 404, 410, 503. Nothing of it is logged. |
| `POST /agenpas/api/p/:purchaseId/card-page` | The buyer says that their card was not added ("Add card again"): exactly `{number}`, the `card_page_again.number` the page shows. The card choice's checks (token in `X-Agenpas-Link`, exact Origin, JSON), 15 a minute per link. Goes on only while the gateway's own fresh read offers it, which only the backend's switch does. 200 the next view (a repeat, or a page that has a later one already, too); 409 `card_page_closed`, or `purchase_busy` (send it again in a moment); 400 `invalid_card_page` |
| `POST /agenpas/api/p/:purchaseId/consent` | Only while `AGENPAS_CONSENT_ENABLED` is on (off: the front guard's 404, as before). The buyer accepted the terms for the current step. See "Terms and privacy consent" for its checks and answers. |

The page: `default-src 'self'`, `script-src 'self'`, `style-src 'self'`, no inline script or style, no external
CDN or third-party script, `frame-ancestors 'none'`, `frame-src 'none'` (or the allowlisted hosts in embed mode),
`form-action 'none'`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.

## The flow

1. The agent calls `start_purchase`. With AgenPaz on, the answer for a purchase on a rail AgenPaz serves (`AGENPAS_RAILS`:
   A2A by default; Reap only with consent on) carries an additive `agenpas_url`
   (`<base>/agenpaz/p/<order_id>[?preview=<preview>]#t=<token>`), minted for the purchase it answers and for the verified caller (agent
   id and user ref from the server-side request context, never from tool arguments). The agent gives the link to the
   buyer. Every native `get_order` of an A2A-rail purchase (an `ap_` rail id) also carries a FRESHLY minted
   `agenpas_url`, the same way, so a buyer whose link expired can be given a new one. While links are minted (flag,
   secret and base URL all set), the `start_purchase` and `get_order` tool descriptions each gain one sentence
   saying so; otherwise they are byte-identical to before.
2. The buyer opens it. The page reads the token from `location.hash`, keeps it in memory (and in this tab's
   `sessionStorage`, so returning from a hosted page that replaced the tab still works), clears the fragment with
   `history.replaceState`, and sends the token only in the `X-Agenpas-Link` header. It polls `/agenpas/api/p/:id` (see "How soon
   the page reads again" below), backs off on errors (2, 4, 8, 15 s), and stops when the purchase is final or the link has expired.
3. Screens, from the unified state:

| State | Screen |
|---|---|
| `routing` | Getting your order ready (the Reap rail: "Checking the price and availability at <store>…"; else "This page updates on its own.") |
| `needs_payment_method` (+ `card_binding` page) | Add a card: "You'll enter it on our payment partner's secure page." (One sentence: the footer, "You enter your card on our payment partner's page. We do not ask for or keep your card number.", is only on the steps that do not say it themselves.) Then "Waiting for your card…" |
| `needs_payment_method` with `detail.card_step_reason: "add_mastercard_again"` (+ `card_binding` page) | "Add your Mastercard once more": "Mastercard needs a one-time setup to pay online here. Enter your card again on the secure page.", "You haven't been charged.", the button "Set up my Mastercard". A first card page still open in our window is closed, and the new page opens only from the button |
| `needs_payment_method` with `detail.card_step_reason: "card_not_added"` (+ `card_binding` page) | "Your card wasn't added": "Try again and create a passkey when you're asked, or press "Link passkey" if you see it. If you weren't asked, use a different card.", "You haven't been charged.", the buttons "Add card" and "Open in another browser" (a sheet with this page's link to copy). The partner answers the same for a skipped passkey, for a card that does not support passkeys and for a card whose passkey this browser holds from another assistant's purchase, so the page goes by whether the buyer was asked for a passkey. The failed page is closed the same way. The backend offers this at most twice, then the purchase ends |
| `locking` | The Reap rail: Confirming your total (the merchant prices the exact cart; nothing is approved yet). Else: Getting your approval ready (no store total is asked for; the maximum is ours) |
| `awaiting_buyer_authorization` (+ `approval` page) | "Approve your purchase": "With Face ID or fingerprint, on our payment partner's secure page.", the button "Approve $X", then "Waiting for your approval…" |
| `placing` | "Placing your order at merchant…" (or "Confirm with your bank" while a bank check page is offered) |
| a card / approval step that is consent GATED and not satisfied, with nothing the buyer can accept here | "This step isn't available right now" (screen `unavailable`; polling goes on). Never a dead approve screen. See "Terms and privacy consent". |
| not final, the rail paused for contact details (Reap `contact_reentry_required: true`) | "Some details are needed — go back to the chat" (screen `details_needed`): no card button, no consent, polling goes on. A held code still wins. |
| ANY state not yet final with a hold / outcome-unknown code | "We're checking with the store — don't try again. This can take a while…" (polling goes on). No buyer step is offered at all, even if the rail still lists one (a held row can still be in `awaiting_buyer_authorization`). Before `placing` only an EXPLICIT HELD code does this: the backend's read-retry codes (`vic_status:unrecognised`, `paid_sent:<n>:await:await_answer_unrecognised`, `vic_quote:unrecognised:<n>`) have the hold shape but keep the buyer's step; the shape fallback applies from `placing` on and in final states. |
| a state not yet final (other than `placing`), with a parked code and no buyer step | "Getting things ready…" (polling goes on). In `placing` a parked code gets the checking wording above: a confirm may already have gone out. |
| `completed` | “Your order is placed” shows the store, amount and available reference. An A2A checkout reference can differ from the final store order number. If the number is withheld or invalid, check the store’s confirmation email. Only an independently verified Shop Pay session can receive a vetted store order link. |
| `failed` / `refused` / `expired` | Plain-language reason from the backend's codes (never the code or any raw text). The worker's ordinary progress codes (`checkout_placing`, `checkout_ready`, `checkout_read`, `await_read`, `reconciled`: routine retries and reconciliation) are known and change nothing; a HELD code beside one still wins. Anomalies (`transition_refused`, `rail_refused`, `no_step_for_state`, `vic_order_step_disabled`, `checkout_answer_unrecognised`) keep the checking wording from placing on. On a `failed` row, a code the gateway does not recognise at all (on no list, not of the hold shape) gets the checking wording: "We're checking with the store — don't try again", no retry, never "no order was sent". On a `refused` or `expired` row (both end before any money step on both rails: see "Final states" below) an unrecognised or merely hold-shaped code gets the state's own wording; only an explicit HELD code (or `manual_provider_*`) reads "checking" there. With no code at all: neutral wording, no "try again" on `failed` / `refused`; `expired` keeps "start again from the chat" (the backend expires only pre-pay rows with no pending write and no money result). |
| outcome-unknown or hold code | "We're checking with the store — don't try again." No retry is ever suggested. |

**Receipt privacy.** An agent can hold the same signed link as the buyer. The receipt API therefore withholds `order.status_url` by default, including opaque paths without a query string. A2A passkey approval takes place at the payment provider. It gives this page no independent browser identity. A2A and Reap bearer receipts keep the confirmation, amount and available reference. Use the store email for order details.

A completed Shop Pay receipt may show a vetted merchant-domain link only on a GET with the valid purchase-bound session cookie from that browser’s Shop sign-in. Unified and Shop Pay receipt polls send same-origin credentials. The server checks the session after each raw or cached read and verifies that the purchase, rail ID, merchant and completion states agree. A session from another purchase, a stale cookie, a conflicting response or a payment hold suppresses the link. Address and card-choice responses never include it. A future A2A buyer link would need a separate buyer identity check bound to the specific purchase and requesting browser. A link, origin header or earlier approval alone cannot establish that identity.

Codes are read segment by segment (mirroring pivota-backend ec53ab7f6, unchanged since be#2910 a7d9b523a: its 25 `_CHECKOUT_HOLD_CODES`, 7 `_VIC_HOLD_CODES` and `money_result_seen` are the explicit HELD list): the backend writes compound codes
(`paid_sent:<n>:<variant>:<code>`, `bound_sent:<n>:<code>`, `checkout_card_unavailable:<why>`,
`checkout_setup_refused:<kind>:<status>`, `checkout_confirm_refused:http_error:422`), so each is lower-cased and split
on `:`, and every segment is checked; a suffixed code matches on its head segment. The step prefixes (`paid_sent`,
`bound_sent`) are bookkeeping and are skipped: `paid` is the approval-page step (the rail mints a token, nothing is
charged). **The rule is HELD > FAILED** (since 2e3500a89; the subject of the earlier 0ff3a4bfe says
"FAILED > HELD", which is NOT the rule). Precedence, highest first, across every code on the purchase (`refusal_reason` and `last_error_code`
alike): an explicit HELD code (the backend's `_CHECKOUT_HOLD_CODES`, `_VIC_HOLD_CODES` and `money_result_seen`) gives
"We're checking with the store — don't try again" (in `placing` too, where polling goes on): if anything says money
may have moved, the page never says "no order was sent"; then an explicit FAILED code (terminal, nothing was
submitted: `checkout_relay_refused`, `checkout_setup_unrecognised`, `checkout_confirm_refused`, ...) gives "no order
was sent to the store"; then the other named lists (declined, approval
timed out, card, price, the rail's refusals `checkout_currency_unsupported` / `checkout_ceiling_*`, ...); then a
hold-shaped heuristic for new codes; then, for a code nothing above recognises, the checking wording from `placing` on
and in final states (before `placing` it changes nothing: the buyer's step stays); then, with no code, neutral generic
wording. Explicit lists always beat the heuristic. A PARKED
code (`checkout_step_disabled`, `checkout_schema_incomplete`) on a purchase that is not final shows "Getting things
ready…" while polling goes on. Pre-store terminal failures whose names look like holds (`binding_answer_unrecognised`,
`approval_answer_unrecognised`, `token_answer_unrecognised`, `token_mismatch`, `vic_quote_unrecognised`,
`vic_quote_currency_mismatch`, `vic_order_unresolved`) are on the FAILED list. So are the Mastercard Agent Pay failures,
all written before the checkout's confirm: `mc_picker_mismatch`, `mc_approval_mismatch`, `mc_token_unreadable`,
`mc_invalid_payment_method` and `mc_dtvc_charge_refused` read "Your Mastercard couldn't be used", `mc_checkout_disabled`
reads "Mastercard isn't available right now", and `token_currency_unmeasured` reads "This card can't pay in this
currency", each with "No order was placed". Three more are written before the confirm: `checkout_live_proof_refused` (the
final check on the store's checkout refused it, and the cancel was definite) reads "We stopped before ordering",
`guest_cart_unavailable` reads "The store's cart couldn't be set up" and offers no retry (a cart may be left at the
store), and `guest_cart_relay_required` reads "This item can't be bought here right now". `operator_confirmed_not_charged` (an operator ended a held checkout after checking the provider's side: no order,
no charge) is FAILED with its own wording, "This purchase didn't go through and you weren't charged. You can start
again from the chat.": the only code whose wording says the buyer was not charged, and only when no other code on the purchase is held or
even hold-shaped (otherwise the checking wording); HELD still beats it. An operator resolution usually lands long after
the link's 30-minute lifetime, so the buyer learns the outcome through the fresh link a `get_order` in the chat
returns. `checkout_payment_reached_declined` (the provider answered payment-reached with `success` exactly false and no
order id) is HELD like the other payment-reached codes: the checking wording until a human closes it.
`operator_confirmed_declined` (an operator closed that hold after the provider confirmed the decline IN WRITING: no
authorization approved or captured, no order at the merchant; the backend's `close-declined`) is FAILED with its own
wording, "Your payment was declined" / "The payment was declined, so the order wasn't placed and you weren't charged.
You can start again from the chat.", under the same rule as `operator_confirmed_not_charged`: only when no other code
on the purchase is held or hold-shaped (otherwise the checking wording). These two operator codes are the only ones
whose wording says the buyer was not charged. `checkout_payment_declined` (the same
answer of the provider, ended by the system itself: the backend's `A2A_RAIL_DECLINED_ENDS_ENABLED`) reads "Your payment
didn't go through" / "The store didn't accept the payment, so no order was placed. You can start again from the chat, with
this card or another one.": no person checked it, so it does not say that the buyer was not charged. A gateway without this
code shows the checking wording, so this one is released before the backend's switch goes on. `operator_confirmed_refunded` (an operator ended an order that was paid,
then held on its item price, after the store confirmed IN WRITING that it was cancelled or refunded in full; the
backend's `finish-refunded`) is FAILED with its own wording, "The store cancelled or refunded this order" / "The store
confirmed that it cancelled this order or refunded it in full. A refund can take a few days to show on your card. Go
back to the chat for other options.", and offers no retry. The buyer paid, so it beats every other FAILED code, and
never says "not charged" or that nothing was ordered; HELD and hold-shaped codes still beat it. A completed purchase always carries its
verified final total; only two disagreeing (or a non-ISO, e.g. lower-case,)
currencies hide it ("see your email receipt").

**The Reap rail's codes** (pivota-backend `services/reap_agentic_purchase.py`, enumerated from its code, not from
memory):

- HELD (the checking wording, in every state, never "no order was sent"): `checkout_unresolvable` (the head of
  `checkout_unresolvable:<n>:<why>`, including `:operator_found_completed`), `checkout_dispatch_unresolved`,
  `checkout_created_hosted_url_refused`. `checkout_read_permanent:<n>:<why>` (one permanent-shaped read failure, below
  the backend's limit of 3, after which it is `checkout_unresolvable`) is HELD from `placing` on and in final states;
  before placing it keeps the buyer's step, as the UCP lane keeps the hosted page for it. The hold shape also matches
  `unresolvab`.
- UNRECOGNISED (the rule is rail-neutral, the same on every rail): ONLY in `placing` (and the states after it that are
  not final) and on a `failed` row does a code the gateway does not recognise (on no list and not of the hold shape)
  read as a hold, with the checking wording and no retry; an unlisted `reap_*` code (`reap_status_500`, ...) is one case
  of it. On a `refused` or `expired` row it reads the state's own words (an unlisted `reap_*` or hold-shaped code too),
  because every backend write site of those states is before any money step ("Final states" below). Before placing it
  changes nothing. A code on any list keeps its own wording.
- PROGRESS (`REAP_PROGRESS_CODES`, the state's own wording, never the checking copy; a HELD code beside one still wins):
  `reap_status_503`, `checkout_read_failed`, `transport_error` (`transport_error:<Type>`). Each is written only by a READ
  (the checkout poll's GET) or by a quote / enrollment call, which moves no money; the checkout create never writes
  them (pivota-backend 0b2749d28; the sources are in `src/agenpas/view.js`). `checkout_read_recovered` is NOT on the
  list: it is also written on a row whose create answer was lost and that an operator attached. So
  `checkout_read_recovered`, and `poller_advance_raised:<Type>` (which can follow a raised checkout create), now read
  "We're checking with the store" in `placing` (the unrecognised rule above), no longer the placing screen.
- FAILED ("no order was sent"), ONLY the codes written before any Reap checkout exists: `enrollment_no_hosted_action`,
  `enrollment_id_conflict`, `enrollment_row_unreadable`, `enrollment_not_activatable`, `enrollment_dead`,
  `enrollment_create_failed`, `enrollment_read_failed`, `no_active_enrollment`, `enrollment_not_active` (Reap's
  `ENROLLMENT_NOT_ACTIVE` refusal of the checkout create, which creates nothing), `quote_id_missing`.
  `enrollment_dead` alone (Reap read the buyer's pending enrollment as dead: the card page expired unused, or the
  enrollment failed) has its own words: "The card step ended. No card was added before the card step ended, so no
  order was sent to the store. You can start again from the chat." Beside any other FAILED code it reads as above.
- Post-checkout, the state's generic wording (never "no order was sent", never the card wording, and they keep a FAILED
  code beside them from saying it either): `checkout_failed`, `checkout_expired`, `checkout_id_missing`,
  `partner_id_malformed`. `approval_window_lapsed` is "The approval didn't go through in time, so the order wasn't
  placed. You can start again from the chat." (it does not claim the buyer failed to approve: the backend's code is a
  best reading), and it also keeps FAILED away.
- `buyer_email_missing` (resolving -> failed): "some details were missing".
- The codes the Reap worker releases on a live row before placing (`enrollment_settling`, `enrollment_pending`,
  `quote_expired`, `checkout_quote_replayed`, transport codes, ...) leave the buyer's step alone; on a `failed` row, a
  code the gateway does not recognise gets the checking wording (no retry, never "no order was sent"); on a `refused`
  or `expired` row, the state's own words; a known code keeps its own wording (the lists above).
- Refusals (`refused`, every one before the checkout create's dispatch): the item, cart-link and quote refusals
  (`merchant_not_completable`, `cart_link_rejected`, `card_payment_unavailable`, `quote_unfulfillable`,
  `variant_unavailable`, `no_shipping_option`, `price_unverifiable`, `preflight_refused`, `cart_link_disabled`,
  `cart_link_invalid`, `unverified_single_variant`, `duplicate_idempotency_key`, and the client's resolution reasons,
  including the `search:`, `details:`, `options:`, `variant:` compounds): "The store couldn't take this purchase as it
  was asked for, so nothing was ordered or charged." The discount-code refusals (`invalid_offer_code`,
  `offer_code_malformed`, `offer_code_rejected`): "The discount code wasn't accepted, so the purchase wasn't started
  and nothing was charged." `attempts_exhausted` and `contact_reentry_lapsed` (failed / expired; both SQL statements
  require no dispatch key): "It couldn't be completed, so nothing was ordered or charged." The sweep's
  `hosted_url_expired` (no checkout id, no dispatch key): "It wasn't completed in time, so nothing was ordered or
  charged."
- `manual_provider_expired` / `manual_provider_failed` (an operator closed a row whose checkout EXISTED, from a
  `checkout_unresolvable:` hold) read "checking" in every final state: the buyer hears the outcome from the chat.
- OPERATOR FOLLOW-UP. A terminal row whose page reads "We're checking with the store" is NOT settled for the buyer:
  the page tells them the outcome will be confirmed in the chat and stops polling. That is now ONLY a `failed` row with
  a HELD, hold-shaped or unrecognised code, and any final row with an explicit HELD or `manual_provider_*` code. An
  operator must follow up on every such row, establish the outcome with the payment partner and the store, and confirm
  it to the buyer, exactly as `checkout_unresolvable` already requires. Ops: these rows land with you. `refused` and
  `expired` rows with other codes do not.

**Final states** (verified from the backend source, read only: both rails at pivota-backend ec53ab7f6;
`tests/agenpas_terminal_codes_parity.node.test.cjs` holds every code in a MIRROR of those write sites,
`tests/fixtures/agenpas_backend_final_codes.backend.json`, generated by `scripts/agenpas/extract_backend_final_codes.py`
from the backend source at the pinned commit (read only). A new backend code fails the test only once the mirror is
regenerated, so regenerate it on every re-pin: `python3 -I scripts/agenpas/extract_backend_final_codes.py --repo
<pivota-backend checkout> --sha <sha> > tests/fixtures/agenpas_backend_final_codes.backend.json` (with `--contract <path>`
it also merges a contract file of final codes, if the backend ever ships one). Its `dynamic` list names the write sites
whose codes are built at run time):

- A2A `refused` / `expired` come only from `opened`, `needs_payment_method`, `quoting` or `awaiting_authorization`
  (db/a2a_rail_ledger.py `ALLOWED_TRANSITIONS`: `paying` permits only `completed` / `failed`, "no expiry, no refusal
  after the fact"); the expiry sweep (`_EXPIRE_SQL`) never touches `paying`, a row with a pending write, or one with
  `money_result_seen`. The confirm goes out only in `paying`.
- `rp_` rail `refused` comes only from `resolving` / `quoting` (db/reap_agentic_ledger.py `ALLOWED_TRANSITIONS`), and every
  `quoting -> refused` write in services/reap_agentic_purchase.py is before `begin_dispatch` (the checkout create).
- `rp_` rail `expired`: the sweep (`_EXPIRE_OVERDUE_SQL`) requires no checkout id and no dispatch key; the contact re-entry
  sweep only from `needs_enrollment`; two cases come after a checkout exists, both on the partner's own word that it
  EXPIRED (the buyer never approved; `processing` cannot expire): the poll's `checkout_expired` (a known code, the
  state's generic wording, never "nothing was ordered") and the operator's `manual_provider_expired` (reads "checking").
- A2A `checkout_setup_incomplete` / `checkout_setup_unrecognised` (failed): "... so we did not ask for the order to be placed." The card
  values had gone to the rail's checkout, our confirm had not. Beside any other FAILED code: "no order was sent", as before.

The new A2A codes: `shipping_address_expired` ("The shipping address wasn't given in time, so nothing was ordered or
charged."), `card_consent_expired` ("The terms weren't accepted in time, so nothing was ordered."), `shipping_address_not_collected` (opened -> expired when capture was turned off while the row waited, and the address
POST's 409: "We can't take the shipping address here any more, so nothing was ordered or charged."), `stale` (the expiry sweep: "nothing was ordered", and nothing about a charge: it also ends a purchase whose token was already issued), `buyer_email_required`,
`contact_purged`, `token_payer_missing`, `shipping_market_mismatch` ("Some details were missing"), `checkout_ceiling_unconfigured` ("Our payment partner couldn't take this purchase"), `buyer_approval_missing` / `token_id_unstorable`
(a token minted with no buyer approval step: "Our payment partner couldn't take this purchase"), `attempts_exhausted`,
`approval_consent_missing` (the approval's terms were never accepted; no token was asked for), the pre-store failures `binding_page_invalid`, `approval_page_invalid`, `vic_page_missing`, `vic_page_invalid`,
`vic_amount_invalid`, `vic_quote_invalid`, `vic_order_refused:*`, `vic_quote_refused:*`, `reconcile_exhausted`, `binding_not_started` ("no order
was sent"), `card_binding_failed` ("Your card wasn't added": a different card, or another browser), `card_page_expired` ("Your card wasn't added": the card page's time ran out), the dead-card statuses `card_binding_disabled|expired` ("Your card couldn't be used"), and
`vic_checkout_failed` (the rail answered "failed" in `paying`: the generic wording, never "no order was sent").
On the `rp_` rail: `pilot_scope_invalid` / `pilot_scope_refused` (a `_row_scope` refusal before the checkout create:
"This item can't be bought here right now"), `resolve_failed`, `cart_link_quote_unbuildable`, and, read only on a
refused row, `invalid_request`, `preflight_interrupted`, `unverified` (the refused-before-order wording); `quote_failed`
("no order was sent"); `checkout_create_failed` (the generic wording, never "no order was sent").

The page is one dark panel and one sheet (stacked on a phone, side by side from 900 px). The panel shows the store,
ONE amount, and the item (product, variant, quantity, and the unit price when the quantity is above one). The amount
always says what it is:

- Before the backend has a quoted total it is the item price only, labelled "Item price" ("Price for N items" above
  one), with "Shipping and tax are not in this price." under it ("Shipping and tax are not included." on an
  approval step that has no quoted total, where "before you approve" would be wrong). It is never called a total,
  and on a phone the short summary above the step keeps both the label and that line.
- **The buyer's action comes first** (owner, 2026-12-23). On a phone the order's panel is full only where the buyer decides on the
  amount (approve, choose a card, Shop Pay's review), while it is confirmed or placed, and once it was charged. On the
  address, card and Shop sign-in steps, while a secure page is open, and on a stopped or held purchase it is a short
  summary (`summary-line`): the store, the item and the amount with its label. What the buyer can do while waiting is in the bar.
- Once quoted it is the quoted total, said once in the panel (owner, 2026-12-24): "You'll approve up to" ("You approved up
  to" while the order is placed) is the label right above the number, and the items, shipping and tax are listed beside
  each other (no sum is implied). In a phone's short summary the label and the amount share one line under the item.
- A placed order shows "Total charged" when the total could be read.
- A purchase that stopped, and a HELD one ("We're checking with the store", final or not), keeps its amount, dimmed,
  with no "you'll approve" line and no added claim. An amount there is labelled "Maximum" (one we built from
  allowances) or "Amount" (one we can't name): the buyer may never have approved it, and nothing says it was charged.

Under a buyer step (the card step once there is a maximum, the address terms and form, confirming the total, the approval step) one line:
"This is the most you're approving, including an allowance for shipping and tax. The store's final total may be lower."
once there is a maximum (no line when the amount can't be named); before that, "You'll see the most you're approving
before you approve." (the page then shows the item price only, so it promises no ceiling); an approval
step with no quoted total says neither. A dead end ("We can't take your address here any more"), a "Checking the
terms…" card and every result screen carry no such line.

`amounts.ceiling` in the API view decides these words: `allowance` (the backend's `totals.ceiling_source` is exactly
`allowance_v1`), `quote` (the Reap rail with no `ceiling_source`, and nothing in the body that says the A2A rail), else
`unknown`. Only `quote` reads the words for a store's own total, which the Reap rail keeps unchanged: "Quoted total", "The
final total can't be more than the amount you approve.", "You'll see the full total before you approve.", "Shipping and
tax are added before you approve.", and "AgenPaz's Terms of Service" / "Privacy Policy" at the consent (owner, 2026-12-18; the links are unchanged). A value the page
does not know never reads them.

The ceiling line is the page's wording for the amount the approval is bound to; this page enforces nothing. Where the
ceiling is enforced depends on the rail. On the Reap rail it rests on the payment partner's own cap: the backend's
own comparison of the charged total with the quoted one runs after the charge there (`charged_total_differs`,
pivota-backend `services/reap_agentic_purchase.py`), so it reports a difference and does not prevent one.

The checkout header uses same-origin light and dark logo artwork and the bundled Hanken Grotesk font.

### How soon the page reads again

A buyer who is looking at the page waits out every second between two reads. Each wait counts from the answer before it:

| When | Wait |
|---|---|
| The first 20 s after something happened: the page was opened or come back to, the buyer pressed something, the secure window closed, the purchase moved to another step | 1 s |
| Until 3 minutes after it, and while a secure window this page opened is open (10 minutes at most) | 2 s |
| Then, and always in a tab that nobody sees (unless it is behind a window it opened) | the backend's `poll_after_seconds`, 2..15 s |

It reads at once when the buyer comes back to the tab, closes the secure window or agrees to the terms, or as soon as a
second has passed since the last answer. A read that gets no answer in 10 s is given up and asked again; one that was still
out when the buyer comes back, after 3 s. One lost read says nothing; the second in a row shows "Reconnecting…" (before the first
answer: "We can't load your purchase right now"), and coming back to the page starts that count again. Rules that count reads
which contradict what the buyer just did (the terms offered again, the address form shown again) also need 15 s of them.

No read overlaps a press (the terms, a card, the address). One that was under way when the buyer pressed is given up, because it may
have seen the purchase from before and would undo on the page what the press's own answer says; the next one goes when the
press is answered. A press that gets no answer in 20 s is given up too: the page says that it did not work, the buyer can press
again, and the reads go on and show whether it counted after all.

**Back from the secure page.** The purchase hears of the new card or the approval a few seconds after the buyer has finished
there. For 15 s after they come back, close the window or press "I've finished — check now", the page says "Checking your
approval…" ("Checking your card…", "Checking with your bank…"); then "Waiting for your approval…" again, for a buyer who came
back without finishing. An approval is checked until 40 s after its page was opened as well: a Mastercard's is first asked for
after 30 s. All of it is said in the bar, above "Open the secure page again" and "I've finished — check now": on a phone nothing
behind the bar is seen without scrolling. Where the secure page is another tab, this one can't tell from where the buyer comes
back, so it is a check each time; a window this page opened and that is gone is checked once. On a phone the secure page often
takes this page's place, and coming back loads it afresh: the tab's `sessionStorage` then says which secure page the buyer was
sent to (its step, a check number and when, never its address), and the page waits for that one instead of offering its button
as if nothing had been done. Another secure page than that one is offered by its button, as ever.

**When the card is declined there.** The purchase is never told: the payment partner goes on answering "not yet" until the
approval page's time is over, 15 minutes (staging, 2026-12-24). So the approval step says it all the while the secure page is open
or was, in the bar: "If the secure page said your card was declined, wait a few minutes, then open it again." With less than 5
minutes left of that page's time, or of this page's own link, it no longer asks them to wait. Why wait: on that day all three approvals were declined that
came within about a minute after one with the same card and amount; two of them were tried again after 3.5 and 5.5 minutes, on
the same page loaded anew, and passed. The words are true for a buyer who approved as well: this page can't tell the two apart.
On a wide screen "Open the secure page again" opens an approval page again at the first press, in a window of its own: the open
one may show the decline. The old window is closed. A double press is one press,
and a page that is still loading is left to load, for 10 s. Nobody approves twice that way: once approved, the partner's link is
spent. The card can't be changed on this step (an approval is asked for with one card), so the page does not offer it.

**Add card again.** The card page may tell the buyer that their card was not added while the purchase goes on hearing "not yet",
for good: a Visa whose passkey check fails stays PENDING at the payment partner (staging, 2026-12-25: 28 minutes, until the
purchase's own time was over). While the backend allows it, the view of the card step carries
`card_page_again: {number, again: "yes" | "asked" | "no"}` (how many more pages were opened, and whether the buyer may ask for the
next; pivota-backend docs/agent_purchases_routes.md). The bar then also says "If the secure page said your card wasn't added,
close it. You can try again here in a moment." For 30 s after the buyer's first return the page says "Checking your card…"
(an added card is heard of within about 10 s, and nobody who finished is to do it twice). Then the bar has one button, "Add card
again", and says "Your card hasn't come through yet. If it wasn't added, add it again." A further return is a check of 15 s first, without the button: they may
have finished only now. The press closes the page that is over,
opens an empty window ahead (a computer) and sends the POST above; the window takes the next page as soon as a read brings
it, never the one that is over. While the next page is asked for, the view has no address at all. The step is then "Your card
wasn't added", as after a card the partner did report. A card that comes in after all is used, whichever page is open; only a
buyer who approved with a card still to be added pays with the open page's own. After two more pages (`"no"`): "Your card hasn't come through, and you
haven't been charged. Go back to the chat to start again." A purchase whose time ends there is `card_page_expired`: "Your card
wasn't added", never "The approval timed out".

**Too late to start the approval.** A Mastercard's approval has to be started within 9 minutes, and the purchase waits 15, for a
buyer who started in time; any purchase ends up to a minute after its time. Until then the backend sends no page and says so
(`detail.approval_link_closed`, with the purchase's end; the view's `approval_closed`). The step then says: "It's too late to start
this approval", and a line for each buyer it may be: "Already approved? Stay here: this page updates on its own.", "Still approving
on the secure page? Finish there.", "Not approved, or was your card declined? Go back to the chat after 10:47 PM and ask to buy it
again. Nothing has been charged." The time is the first full minute that is at least a minute after the end: the chat can start the
item again only once this purchase has ended. A link's preview shows the general card then. An older backend does not say it, and
the step then says "Getting the secure page ready…", as before.

These are reads of our own backend only: they never make the backend ask the payment partner sooner. How soon the purchase
itself moves is the backend's pace (pivota-backend docs/agent_purchases_routes.md, "How soon an A2A purchase moves").

## Card choice

The rule (11-26): the buyer confirms the card on OUR page before any token is asked for, because the payment
partner cannot void a token. The backend (pivota-backend docs/agent_purchases_routes.md, "card-choice") parks a
locked A2A purchase in `locking` with a top-level `card_choice = {confirmed, expires_at, cards: [{handle, network,
last4, added_at, selected}]}`: the buyer's ACTIVE cards, newest first, the newest (or the card the purchase already
named) selected. Only display attributes and a per-purchase handle reach the gateway, never the partner's card id.

**The view** (`view.js`, `cardChoiceFor`): with `AGENPAS_CARD_PICKER_ENABLED` on, a `locking` purchase on the A2A
rail, not held, whose `card_choice` checks out (1..10 cards, each handle 24 hex and unique, each with four digits,
exactly one selected, an unconfirmed choice's deadline still ahead) is the `choose_card` screen, and the view carries
`card_choice = {confirmed, cards: [{handle, label, last4, added_on, selected}]}` (the network as a label from the fixed
list, else "Card"; `added_on` a real date or null). Anything else: no member, and the screen is the `locking` one
as before; a `card_choice` the backend sent that does not check out is "not available right now", never a
spinner until its deadline. **The approval terms come first**: the backend takes the card only after the buyer accepted the approval
step's terms, so an unaccepted step marks the choice `consent_pending` and the screen offers the terms (Approve
appears once they are accepted); when they cannot be offered here (the consent flag off, an incomplete or unavailable
block, no block), the step is "not available right now", never an Approve the backend would refuse.

**The page**: "Approve your purchase", the card it will pay with ("Visa ending 4242 · Added Nov 20") and, with more
than one card, **Change**, which opens the list ("Choose a card", one radio per card, "Use this card"; no Cancel: the
card in use is already picked). The list starts at the top of the screen and has the step to itself; on a phone the order's
panel gives way to it too, and both are back with the card (owner, 2026-12-23). The buyer's pick stays in memory only. While the approval terms are still to accept, the screen shows the card (with
Change), the terms and ONE button, **"Agree and approve $X"** ("Agree and add card" for a new card): the
tap records the terms and then posts the card (and, on desktop, opens the approval popup inside that same tap). If the
terms are not recorded, no card is sent and that popup is closed (staging run-through 11-27: "Agree and continue" then
Approve was one tap too many). **Approve** posts the card; the page then shows the card and "Getting the secure page
ready…" while the backend asks for the token. On desktop, Approve also opens the popup inside that tap ("Getting the
secure page ready…") and the approval page is loaded into it as soon as a read carries it: no second tap (staging
run-through 11-27). Only from the buyer's own tap on this page (memory only), once, given up after 3 minutes or as soon
as the purchase goes anywhere but towards its approval (a refused choice, "not available", an ended purchase, embed mode:
the popup is closed). On mobile and in webviews, or when the popup is blocked, the approval screen's button reads
"Continue to the secure page" (the card is already confirmed; the button only opens the partner's page). A
`card_choice_stale` answer is retried with the same card, three times, after 0.7, 1 and 1.5 s (most often the backend's worker
held the purchase for a moment); then "Your saved cards changed. Check the card, then approve again."

**The button is on the first screen.** On a phone every step's one main button (the address form's Continue, the card list's
Use this card, Shop Pay's sign-in and Pay too), with the terms agreed to by pressing it, is held
at the bottom of the screen (`.dock` in `app.css`); the page keeps its height free at the end (`--dock`, set by `fitDock`).
The spacing above it is not reduced to make room: what does not fit scrolls. Not on a phone held sideways (under 480px
high), where it would cover most of the screen. In a low desktop window it is held at the bottom of its own column.
While the card row does not fit on the first screen above the bar, the bar repeats the card in one line, with its Change. The address is not
repeated: it has its own section, "Ship to", in the page (owner, 2026-12-23). Why the last press failed is said in the bar,
never in the page behind it; when that is a changed address, the page also scrolls the new address clear of the bar.
An address sent with a missing or wrong field goes to the first of them.

**Text sizes.** The total is 34px on a phone and 40px from 900px wide (28px above the address form), titles 20px and 24px,
the page's text 13 to 16px. An address field is never under 16px: an iPhone zooms the page into a smaller one.

**Buttons, fields and colours** (`app.css`). A button answers the mouse and the finger (the browser's grey flash is off, so
`:active` shows the press; an iPhone needs the page's empty `touchstart` listener for it). Not ready yet (terms not ticked) is
a quiet grey whose label still reads (`--off`, `--off-text`); pressed and waiting for the answer keeps the button's own colour
with a small spinner (`aria-busy`, set by `busy()`), so "Approving…" never looks switched off. Everything to fill in or pick has
the same edge, `--field-line`, at least 3:1 on the sheet. The page test checks these colours in both themes. An address
field loses its error as soon as it is right, and the line in the bar goes with the last one; the check before sending is the same.
The footer's sentence about entering a card is only on the steps, never on a result or a message.
The order's panel is at the top on every step, so the amount does not move from one to the next; from 900px wide it stays in the
window while a long form scrolls. With the phone's text at its largest the bar scrolls inside itself, so the terms can always be reached.

**The write** has the consent POST's cross-site checks (the exact public Origin; Sec-Fetch-Site same-origin when sent;
else 403) and goes on only when the gateway's own fresh read shows the choice with that card and its terms accepted (a
confirmed choice: only its own card again); the backend's consent check and compare-and-swap then decide. As for the
consent, a holder of the link with a script of its own (the agent holds the link too) can still send it: the backend's
checks and the passkey on the partner's page are the rest. A pick that is no longer on the list is dropped with "Your
saved cards changed", never replaced silently by another card.

**Add a new card** (the backend's migration 301): the picker's last option, which goes straight on from the list (owner,
2026-12-23): its button there, "Add a new card", posts exactly `{"new_card": true}`. While the approval terms are still to
accept they are in the list's bar with "Agree and add card" (the backend ends a purchase that has a new card and no approval
terms). When the backend offers one agreement for both steps (`consent.also: "card_binding"`, only while a card is being
chosen), the terms read "Before you add your card and approve", the consent carries `also: "card_binding"`, the backend
records both, and "Add a card" has no terms of its own; on desktop that tap opens the card page's window. A tick given
under other words does not count for these. Without the offer: the approval's terms here, the card step's there. The Reap
rail always asks twice (its rule, below). Both writes name the address drawn before the list opened; a changed one closes the list to show it. The page then
reads "Add a card", never the payment step again. With no saved card left, the button "Add card" on the step posts the same
(forwarded only while the choice is open and its terms accepted; never after a saved card was confirmed; the way back to a
saved card is the next paragraph). The backend leaves the wait for the partner's card page, so the next screen is "Add a card" (its own
terms first), then the `locking` screen while the order is locked again, then the approval on the new card. The
view carries `card_choice.new_card` while the backend has not opened the card page yet ("Getting the secure card page
ready…"). A choice that says `new_card` is never checked for the approval terms again: the backend records one only
after them, and the write's own answer carries no consent block (checked again, the page flashed "not available right
now" before the card page; staging run-through 11-27).

**One card list, approved from it** (owner, 2026-12-24; the backend's `card_networks`, behind its `AGENPAS_CARD_KIND_ENABLED`; no
switch here). The partner may have a card page of its own for one kind of card, so the kind is needed before the page opens. The view
then carries `card_networks: [{network, label}]` (only kinds with a name in the fixed list) while the buyer's next press can open the
card page: beside the card step's terms, or an open choice. "Choose a card" lists the saved cards, "Add a Visa" and "Add a Mastercard",
with the order and its total above it, and has ONE button, **"Agree and approve $X"** ("Approve $X" once the terms are accepted): the card
picked, saved or new, is approved with from there. A new one is sent as exactly `{"new_card": true, "card_network": "visa"}`. Once
it is in, the approval is a step of its own: it says "Your new card was added." and its button opens the approval page. A buyer with no saved card has the same list of the kinds alone.
When the backend sends them the choice (`card_choice.first_card: true` with no cards, behind its worker's
`AGENPAS_APPROVE_WITH_FIRST_CARD_ENABLED`), the price is locked: the address with its "Change", the most they pay and "Agree and
approve" are there, and it is their approval with the card they add next. Else they are on the card step, with "Agree and add card"
(the most they would pay is not known yet, so nothing is approved there), and the kind goes with that step's consent
(`card_network`). Only a kind this gateway's own read offers is sent on; else 409 `consent_stale` /
`card_choice_not_offered`. While the page to open takes one kind only (the backend's `card_page_network`), the step before it says "The
next page takes only a Mastercard." A browser that remembers a card is not asked. When the partner's one page takes every card the
backend sends no `card_networks`: the list has its one "Add a new card" again, and the page and both requests are what they were.

**Back to the saved cards.** The step that waits for the new card ("Add a card", in every form, and the moment before its page
is ready) ends with one small text link, **"Use a saved card"**, below its button. The view carries `can_use_saved_card: true`
only for the backend's exact `true`, on the A2A rail, on that step, never on a held purchase and never where the saved cards are
withheld (another browser's); an older backend sends none, and there is no link. No switch of its own. The press posts exactly
`{"saved_card": true}`: no card is chosen by it, so no address and no terms go with it, and it goes to the backend whatever the
gateway's read says (a second tab's repeat is answered as the first), except where the cards are withheld. Then:
- **200**: "Getting your saved cards" while the backend locks the price again, then the card list on the same purchase, with a card
  the buyer had before ticked. The card page's window is closed and an earlier pick forgotten. The total on the approval is the new one.
- **409 `purchase_busy`** (the backend's worker holds the purchase), a lost answer or a 503: the page sends the same again by
  itself, 6 times over 9 s, the first after 0.7 s; then "We couldn't do that just now. Try again.", with the link back.
- **409 `new_card_added`** (the new card was confirmed first): the step gives way to "Your new card was added", which is said beside
  the approval's button too, until the order is being placed. The usual approval step, never an error.
- **409 `card_choice_closed`**: the purchase moved on another way; the page reads it again and shows where it is.

A card added late on the partner's page is on the list (`late`, read by the view and not sent to the page) but is never ticked
by the backend, by the view or by the page: when only such cards are left, the list opens with none ticked and "Use this card"
waits for a pick. `card_choice.new_card_spent` (the purchase asked for as many new cards as it may): the list has no "Add a new
card", and the POST is refused here. When no saved card can pay any more, the backend opens the card page again and the step
says "Your saved cards can't be used here. Add a card to continue." The backend decides all of it in one write
(pivota-backend docs/agent_purchases_routes.md, "Back to the saved cards").

**How the buyer gets there.** While the backend waits on the card choice, its view is `locking` with
`next_action = {kind: "card_choice", expires_at}` and no URL (pivota-backend docs/agent_purchases_routes.md). That step
is on the AgenPas page itself, so with consent on the `start_purchase` / `get_order` answer carries the buyer's freshly
minted link as `next_action.action_url` too, exactly as for a consent-gated step (see "Agent surfaces"). A returning
buyer with a saved card has no earlier step to open the page from: without this, nothing told the agent to hand the
link over (staging run-through 11-27).

## The remembered browser

`AGENPAS_BROWSER_MEMORY_ENABLED` (here and on the backend; `src/agenpas/browserMemory.js`). The payment partner knows a buyer
per assistant, so one person with two assistants is two buyers there, and a card added through one cannot be added through
the other in the same browser. With the flag on, the card step's terms carry a short notice, "This browser will remember your
card, so it also works with your other AI assistants. Don't remember" (or "This browser remembers your card. Not you?").

- **Accepting** posts `remember: true` beside the consent. The router makes a random 32-byte value (or takes the one this
  browser has), sends the backend its SHA-256 as `browser_buyer`, and, once the backend says `browser: "linked"`, sets it as
  `__Host-agenpaz_browser` (Secure, HttpOnly, SameSite=Strict, 180 days from the last use). The backend then makes that
  purchase for the browser instead of the assistant. The value is never logged and never leaves the gateway. "Don't remember"
  and "Not you?" post `remember: false`: nothing is linked, and the cookie is cleared.
- **It never costs the buyer the step.** A purchase the backend's worker holds is tried five times over a few seconds; then, or
  when the backend does not take it, the consent is recorded without the browser, as with the flag off.
- **Who sees the cards.** The assistant holds the link too, so the link is no proof. A backend body for such a purchase names
  its browser (`browser_buyer`) beside any saved card. The router checks it for every request, after the shared read: without
  that browser's cookie the view has no card at all (`card_choice.withheld`, no `payment_card`) and a saved card cannot be
  picked: the page just asks for a card ("Add a card"), without a word about the others. This holds with the flag off. Paying needs the card's own passkey either way.
- **Finishing in another browser.** "Open in another browser" passes a hand-over in the link's fragment (`&b=`), an HMAC over
  this purchase, this link's expiry and the browser. Only a browser with the cookie is given one; the page sends it in
  `X-Agenpas-Browser`. It shows the cards for this purchase only and does not make the other browser a remembered one.
- **Limits.** One browser on one device: another device, another browser or an app that keeps its own cookies (iPhone in-app tabs)
  is another browser. The first acceptance decides for the purchase: a holder of the link who accepts before the buyer does
  decides it, as for the consent itself. Cards added outside AgenPaz and the other rails' cards are not part of it.
- **Before the flag goes on**: the privacy notice says that the browser is remembered, for how long, and how to stop it.
  **Before rolling the gateway back** to a version without this: turn the backend's flag off and let the open links lapse (at
  most 30 minutes); an older gateway shows a purchase's cards to any holder of its link.

## Ship to

With `AGENPAS_SHIP_TO_ENABLED` on, an A2A buyer sees the name and address the store's checkout would be sent before they accept
the approval's terms or approve. The backend adds a top-level `ship_to` to its internal read only (never `detail`, never an
agent's read), read from the checkout's own setup: no phone, and the email only with the flag below. The view carries it on `choose_card`, on `approve`, and on
`confirming_total` while the approval's terms are offered there. Each value is its own member and its own element, drawn as
text; a control, format (bidi, zero-width) or similar character, and one a reader cannot see (a Hangul filler, a variation
selector, the braille blank), is shown as U+FFFD, never dropped, but a joiner inside a Persian or Indic word stays; the country is a name from a fixed list (the A2A rail's markets).

No address, or one that does not check out (a required field missing, a value with no letter or digit, one over the checkout's
own limit of 256 characters, never cut, or a country off the list): the view has no approval terms, no card choice and no approval
page, and the screen is `address_unavailable` ("We can't show your shipping address right now"), polling on. The consent POST and the
card-choice POST read the same view, so they are refused too. **Some addresses the checkout would take are blocked for good**:
one whose line2, region or postal code is given and has no letter or digit ("-", "#", "."). The purchase then ends at its deadline. A choice already confirmed, or a new card already asked for, is not blocked: the
write's own answer carries no address. The Reap rail is untouched; a body whose fields disagree on the rail is not the Reap rail.

The page says that it can draw the address (`X-Agenpas-Shows: ship-to`, on each of its requests). Without that header (a page
loaded before the deploy, still open in a tab) it gets no approval to act on. And its two approval writes say WHICH address was on
the page when the buyer pressed (`X-Agenpas-Shown`): the view carries `ship_to_seal` beside the address, an HMAC (the link secret)
over the purchase id and the values as the backend sent them, and the page sends back the one it had drawn, or none. The write reads
the purchase afresh, and any difference is 409 `address_changed`: nothing is recorded or sent on, the popup the press opened is
closed, and the address is drawn. The popup loads the passkey page by itself only when that same address was on the page at
the press, or none was and none is (the flag off); otherwise it is closed and the page shows its own button. So the passkey page is never reached from
a page that did not show the address, with three limits: a partner page that was already open, or an approval button that
was already on a page, when the flag was turned on (both are past any write of ours), and a script that sends the headers itself.

The script is cached for 5 minutes (`max-age=300`) at a fixed address: for that long after a deploy, reloading the link can load the
old one, which gets no approval (it sends no header, or no seal). **Turn the flag on only when the last old instance is gone and 5
more minutes have passed.**

`token_note`: with the flag on and the backend's `token_requested` exactly true, an A2A purchase that stopped for good says "If a
one-time payment for this purchase was already set up, it was not cancelled and expires on its own." Never beside "checking".

Whoever holds the link sees the address, the agent included: the agent gave it, and its link is the buyer's.

### The email, and "Change"

`AGENPAS_DELIVERY_CHANGE_ENABLED`, here and on the backend (its docs/agent_purchases_routes.md, `POST .../ship-to`, has the rule).
An address given in a chat can be heard wrong, so the buyer sees all of it, the email too, and can correct it before they pay.

- The backend's internal read adds `ship_to_email`, `ship_to_ref` and, while the details may be changed, `can_change_ship_to`. The
  view carries `ship_to_email` beside `ship_to`, wherever that is, drawn under the name; and `ship_to_change: {country}` on the open
  card choice only. An email that cannot be drawn is no address at all: `address_unavailable`. The phone is never sent to the page.
- "Change" opens the address form's own fields, holding what the page shows. The phone is empty ("New phone (optional)"): left
  empty, the backend keeps the one it has. "Save" with nothing changed is the way back and sends nothing; so is "Back to your
  order" at the top. The country stays the purchase's own, and so do the price and the cards.
- **What the buyer saw is what they approve.** The seal covers the email too, so the consent, the card choice and the change are all
  refused (409 `address_changed`) beside other details than the page had drawn. And `ship_to_ref`, the backend's own name for the
  exact email and address of our read, goes back to it with the change and with every card choice (`handle` and `new_card`),
  **whether this flag is on or not**: the backend compares it under the purchase's lock, so nothing can change between our read and
  its write. The page is never told it, and the read cache never holds it or the email.
- A page that was loaded before the deploy draws no email. **Turn this flag on 35 minutes after the last old instance is gone** (the
  script's 5 minutes and a link's 30).

## Shipping address

The rule: the partner chat app sends the buyer's shipping address; when it does not, AgenPaz asks for it.

**The request** (one adapter, `src/agenpas/shippingAddress.js`, owns every backend name): in a state before placing,
the unified view carries `next_action: {kind: "shipping_address", fields_missing: [...], expires_at, prefill?}` with no
URL, or the state is `needs_shipping_address` (then every field is asked for). The page shows only the fields in
`fields_missing`, prefilled from `prefill` when the view carries one. A hold beats it: a held purchase never shows the
form.

**The fields** (the backend door's names, used as-is by the page and the gateway): `email`, `firstName`, `lastName`,
`phone`, `addressLine1`, `addressLine2` (optional), `city`, `region`, `postalCode`, `country`. The payment partner asks
for neither a state nor a ZIP; the store's own checkout asks if it needs one. So a form that asks for the address's
first line also offers the state and the ZIP when the backend does NOT list them, labelled "(optional)" and not
`aria-required`. A field the backend lists stays required, whatever it is: the form never calls optional what the
backend will refuse without. `country` is a one-option select of the one country the backend names for the purchase
(`next_action.country`, the purchase's own market; absent or unknown reads as the US), with that country's region and
postcode labels (State / ZIP code in the US, Area / Postal code in Hong Kong, ...). The
state and the ZIP are free text, sent as the buyer wrote them: no format of ours (which fields a store needs, and in
what format, is its platform's to say in its checkout; Visa validates what it is sent). The inputs carry the shipping autocomplete tokens (`shipping given-name`, `shipping family-name`,
`shipping address-line1/2`, `shipping address-level2/1`, `shipping postal-code`, `shipping country`, `shipping tel`,
`email`) and `inputmode` for the phone (none for the ZIP: a postcode can carry letters). There is still NO card field anywhere.

**The write.** The page posts the fields to `POST /agenpas/api/p/:id/shipping-address`. The gateway:

- admits only that one POST on the AgenPaz host (the front guard, raw path), and only while collection is on;
- reads the body itself, at most 4 KB, JSON only, ahead of the app's 10 MB parser;
- needs the link token in `X-Agenpas-Link` (never a cookie, so no cross-site form can send it);
- limits 5 writes a minute per link, on top of the per-IP bucket;
- validates: the request's required fields, at most 200 characters, no control characters, an email shape, an
  E.164-ish phone read in the purchase's country (a number without `+` gets its calling code, a leading trunk 0
  dropped where the country dials one: `+1` for a 10-digit US or Canadian number, `010-1234-5678` in Korea is
  `+821012345678`); exactly the country the backend names; the state and the ZIP only by the length (the
  backend's caps: 100 and 32 characters) and control-character rules (required only when the request lists them; a request that names no fields asks for
  everything but these two);
- forwards the normalised address server-to-server to the backend's
  `POST /agent/internal/commerce/purchases/{id}/shipping-address` (same `X-Internal-Key` / `X-Agenpas-Agent-Id` as
  the read), and answers the view the backend returns, so the page moves on to adding a card or approving.

The backend validates again: its 422 `field_errors` become inline messages; its 409 (the address is set already, or
the state moved on) becomes "We already have your address". The same address sent again is the backend's to accept.

**Consent first** (A2A only; the owner's decision of 11-20). With the backend's `AGENPAS_CONSENT_GATE` on, the form is a
consent-gated step like the card and approval pages (step `shipping_address`, approval epoch 0, one consent per
purchase). Until the buyer accepts, the backend withholds the field list: `next_action` = `detail.buyer_step` =
`{kind: "shipping_address", consent_required: true, expires_at}` with no `fields_missing`, and the internal read's
`consent` block is offered for step `shipping_address`. The gateway then:

- shows no form (no `address_request` in the view), even if the body listed fields, until the block says
  `shipping_address` is satisfied;
- with `AGENPAS_CONSENT_ENABLED` on and a complete offer: the address screen ("Where should we send it?") with the
  terms ("Before you give your shipping address, read the terms … and the privacy notice …"), the checkbox
  and "Agree and continue" (the same consent UI, dwell and POST as the other steps; the POST accepts
  `step: "shipping_address"`); once recorded the page reads again and the form appears;
- with the gateway flag off (or an incomplete offer): "This step isn't available right now", never a dead form;
- with `AGENPAS_COLLECT_SHIPPING` off: "Go back to the chat to add your address", as before;
- refuses the address POST itself with 409 `consent_required` while its own read says the step's consent is pending
  (the address is not forwarded), and maps the backend's 409 `consent_required` (the app's error envelope,
  `detail.error`) to the same answer.

On a 409 `consent_required` the page goes back to the terms (it reads again) and says "Please accept the terms
first. What you typed is kept, and the form comes back after you agree."; until the buyer accepts them again on the
page the form is never drawn (a waiting card instead, even if a read shows the form), and what they typed stays in
memory and fills the form again after they agree. A second `consent_required` after a fresh acceptance, any other 409
(`address_not_taken`), or a second `address_not_requested` closes the step: "We can't take your address here any more.
Go back to the chat." (the page reads the purchase again; no retry, no generic error). Sent back to the terms but
three reads in a row and 15 s still show the form without them (the backend's read and write disagree): closed the same way,
never an endless wait. A read that shows a new form (after one without it) starts the `address_not_requested` count
again. The address POST always reads
the purchase FRESH (never the 1 s cache), and forwards the address only when that read shows the form (the `rp_` rail
never shows one, whatever a body carries). A consent recorded on one instance drops that instance's cache; a read
another instance cached up to 1 s earlier can still show the terms once, and the page then shows "Thanks. Getting the
address form ready…" for an accepted offer (it re-offers only after three such reads and 15 s); typed values survive either
way. With the backend's gate off, the form
comes at once, exactly as before. Agent surfaces: a gated `shipping_address` `next_action` is treated like the other
gated steps (`agenpas_url`, also as `next_action.action_url` while consent is on).

**PII.** The address goes to the backend and nowhere else. No log line, error message or refusal carries any of it:
field errors are codes (`required`, `invalid_phone`, ...), refusal logs carry a reason only, and the page keeps
what the buyer typed in memory only (never in storage).

## Terms and privacy consent

Reap's production rule: the buyer sees Pivota's Terms of Service AND Privacy Policy, and accepts them, before a card is
stored and again before every approval, and the acceptance is recorded in our system. AgenPaz takes it, for both
rails, behind `AGENPAS_CONSENT_ENABLED` (off). The backend decides whether a step needs it, which versions are current,
and records it (pivota-backend `AGENPAS_CONSENT_GATE`, its own dial).

**The gate.** A card (`card_binding`) or approval step is GATED when the purchase is on the Reap rail (`rail: reap`, or
an `rp_` id anywhere in the body or the link: always, whatever the flags, R3-4), or when the body says consent is
required (`next_action.consent_required` / `detail.buyer_step.consent_required`, or `consent.required`). A gated step's
hosted page reaches the page ONLY when the backend's consent block says THAT step is satisfied; until then no hosted URL
is passed on, even one the body carried. So a Reap body with no consent block is "This step isn't available right
now", and with the backend's gate on but the gateway flag off, the page says the same: never a dead approve screen.
The bank check (`authenticate`, in `placing`) is never gated. A held purchase, and one paused for contact details,
offer no consent.

**The offer.** With the flag on, a gated, unsatisfied step whose consent block is complete (`required`, `available`,
the step of the current state, both links https on `AGENPAS_LEGAL_HOSTS`, both versions at most 32 printable
characters, and an `offer: {id, issued_at}`) shows, before any hosted button: "Before you add your card / approve,
read the terms and the privacy notice" (both links open in a new tab, `rel="noopener noreferrer"`, each
on the exact version the acceptance records; the sentence shows no version labels), an
UNCHECKED checkbox "I agree to the terms and the privacy notice", and "Agree and continue", disabled until the
box is ticked and for a dwell after the offer is first shown: the backend's `min_dwell_seconds` plus 1 s when the
consent block (or its offer) states it, else 4 s (the backend's default is 3 s). The approval's
consent may be taken while the total is confirmed (`locking`) or on the approval screen. The view's `consent` member
carries the step, the two links, the two versions (the same read's values the POST records) and the offer, nothing
else (never the flags or a record). New versions are a new offer (tick cleared, dwell restarted). The page keeps
the FIRST offer it showed for a step (a new one per read would never age past the dwell) for up to 25 minutes measured on
its own clock from when it first saw the offer (never from `issued_at`, so a phone clock that is off does not matter);
then it takes the newest offer, clears the tick, restarts the dwell and redraws. It otherwise re-renders only when
something other than the offer changes, so a tick or focus is never dropped by a poll.

**The card page after its terms (2026-12-07).** On "Add a card", the desktop "Agree and continue" tap also opens the
payment partner's popup ("Getting the secure page ready…"), and the card page is loaded into it as soon as a read
carries it: no "Add card" tap. It is given up exactly as the approval popup is: closed if the terms are not
recorded, the purchase leaves "Add a card" or ends, the page is to be framed (embed mode), or 3 minutes pass without
it; a page that comes later is offered by its button. Mobile, webviews and a blocked popup keep "Add card".
"Open the secure page again" (and any hosted button) never loads a card page again while this page knows its popup to be open
(a reload forgets it): the partner's card session is single-use per buyer (a second load answers "session already used"). It
brings that popup in front of our page, where the browser opened it from our frame ("Hosted pages cannot be framed"). An approval page is opened again
("When the card is declined there"), and a session re-issued with a new URL (an expired one) gets a window of its own. If the
terms are shown again while a partner page is open, the tap opens nothing, so a refusal never closes the buyer's page.

**The POST.** `POST /agenpas/api/p/:id/consent`, link token in `X-Agenpas-Link`, body exactly
`{step, offer_id, issued_at}` (and, for a new card, `also`, refused 409 `consent_stale` unless the gateway's own read offers
it) (strict JSON, at most 1 kB, parsed by the route itself: the app's global JSON parser
skips the AgenPaz host whenever AgenPaz is on, consent or not: so with AgenPaz on, a GET to an AgenPaz path that
carries a malformed `application/json` body is served normally there, where before this change the global parser
answered 400 `Invalid JSON`; nothing else on the host changes). Checked in this order: the per-IP bucket; the exact `Origin` (= `AGENPAS_PUBLIC_BASE_URL`) and
`Sec-Fetch-Site`, which refuses only when it is SENT and is not `same-origin` (older Safari / iOS 15 send none; the
exact Origin, the JSON content type, the link header and the refused preflight remain) (else 403 `forbidden`); `Content-Type: application/json` (else 415); the link (404 /
410 / 503 as for the read); its own per-link bucket (429); the body (400, or 413 over 1 kB). Then the gateway's OWN latest
read (the same 1 s single-flight cache the page's poll fills): the step must be the one that read offers now, or 409
`consent_stale`; the versions sent to the backend are that read's, never the browser's. Answers: 200
`{recorded: true}` (the read cache entry is dropped, so the next poll sees the hosted page), 409 `consent_stale` and
400 `consent_refused` (the page takes the newest offer, clears the tick, restarts the dwell and asks to read again), 409
`consent_too_soon` (the backend's dwell has not passed: the page keeps the tick and lets the buyer press again after the
dwell), 503 `unavailable`, 429 `rate_limited` (the page keeps the tick and lets the buyer retry after the wait). A 404
from a guard in front of the route (plain text with `X-Agenpas-Guard`, e.g. the flag switched off) is "not available
right now" and the link token is kept; only the API's own JSON `link_invalid` ends the link.

**What is recorded, and what it proves.** The backend records "accepted on Pivota's page by the link holder"
(`evidence = link_holder_on_pivota_page`). Plainly: the agent that was handed the link holds it too, and the Origin,
Sec-Fetch-Site and dwell checks stop only naive automation, not an agent that drives a real browser. Whether that
suffices is a question for Reap.

**Agent surfaces.** With consent on, a `start_purchase` / `get_order` answer whose `next_action` is gated
(`consent_required: true`, no URL), or is the A2A card choice (`kind: "card_choice"`, no URL), also carries the freshly minted link as `next_action.action_url`, with `expires_at`
the earlier of the step's deadline and the link's; their descriptions gain one sentence saying so (only while a rail is
served; it also says that a gated answer with neither link means "not available yet, poll again", which is what a
gated answer on a rail not in `AGENPAS_RAILS` carries). A REAP purchase gets `agenpas_url` only when its answer is gated
or its consent block says satisfied: with the backend's gate still off, a Reap answer is exactly today's answer. The UCP Reap lane
(`ucpReapAgenticLane.js`), while AgenPaz serves the Reap rail, answers a gated `needs_enrollment` / `awaiting_approval`
(no `hosted_url`, `buyer_step.consent_required` for that step, a future deadline) as `requires_escalation` with
`continue_url` = the buyer's AgenPaz link for the `rp_` id (minted for the verified caller, put in AFTER the money
filter) and `expires_at` = the earlier of the step's deadline and the link's; its state message says the buyer accepts
the terms there first, and `create_checkout`'s description gains one sentence. A held, paused or expired step is not
swapped, nor one whose backend says it cannot take the consent now (`available: false` on the marker or on a consent
block): no dead-end link. Off, every answer and `tools/list` is byte-identical.

**Flag order.** Gateway first: `AGENPAS_CONSENT_ENABLED`, then `AGENPAS_RAILS=a2a,reap`, then the backend's
`AGENPAS_CONSENT_GATE` (and its consent write). Gateway-first is safe: until the backend gates, a Reap answer gets no
AgenPaz link and keeps today's hosted page, so no buyer is sent to a page that would say "not available right now".
Backend-first is NOT: gated Reap answers then carry neither the partner's URL nor an AgenPaz link (and the A2A ones no
link either while the gateway's consent is off) until the gateway is on. Either way the page never shows a Reap step
without a satisfied consent block (R3-4). `AGENPAS_HOSTED_HOSTS` must also
list Reap's exact hosted-page host names (measured from one sandbox page) before a Reap page can show.

**Backend contract (consent).**

```
GET  .../agent/internal/commerce/purchases/{purchase_id}     (the read above) adds
  consent: {required, available, step, satisfied, terms_url, privacy_url, terms_version, privacy_version,
            offer: {id, issued_at}}      (offer only while unsatisfied and available)
  and while gated: no hosted_url; detail.buyer_step = next_action = {kind, expires_at, consent_required: true}
  (A2A, kind shipping_address: no fields_missing until the consent; the consent block's step is shipping_address)
POST {PIVOTA_API_BASE}/agent/internal/commerce/purchases/{purchase_id}/consents
  X-Internal-Key:      AGENPAS_INTERNAL_CONSENT_KEY
  X-Agenpas-Agent-Id:  <agent id from the verified link>
  {step, offer_id, issued_at, terms_version, privacy_version}
  step: card_binding | approval | shipping_address (A2A, while the purchase waits for the buyer's contact)
  201 / 200 recorded · 409 consent_stale (or consent_too_soon) · 400 / 404 refused · 503 unavailable
POST {PIVOTA_API_BASE}/agent/internal/commerce/purchases/{purchase_id}/shipping-address
  409 consent_required before the shipping_address consent (nothing written)
  (optional) consent.min_dwell_seconds or consent.offer.min_dwell_seconds: the backend's dwell, whole seconds 0..120
```

Not built here: the legal text itself (buyer Terms of Service with a payment-partner purchase clause, and a buyer
Privacy Policy, with version tags) is Peng's / legal's.

## Hosted pages cannot be framed

The payment partner's card page and approval page send `frame-ancestors 'none'` and `X-Frame-Options: SAMEORIGIN`.
So they open:

- desktop (fine pointer, wide window): a popup, opened with a small page of ours (`GET /agenpaz/opening`, "Getting the secure page
  ready…"), then navigated, so our page can notice it close. If the popup is blocked, this tab navigates there and the buyer comes back to the link. EVERY PARTNER PAGE GETS A WINDOW OF ITS OWN
  (but for "One window" below). It is opened FROM AN EMPTY, HIDDEN FRAME of our page, which is then its `opener`: the page in it
  can move or close neither our tab nor the frame (Chrome and Safari's engine refuse it), while ours can find the window by its name, bring
  it forward and close it. With the opener cut instead, ours can do none of that (loading another page into it throws, `close()` and
  `focus()` do nothing); that is still what happens where a browser opens nothing from the frame. All measured 2026-12-24, not in Firefox. The small page is the one page of ours without a `Cross-Origin-Opener-Policy`, on purpose:
  a window opened empty, by a page that sends that header, is cut off by Safari's engine once the partner's page is in it. It then says
  `closed` while the buyer is there, and "Open the secure page again" loaded their card page a second time (WebKit, measured
  2026-12-24). Never look for such a window by name from the page itself: that makes our tab its opener. Our page
  closes a popup it opened once that step is over, where the browser allows it (the partner's page may stay on "safe to close now"): the approval
  once the order is being placed or ended, the card page once the card is in, the bank's page once the order ended;
  never on a screen that does not say the step moved on ("not available right now"). Not the card page
  that takes only one kind of card (`card_page_network`): it sets up the card's passkey too, and nobody has shown yet that the card
  never counts as added before the buyer has finished there. While the purchase goes on, that window is not closed until
  the buyer presses the next step here (with the switch below off).
  **One window (`AGENPAS_ONE_WINDOW_ENABLED`; the view's `one_window`).** A real buyer had to close two windows by hand (2026-12-25): the
  card page's lay over our page after the card was added. On, once the purchase has moved on from the card step (the partner counts
  the card as added, after its code and passkey: two real Mastercards that day), and 3 s later for a page that sets up the passkey:
  - a buyer who approved with the press that asked for the new card ("Agree and approve $X") sees the approval page follow in the SAME
    window, over `GET /agenpaz/opening/approval`, with no press. Only what that press approved: at most its amount, in its currency, to
    the address it was beside, and no terms left to accept. Anything else closes the window, and our page asks with its button;
  - a buyer who still has to approve (a first purchase whose price was not known yet) finds the window gone and our page in front.
  The approval's window closes when the order is being placed, as ever. A window is never touched while its card is not in, and no
  card page is loaded twice. A buyer who goes back to their saved cards meanwhile has not added it: that window is treated as with the
  switch off;
- mobile and in-app webviews: a plain `target="_blank" rel="noopener noreferrer"` link (a webview that ignores
  `_blank` navigates in place; coming back reloads the page, which resumes from the purchase's current state).

Switching to framing later is the one flag `AGENPAS_EMBED_HOSTED_PAGES`: the API marks each action
`open_mode: "embed"`, the page renders a sandboxed iframe instead of the button, and the page's CSP `frame-src` and
`Permissions-Policy` (passkey delegation) open up to exactly the allowlisted hosts.

Before any hosted URL reaches the page it passes two gates: the backend's own allowlist (`hosted_url_is_allowed`)
and the gateway's (`AGENPAS_HOSTED_HOSTS`: https, default port, no user-info, exact host). It must also be the right
kind for the state and unexpired. The page itself opens only `https:` URLs.

## Security model of the link token

- Format `v1.<payload>.<sig>`, base64url. Payload `{v, aud: public origin, p: purchase id, a: agent id, u: agent user
  ref, iat, exp, n: nonce}`; `sig = HMAC-SHA256(AGENPAS_LINK_SECRET, "agenpas-link:v1." + payload)`.
- Verified with a constant-time compare, and only in its canonical base64url spelling (a re-spelled signature that
  decodes to the same bytes is refused, so no altered token verifies). Then `aud` must be this deployment's
  `AGENPAS_PUBLIC_BASE_URL`, the purchase id must equal the route's, `iat` must not be in the future (60 s skew), the
  lifetime must be at most 30 min, and it must not be expired.
- The page forgets the token (memory and its tab's `sessionStorage` copy, with the note of the last secure page) once the purchase is final or the link is
  refused. Buyer- and agent-facing copy about the lifetime is derived from the configured TTL.
- It is a bearer grant to SEE one purchase's status and open its hosted pages, which themselves require the buyer's
  card or passkey, and (only while `AGENPAS_CONSENT_ENABLED` is on) to record the acceptance of the terms for that
  purchase's current step. It grants no other purchase, no other write, and nothing on the backend directly.
- The payload is signed, not encrypted: it holds only pseudonymous identifiers (the gateway's `usr_…` user ref, the
  agent id), never buyer details. The page and the API never show the agent id or user ref.
- No secret configured: the feature refuses. Rotating the secret invalidates every outstanding link (at most 30 min
  of them).
- Keeping it out of logs: the token is never in a URL a server sees. It travels in the link's fragment (`#t=`),
  which browsers do not send, then only in the `X-Agenpas-Link` request header, which access logs do not record.
  The page clears the fragment from the address bar and history. Our request log records `req.path`; AgenPaz logs
  carry outcome codes only. `Referrer-Policy: no-referrer` stops the page URL leaking to the hosted page.

## Chat link previews

The purchase tools share the complete `agenpas_url`, including its fragment. The card a chat app draws says what the link is for. Its 1200 × 630 picture names the step the buyer opens on, in the page's own words, as a big headline on a white field with the unchanged AgenPaz lockup on a small light grey pill at the top right: “Approve your purchase”, “Add a card”, “Where should we send it?”, “Confirm with your bank”, “Review and pay” (Shop Pay or an initial ChatGPT checkout), “Your order is placed”, or the general “Review your purchase” for every other screen (`src/agenpas/cards.js`). The pictures are a fixed set, one per step, with nothing about any purchase in them, each with its own file name. Earlier pictures, the single `agenpaz-link-preview-1200x630-white.png` and the light teal step cards (`agenpaz-card-{step}-1200x630.png`), are still served unchanged for cards already posted, which a chat app may fetch again; no new link names them. The step is the screen the page's own projection draws for the purchase when the link is minted, under the same switches, and it travels in the encrypted preview. iMessage shows the picture, the title and the domain but never the description, so with a valid `preview` the title is the purchase: the merchant and item count, with the currency-formatted total when verified (“Example Store · 2 items · $84.00”). The description then repeats the step's words for apps that show one. For example, a store still pricing an order appears as “Example Store · 2 items”. A buyer spending limit never supplies the price. Old links and links with an invalid or expired preview get the general picture and the title “Review your purchase on AgenPaz”, and still open the branded checkout.

A hosted ChatGPT product-link `start_purchase` can return while the A2A worker is still preparing checkout. When the purchase is `routing` / `opened` with no buyer action, the picture says “Review and pay”. This describes the purpose of the link. It makes no price or payment claim. A specific buyer step takes precedence, and `get_order` uses the current screen as usual.

The preview is a snapshot issued with the buyer link. It is encrypted and authenticated under a separate key derived from the link secret, bound to the purchase and origin, and expires with the link. On each fetch, the page checks the quote deadline. From that instant it shows only the merchant and item count, and an approval link's card turns to the general one, since the quote it named is gone. The deadline is the earliest of the seller quote's own expiry and every approval, step and hosted-page deadline. A quote with no expiry of its own shows no price: the backend's approval deadline then falls back to the hosted page's lifetime, which outlives the quote. A completed purchase keeps its verified final total through link expiry. Anyone with the preview URL can see the summary, and chat apps can retain a previously fetched copy. The checkout shows current purchase details from the authenticated API. The preview reference cannot authorize an API read or an approval.

## Backend contract

The existing purchase read authenticates the CALLER's agent key and buyer token, which the gateway never stores and
the buyer does not have. The page therefore reads server-to-server:

```
GET {PIVOTA_API_BASE}/agent/internal/commerce/purchases/{purchase_id}
  X-Internal-Key:            AGENPAS_INTERNAL_READ_KEY (a dedicated key for this one read)
  X-Agenpas-Agent-Id:        <agent id from the verified link>
  X-Agenpas-Agent-User-Ref:  <agent user ref from the verified link (gateway usr_… form)>
200 -> the same unified body as GET /agent/v2/commerce/purchases/{id}
404 {"error": "purchase_not_found"} -> not that agent's, or does not exist
```

The backend scopes this read by **(agent_id, purchase_id) only**. The gateway still sends
`X-Agenpas-Agent-User-Ref`, but the backend does not scope by it: the gateway's `usr_…` ref is not the backend's own
agent-user ref. The binding to one buyer is the link token itself, which is signed for one purchase, one agent and
one user ref, and is only ever minted for the verified caller of `start_purchase` / `get_order`.

Until the backend serves the route, the API answers 503 and the page says it cannot load the purchase right now.

Fields the projection reads (tolerant of extra fields, and of the same names at the top level instead of in
`detail`): `state`, `totals.{currency, our_price_minor, quoted_total_minor, final_total_minor, shipping_minor,
tax_minor}`, `next_action.{kind, url, expires_at, consent_required}` (or `action`), `order_reference`,
`poll_after_seconds`, `rail` / `rail_purchase_id` (only to tell the rail), `consent` (see "Terms and privacy consent"),
`payment_card.{network, last4}` (top level only: see below), `agent_display_name` (top level only: see below),
`product_image_url` (top level only, and never passed on: see below),
`detail.{merchant_domain, product_name, variant_title, quantity, currency, refusal_reason, last_error_code,
merchant_order_status_url, buyer_step, contact_reentry_required}`. Never passed to the page: `rail`, `executor`,
`rail_purchase_id`, the `pp_` id when the link names a rail id, `detail` itself, owner hashes, consent records and
versions, raw codes.

THE PRODUCT IMAGE (src/agenpas/productImage.js). With the backend's `AGENPAS_PRODUCT_IMAGE_ENABLED` on, a body carries
`product_image_url` (top level only, never `detail`) when the catalog surely has an image of the exact variant bought
(the backend decides: the bought sku's own image, or the product's when it has one variant). The view never passes the
URL: it says `product_image: true`, and only when the URL is a clean public https URL (port 443, a host name that is not
an IP literal, no user info, no fragment, printable ASCII, at most 2048 characters). The page then asks
`GET /agenpas/api/p/:id/image` ONCE, with the link token in `X-Agenpas-Link`, reads the bytes into a data: URL (the CSP
allows images from 'self' and data: only; an `<img>` cannot send the header) and draws a 56 px square beside the item's
name, filled in place, never by re-rendering the page. That route re-reads the purchase through the same single-flight
read and fetches THAT URL server-side, never one from the request: public addresses only (DNS pinned by
createPublicNetworkFetch), no redirects, a 3 s timeout, at most 2 MiB, and the bytes must be a JPEG, PNG or WebP
(sniffed; the store's Content-Type is ignored; SVG is refused). It answers the bytes as the sniffed type with
`Content-Security-Policy: default-src 'none'; sandbox`, or 404 `no_image` for every failure; answers are cached per URL
(5 minutes, a refusal 1 minute; at most 64 answers and 16 MiB of images, the oldest settled answer going first, and a
fetch still running is never evicted). At most 8 store fetches run at once; one more is refused, never queued. The store
is sent the URL, `GET` and one `Accept` header, nothing else: it never sees the buyer's IP, a cookie or the link.

THE CARD. With the backend's `AGENPAS_PAYMENT_CARD_ENABLED` on, a body carries `payment_card = {network, last4}` once
the purchase is bound to the card it pays with: on the Reap rail, the enrollment's two display attributes once the
checkout is bound; on the A2A rail, the network and last four from the rail's own card list, recorded as the token is
minted on that card (never the checkout answer's last four, which are the token's), and only while the purchase still
names that card. No other card data exists on Pivota's side. The view passes it as `payment_card = {label, last4}` ONLY
on the `approve` and `done` screens: the label is from a fixed list (Visa, Mastercard, American Express, Discover, JCB,
UnionPay, Diners Club; anything else is "Card"), never the partner's word as is, and there is no member at all without
exactly four digits. The page shows "Pay with Visa ending 4242" on the approval screen and "Paid with" on "Your order is
placed". A held, stopped or earlier screen never names a card, whatever the body says.

THE AGENT'S NAME. A body carries `agent_display_name` only when the backend names the purchase's agent: a name set by
hand (`agents.buyer_display_name`), else the name the agent registered with in the developer portal after the backend's
checks (no payment brand, bank, "secure", Pivota or AgenPaz, including common lookalike spellings and non-ASCII Latin
letters; only letters of allowed scripts; no Latin mixed with Cyrillic or Greek; no placeholder; a rename is hidden
until checked again). The rules live in the backend (pivota-backend docs/agent_purchases_routes.md); the gateway does
not repeat them. The view passes it on every screen, from the top level only, after the same shape check the backend
makes (1-64 characters, NFC, no surrounding or doubled space, no control, format, bidi or zero-width character, at least
one letter or digit); a name that fails is dropped whole, never repaired. The header reads "Started in your chat" until the
authenticated view provides a name, then adds " with <name>" using plain text and bidirectional isolation.

## Trying it locally

```
AGENPAS_ENABLED=1 AGENPAS_DEV_FIXTURES=1 AGENPAS_HOSTED_HOSTS=hosted.example \
AGENPAS_PUBLIC_BASE_URL=http://localhost:<port> AGENPAS_LINK_SECRET=<any 32+ characters> npm start
open http://localhost:<port>/agenpas/dev/start?scenario=happy   # redirects to /agenpaz/p/<id>#t=…
```

Scenarios: `browser_memory` (with `AGENPAS_CONSENT_ENABLED=1`, `AGENPAS_CARD_PICKER_ENABLED=1` and
`AGENPAS_BROWSER_MEMORY_ENABLED=1`: the card step's notice, then two saved cards), `card_choice` (with `AGENPAS_CARD_PICKER_ENABLED=1`: a returning buyer with two saved cards picks one and
approves, then the approval page and the order on that card; or picks "Add a new card": the card page, then the
approval on the new card ending 7777), `needs_address` (with `AGENPAS_COLLECT_SHIPPING=1`: the address form, then the card step), `address_consent` (with
`AGENPAS_COLLECT_SHIPPING=1` and `AGENPAS_CONSENT_ENABLED=1`: the terms on the address screen, then the form, then the card
step), `happy` (about a minute from routing to completed), `outcome_unknown`, `refused`, `declined`,
`unknown_state`, `expired`, `card_stuck` (a card that is never added: "Add card again" 30 s after coming back, twice), `card_kind` and `card_kind_saved` (with `AGENPAS_CONSENT_ENABLED=1` and `AGENPAS_CARD_PICKER_ENABLED=1`:
"Visa" or "Mastercard" before the card page, with no card yet and beside two saved ones), `first_card` and `first_card_one_page` (the
same switches: approving while adding a first card, with the kinds and with one card page for all), and `consent` (a Reap-rail purchase: add `AGENPAS_CONSENT_ENABLED=1`; the card page and then
the approval page appear only after the terms are accepted on the page; the fixture links point at `pivota.cc`). Hosted page buttons point at `hosted.example`, which resolves nowhere; the purchase
advances on its own timeline either way.

## Private ChatGPT card-page pilot

The designated buyer opens `https://pay.agenpaz.com/agenpas/card-setup` in the browser they will use for the test. The first visit pairs that browser with a challenge. The operator supplies the challenge to the private ChatGPT connector. In that chat, the buyer supplies their email and the connector submits its signed registration directly to the isolated service. ChatGPT receives the fixed pay URL and a receipt. The paired browser displays the agent-supplied email and terms on the official pay domain. The buyer's confirmation creates one Evonet enrollment session. Acceptance ends at the empty card-number field. The displayed email records the agent’s assertion. The service authenticates the agent and pairs the browser.

The shared commerce MCP keeps its existing tool catalog. Route the single exact pay-domain path to the dedicated `buyer-card-enrollment` service. The other pay routes continue to use the gateway.

### Configure one buyer test

The dedicated runtime requires `PIVOTA_ENV=production`, `BUYER_CARD_ENROLLMENT_ENABLED=true` and a ten-digit Unix cutoff in `BUYER_CARD_ENROLLMENT_UNTIL` no more than 24 hours ahead. Set `AGENPAZ_PILOT_SUB` to a fresh test entitlement (`gptqa_` plus 32 lowercase hex digits) and `AGENPAZ_PILOT_CONNECTOR_PUBLIC_JWK` to the test connector's public P-256 JWK with only `kty`, `crv`, `x` and `y`. The connector keeps its signing key private. Configure the approved `AGENPAS_TERMS_URL`, `AGENPAS_TERMS_VERSION`, `AGENPAS_PRIVACY_URL` and `AGENPAS_PRIVACY_VERSION`. The service accepts HTTPS policy links under the corresponding `pivota.cc/agenpaz/terms/` and `pivota.cc/agenpaz/privacy/` paths.

The connector sends a compact ES256 JWS to the exact pay URL using `Content-Type: application/jwt`. The protected header has only `alg=ES256` and `typ=JWT`. Required claims are `iss=urn:agenpaz:private-chatgpt-pilot`, `aud=https://pay.agenpaz.com/agenpas/card-setup`, the configured `sub`, `purpose=card_enrollment_display`, `customer_email`, `browser_challenge`, `iat`, `exp` and a random 16-byte base64url `jti`. The challenge is lowercase SHA-256 hex over the browser's host-only nonce. The launch JWT is valid for at most five minutes. The registered contact is available for at most twenty minutes and never beyond the pilot cutoff. An equivalent registration retry preserves the original deadline. Leave email, JWT, cookies, form proofs and provider URL out of logs. Run Uvicorn with access logging disabled as in the dedicated Dockerfile.

Set `BUYER_CARD_ENROLLMENT_BUCKET` to the dedicated private bucket. Grant its service account conditional `roles/storage.objectCreator` only for the two exact objects `evonet-card-display/v1/registration.enc` and `evonet-card-display/v1/claim.json`, and conditional object read only on `registration.enc`. The service encrypts the registration with a key derived from the pilot's independently generated `BUYER_CARD_ENROLLMENT_OFFER_KEY`. The one-shot claim records the test-run digest, policy versions and the time of consent. An uncertain provider result consumes the claim. Retain it through the end of the test and remove the temporary encrypted registration after closing the runtime.

Use `A2A_RAIL_BASE_URL=https://agent.agenzo.com` and the authorized production credential through `A2A_RAIL_API_KEY`. Mount the provider and offer secrets at numeric versions, with time-limited per-secret reader grants on the dedicated identity. When using a worker credential of unverified provider scope, obtain the owner's explicit approval for that credential and identity. Stop the isolated service and revoke the test grants after verification.

### Build the isolated image

Use a reviewed commit from this repository's protected main branch. Record the successful checks for its merged PR. The service's Dockerfile pins the production backend image by digest for its existing Evonet client. The build context contains only that Dockerfile and the pilot application. The recipe tests the disabled app with networking off before Cloud Build publishes the commit tag.

From a PIVOTA-Agent checkout with `SHA` set to the full merged commit, run:

```bash
set -euo pipefail
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]]
git fetch https://github.com/pengxu9-rgb/PIVOTA-Agent.git refs/heads/main
git merge-base --is-ancestor "$SHA" FETCH_HEAD
build_dir=$(mktemp -d)
git archive --format=tar.gz --output="$build_dir/source.tar.gz" \
  "$SHA:agenpaz/card_pilot" Dockerfile app.py
git show "$SHA:infra/gcp/cloudbuild.agenpaz-card-pilot.yaml" > "$build_dir/build.yaml"
gcloud builds submit "$build_dir/source.tar.gz" --project=pivota-shared --region=global \
  --config="$build_dir/build.yaml" --substitutions="COMMIT_SHA=$SHA"
gcloud artifacts docker images describe \
  "us-west1-docker.pkg.dev/pivota-shared/pivota/agenpaz-card-pilot:$SHA" \
  --project=pivota-shared --format='value(image_summary.fully_qualified_digest)'
```

Match the registry digest to `results.images[0].digest` on the successful Cloud Build record. Use that digest for the dedicated service. The recipe publishes a single image tag and contains no deployment step.
