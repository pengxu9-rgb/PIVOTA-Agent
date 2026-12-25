'use strict';

/*
 * The SAFE projection of the backend's unified purchase view for the buyer's AgenPas page, and the state -> screen
 * mapping the page renders.
 *
 * INPUT. The body of the backend's unified purchase read (pivota-backend docs/agent_purchases_routes.md):
 *   top level  purchase_id, rail, executor, rail_purchase_id, state, rail_state, created_at, totals{...},
 *              poll_after_seconds, next_action{type, kind, url, expires_at}, order_reference, detail{...}
 *   detail     (the rail's owner view) merchant_domain, product_name, variant_title, quantity, currency,
 *              refusal_reason, last_error_code, merchant_order_status_url, ...
 * Read tolerantly: a field is taken from the top level first, then from `detail`, so a flatter body (the same names
 * at the top level, `action` instead of `next_action`) projects the same. Unknown extra fields are ignored.
 *
 * OUTPUT. An ALLOWLIST: only the fields below are ever copied, each validated. Never in it: the rail, the executor,
 * any id other than the purchase id the link names, owner hashes, consent records, raw failure codes, `detail`.
 * A hosted page URL is passed on only when it passes the gateway's own allowlist (hostedUrl.js), its kind matches
 * the state, and it has not expired.
 *
 * CONSENT (docs/agenpas.md, "Terms and privacy consent"). The backend's internal read may carry
 * `consent = {required, available, step, satisfied, terms_url, privacy_url, terms_version, privacy_version,
 * offer: {id, issued_at}}`, and while its gate holds the hosted page back, `next_action` / `detail.buyer_step` say
 * `consent_required: true` with no URL. The card and approval steps are GATED when the purchase is on the Reap rail
 * (always: R3-4, whatever the backend sent), or when the body says consent is required. A gated step shows its hosted
 * page ONLY when the consent block says that step is satisfied; otherwise, with AGENPAS_CONSENT_ENABLED on and a
 * complete offer, the page offers the terms (`consent`: the step, the two links and the offer, nothing else); with
 * anything missing, the screen is `unavailable` ("not available right now"). With the flag off no `consent` member is
 * added, and a body without any consent field projects exactly as before.
 *
 * THE ADDRESS STEP'S CONSENT (A2A only). While the backend's gate holds the shipping-address form back, the body says
 * `next_action` / `detail.buyer_step` = {kind: "shipping_address", consent_required: true, expires_at} with NO
 * `fields_missing`, and the consent block is offered for step `shipping_address`. Until that block says satisfied the
 * view carries no `address_request` (no form, even if the body listed fields): with the flag on and a complete offer the
 * screen is `shipping_address` with `consent` (the terms first); otherwise `unavailable`. With collection off it stays
 * `shipping_address_elsewhere`. Once satisfied, the backend's form (`fields_missing`) projects exactly as before.
 */

const { isAllowedHostedUrl } = require('./hostedUrl');
const { hasA2aMarker, safeOrderReference } = require('../services/orderTracking');
const { normalize: normalizePath } = require('node:path').posix;
const { ACTION_KIND: SHIPPING_STEP, STATE: SHIPPING_STATE, readAddressRequest } = require('./shippingAddress');
const { productImageUrlFor } = require('./productImage');

const KNOWN_STATES = Object.freeze([
  'routing', 'needs_payment_method', 'locking', 'awaiting_buyer_authorization', 'placing',
  'completed', 'failed', 'refused', 'expired',
  // The backend MAY name the address step as a state of its own (docs/agenpas.md, "Shipping address").
  'needs_shipping_address',
]);
const TERMINAL_STATES = new Set(['completed', 'failed', 'refused', 'expired']);

/** The buyer page each kind belongs to, by state. A page offered in any other state is stale and not shown. */
const ACTION_KIND_FOR_STATE = Object.freeze({
  needs_payment_method: 'card_binding',
  awaiting_buyer_authorization: 'approval',
  placing: 'authenticate',
});

/** The step a consent is taken for, by state: the approval consent may be taken while the total is confirmed. */
const CONSENT_STEP_FOR_STATE = Object.freeze({
  needs_payment_method: 'card_binding',
  locking: 'approval',
  awaiting_buyer_authorization: 'approval',
});
// `shipping_address`: the A2A rail's address form is a consent-gated step too (the owner's decision, 11-20): it has no
// state of its own (`routing` while the rail waits for the buyer's contact) and no hosted page; what the gate holds
// back is the form itself (docs/agenpas.md, "Shipping address").
const GATED_KINDS = new Set(['card_binding', 'approval', 'shipping_address', 'wallet_sign_in']);

// ---- the Shop Pay rail (pivota-backend ADR-036) --------------------------------------------------------------------
// The buyer's steps on this rail, by state. `wallet_sign_in` (sign in to Shop) and `pay_confirm` (the store's total,
// then Pay) are steps ON THIS PAGE: the backend's next_action for them carries no URL, by construction. `authenticate`
// is the store's own escalation page, on the store, its www sibling or shop.app (the backend's sender vets it the same).
const SHOP_PAY_KIND_FOR_STATE = Object.freeze({
  needs_payment_method: 'wallet_sign_in',
  awaiting_buyer_authorization: 'pay_confirm',
  placing: 'authenticate',
});
const SHOP_PAY_PAGE_KINDS = new Set(['wallet_sign_in', 'pay_confirm']);
// The sign-in is the rail's consent step (the backend refuses to start it without one). The Pay tap carries the terms
// version itself, so no other step asks for a consent here.
const SHOP_PAY_CONSENT_STEP_FOR_STATE = Object.freeze({ needs_payment_method: 'wallet_sign_in' });
const SHOP_PAY_STEP_HOSTS = Object.freeze(['shop.app']);
// The backend's consent block: versions are at most 32 printable characters (no space at either end); the offer id is
// the backend's HMAC in hex or base64(url); issued_at is echoed back EXACTLY (it is an HMAC input), so only an
// ISO-8601 UTC instant is accepted.
const CONSENT_VERSION_RE = /^[\x21-\x7e](?:[\x20-\x7e]{0,30}[\x21-\x7e])?$/;
const CONSENT_OFFER_ID_RE = /^[A-Za-z0-9+/=_-]{16,128}$/;
const CONSENT_ISSUED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/;
// The backend's minimum dwell, when it states one (`consent.min_dwell_seconds`, or the offer's): whole seconds.
const CONSENT_MAX_DWELL_SECONDS = 120;

const POLL_MIN_SECONDS = 2;
const POLL_MAX_SECONDS = 15;
const POLL_DEFAULT_SECONDS = 5;
const MAX_TEXT_CHARS = 200;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

// ---- failure reasons -------------------------------------------------------------------------------------------
//
// The backend's failure / refusal / hold codes, mapped to plain language. A code is NEVER shown to the buyer.
// Mirrors pivota-backend ec53ab7f6 (the hold sets unchanged since be#2910 a7d9b523a; services/payment_orchestration/a2a_rail_worker.py: `_CHECKOUT_HOLD_CODES` (25),
// `_VIC_HOLD_CODES`, and the worker's terminal and parking codes).
//
// SEGMENTS. Codes are lower-cased and split on ':'. `paid_sent:<n>:<variant>:<code>`, `bound_sent:<n>:<code>`: the
// step prefixes are BOOKKEEPING and are skipped (`paid` is the approval-page step: the rail mints a token and nothing
// is charged). A code with a suffix (`checkout_card_unavailable:<why>`, `checkout_setup_refused:<kind>:<status>`,
// `checkout_confirm_refused:http_error:422`) matches on its head segment, because every segment is read.
//
// PRECEDENCE, highest first, over ALL the segments of ALL the codes on the purchase (refusal_reason and
// last_error_code alike):
//   1. HELD (the purchase is held for a check; money may have moved): outcome_unknown, "don't try again", no retry.
//      If ANYTHING on the purchase says money may have moved, the page never says "no order was sent".
//   2. FAILED (terminal, nothing was submitted to the store): the not_submitted wording.
//   3. the other NAMED lists (declined, approval timed out, card, price, refusals, ...): their wording.
//   4. the SHAPE heuristic (a new code of the hold families): outcome_unknown.
//   5. a code nothing above recognises: from placing on and on a FAILED row, the checking wording (outcome_unknown,
//      no retry); on a refused / expired row (both before any money step) the state's own wording, and the hold shape
//      (4) does not apply there either; before placing it changes nothing.
//   6. no code at all: the state's generic wording.
// Every explicit list beats the shape in both directions: `checkout_setup_unrecognised` is a FAILED code although its
// name has the shape of a hold, and `vic_quote_mismatch` is a pre-submit price check.
// While NOT terminal: a HELD (or hold-shaped) code in `placing` shows the checking screen, and a PARKED code (the
// rail paused the purchase before its checkout step) shows "Getting things ready…"; polling goes on in both.

// ---- the Reap rail's codes (pivota-backend services/reap_agentic_purchase.py, enumerated from its code) -----------
//
// HELD: a Reap checkout may exist, or its outcome is not known.
//   checkout_unresolvable:<n>:<why>    a checkout we cannot read or resolve (incl. :operator_found_completed, an
//                                      operator attached a checkout that COMPLETED): human review
//   checkout_read_permanent:<n>:<why>  a permanent-shaped read failure of a live checkout (counting towards the above);
//                                      held from placing on only (PRE_PLACING_SOFT_HELD_CODES)
//   checkout_dispatch_unresolved       the create crossed the dispatch boundary with no usable answer
//   checkout_created_hosted_url_refused  Reap created the checkout but its hosted page was refused
// FAILED ("no order was sent"): ONLY codes written before any checkout create (enrollment failures, no active card,
// the quote answered without an id, Reap's ENROLLMENT_NOT_ACTIVE refusal of the create, which creates nothing).
// POST-CHECKOUT (never "no order was sent", never the card wording; the state's generic wording): checkout_failed,
// checkout_expired, checkout_id_missing, partner_id_malformed (also written after a checkout exists).
// approval_window_lapsed: the approval timed out (a named reason, also post-checkout).
// buyer_email_missing (resolving -> failed): "some details were missing".
const REAP_HELD_CODES = Object.freeze([
  'checkout_unresolvable', 'checkout_read_permanent', 'checkout_dispatch_unresolved', 'checkout_created_hosted_url_refused',
]);
const REAP_FAILED_CODES = Object.freeze([
  'enrollment_no_hosted_action', 'enrollment_id_conflict', 'enrollment_row_unreadable', 'enrollment_not_activatable',
  'enrollment_dead', 'enrollment_create_failed', 'enrollment_read_failed', 'no_active_enrollment', 'enrollment_not_active',
  'quote_id_missing',
  // The quote step's own fallback when the partner named no code (quoting -> failed, before the checkout create).
  'quote_failed',
]);
/**
 * HELD only from `placing` on and in final states. `checkout_read_permanent:<n>` is written after ONE permanent-shaped
 * read failure, below the backend's limit (3, then `checkout_unresolvable`), while the row may still wait in
 * awaiting_approval with a live page; the UCP lane keeps that page too. So before placing it does not drop the step
 * (the buyer has approved nothing yet, and Reap's own page decides); once the buyer has approved, it is held.
 */
const PRE_PLACING_SOFT_HELD_CODES = new Set(['checkout_read_permanent']);
/**
 * PROGRESS, not a hold: codes the Reap worker writes ONLY from a READ (the checkout poll's GET) or from a retry whose
 * result cannot mean money moved, so they keep the state's own wording (in placing: "Placing your order…") and never
 * the checking copy. Explicit, so the hold shape and the `reap_` rule below never decide them; a HELD code beside one
 * still wins. Verified in pivota-backend 0b2749d28 (services/reap_agentic_purchase.py, services/reap_agentic_client.py):
 *   reap_status_503       client `_get` / `_post` f"reap_status_{status}" (client.py:2018, :2321). Written as
 *                         last_error_code only by (a) `_release_checkout_read_failure` after `get_checkout` (GET, the
 *                         poll; purchase.py:4280 -> :4239), and (b) the quote / enrollment POSTs (pre-checkout; a
 *                         quote or a card enrollment moves no money). The checkout CREATE never writes it: undispatched
 *                         it has no HTTP answer; dispatched and not ok it is `checkout_dispatch_unresolved` (or the
 *                         hosted-url hold), purchase.py:4110-4166.
 *   checkout_read_failed  the poll's own fallback when `get_checkout` failed without a code (purchase.py:4280), GET only.
 *   transport_error       `_TRANSPORT_PREFIX` (purchase.py:662), `transport_error:<Type>`: a network failure released
 *                         for retry. From the checkout poll's GET, and from quote / enrollment calls; a dispatched
 *                         checkout create that failed in transport is `checkout_dispatch_unresolved` instead, and one
 *                         that RAISED is `poller_advance_raised:<Type>` (jobs/reap_agentic_purchase_poll.py:956).
 * NOT listed (they fail the test): `checkout_read_recovered` (purchase.py:4283) is also written on a row whose create
 * answer was lost and that an operator attached (services/reap_checkout_recovery.py:408, then the poll);
 * `poller_advance_raised:*` can follow a raised checkout create; other `reap_status_*` are left to the rule below.
 */
const REAP_PROGRESS_CODES = new Set(['reap_status_503', 'checkout_read_failed', 'transport_error']);
/** An unlisted Reap partner status (`reap_status_<n>` and any other `reap_*` code) is read as a hold from placing on. */
const REAP_UNLISTED_PREFIX = 'reap_';
/** Codes that say a checkout may have existed: they keep a FAILED code from saying "no order was sent". */
// `vic_checkout_failed` (A2A): the rail answered "failed" for a checkout in `paying` (the confirm went out): the state's
// generic wording, never "no order was sent".
// `checkout_create_failed`: a HOLD (release) code only (reap_agentic_purchase.py `_hold` when nothing left the process),
// never written on a final row; the extractor's flow-insensitive harvest finds it beside the quote step's failures, so
// it is listed here conservatively (the generic wording, never "no order was sent").
const POST_CHECKOUT_GENERIC_CODES = new Set(['checkout_failed', 'checkout_expired', 'checkout_id_missing', 'partner_id_malformed',
  'vic_checkout_failed', 'checkout_create_failed']);
const POST_CHECKOUT_CODES = new Set([...POST_CHECKOUT_GENERIC_CODES, 'approval_window_lapsed']);

// The Shop Pay rail's codes (pivota-backend services/payment_orchestration/shop_pay_rail_worker.py, shop_pay_complete.py).
// Held after its one complete was journalled (`completing`, unified `placing`): the order may exist. Its `held_read_*`
// family (a read that failed) is unlisted on purpose: an unrecognised code from placing on is already read as held.
const SHOP_PAY_HELD_CODES = [
  'complete_outcome_unknown', 'complete_refused_unproven', 'held_complete_answer_unknown', 'held_waiting_on_store',
  'held_buyer_step_unvetted', 'held_token_gone', 'held_settle_not_written', 'held_answer_other_checkout',
];
// Failed with NO complete ever sent (a store checkout charges nothing until it is completed; the worker ends these in
// `building_checkout`): the create's outcome unknown, a cart link or checkout the rail could not use. NOT
// `complete_declined`: it follows a SENT complete (and is never written while the backend's NOTHING_CHARGED_CODES is
// empty), so "no order was sent" would be false; unlisted, a failed row with it reads "checking".
const SHOP_PAY_FAILED_CODES = [
  'create_outcome_unknown', 'cart_link_unreadable', 'checkout_unstorable', 'checkout_read_mismatch',
];

/** A2A, needs_payment_method / quoting -> failed: the buyer's card can never pay here. No token, no order. */
const CARD_CANNOT_PAY_CODES = Object.freeze(['token_brand_unmeasured', 'mc_card_not_agentpay']);
/**
 * A2A, Mastercard Agent Pay: the card's setup or its token failed. Every write site is before the checkout's confirm
 * (a2a_rail_worker.py: `_start_token`, `_token_answer`, `_fetch_mc_token`, `_approval_answer`, `_setup_answer`), some of
 * them after the buyer approved. So "no order was placed" is true; never word these as if nothing was approved.
 */
const MC_SETUP_FAILED_CODES = Object.freeze(['mc_picker_mismatch', 'mc_approval_mismatch', 'mc_token_unreadable',
  'mc_invalid_payment_method', 'mc_dtvc_charge_refused']);

/** Terminal, nothing submitted to the store. */
const FAILED_CODES = new Set([
  'checkout_contact_incomplete', 'checkout_relay_refused', 'checkout_lock_invalid', 'checkout_price_missing',
  'checkout_token_unavailable', 'checkout_card_unavailable', 'checkout_setup_incomplete', 'checkout_setup_unrecognised',
  'checkout_setup_refused', 'checkout_confirm_refused', 'checkout_confirm_total_refused',
  'checkout_captcha_failed', 'checkout_form_error', 'checkout_pay_disabled', 'token_currency_unsupported',
  'token_request_unresolved', 'vic_eligibility_unknown', 'vic_card_ineligible', 'pay_step_unavailable',
  // Pre-store terminal failures whose names have the shape of a hold (the backend ends each before anything reaches
  // the store; `vic_order_unresolved`: "the submit made nothing"). Listed so the shape never words them as unknown.
  'binding_answer_unrecognised', 'approval_answer_unrecognised', 'token_answer_unrecognised', 'token_mismatch',
  'vic_quote_unrecognised', 'vic_quote_currency_mismatch', 'vic_order_unresolved',
  // A2A pre-store failures (pivota-backend a2a_rail_worker.py, all from opened / needs_payment_method / quoting, before
  // any confirm): a card or approval page the rail sent that we will not store or show; the VIC order / quote refused
  // or invalid; an unseen card-binding or token write past its reconcile limit (it "charged nothing").
  'binding_page_invalid', 'approval_page_invalid', 'vic_page_missing', 'vic_page_invalid', 'vic_amount_invalid',
  'vic_quote_invalid', 'vic_order_refused', 'vic_quote_refused', 'reconcile_exhausted',
  // A2A: the card page was asked for three times after the buyer accepted the terms and none was kept (it ends the row
  // in needs_payment_method, before any token or store step).
  'binding_not_started',
  // A2A: a card that can never pay here, ended before any token was asked for: neither Visa nor Mastercard
  // (`token_brand_unmeasured`), or a Mastercard without the setup this checkout needs (`mc_card_not_agentpay`).
  ...CARD_CANNOT_PAY_CODES,
  // A2A: a Mastercard's setup failed, Mastercard was switched off mid-purchase, or its currency is not taken. Nothing
  // was confirmed at the store on any of them.
  ...MC_SETUP_FAILED_CODES, 'mc_checkout_disabled', 'token_currency_unmeasured',
  // A2A, all before the checkout's confirm: the final check on the store's checkout refused it and the provider definitely
  // cancelled (a cancel that is not definite is HELD); the store's cart could not be made; this kind of item needs a
  // checkout that is switched off.
  'checkout_live_proof_refused', 'guest_cart_unavailable', 'guest_cart_relay_required',
  // A2A: the buyer's other purchase of the same item was paid or may have been (pivota-backend a2a_rail_worker.py
  // `_mark_payment_write`, before the card details go out). Its own wording below: never "start again".
  'duplicate_purchase',
  // An OPERATOR ended a held checkout after checking the provider's side: no order and no charge
  // (pivota-backend jobs/a2a_rail_operator.py). Its own wording below.
  'operator_confirmed_not_charged',
  // An OPERATOR closed a `checkout_payment_reached_declined` hold (or a legacy `checkout_payment_reached_unconfirmed`
  // one, with a bound lookup) after the provider confirmed IN WRITING that the payment was declined: no authorization
  // approved or captured, no order at the merchant (pivota-backend jobs/a2a_rail_operator.py `close-declined`,
  // db/a2a_rail_ledger.py). Its own wording below.
  'operator_confirmed_declined',
  // An OPERATOR ended an order that was paid, then held on its item price, after the store confirmed IN WRITING that it
  // was cancelled or refunded in full (pivota-backend jobs/a2a_rail_operator.py `finish-refunded`). The buyer DID pay:
  // its own wording below, never "not charged" and never "nothing was ordered".
  'operator_confirmed_refunded',
  // REAP (pivota-backend services/reap_agentic_purchase.py): only the codes written BEFORE any Reap checkout exists.
  ...REAP_FAILED_CODES,
  ...SHOP_PAY_FAILED_CODES,
]);

/**
 * Final codes that read "checking" in EVERY final state, refused and expired included: an operator closed an rp_-rail row
 * whose checkout EXISTED (`manual_provider_<status>`, pivota-backend services/reap_checkout_recovery.py, from
 * awaiting_approval / processing with a `checkout_unresolvable:` hold). The buyer hears the outcome from the chat.
 */
const FINAL_CHECKING_CODES = new Set(['manual_provider_expired', 'manual_provider_failed']);

/**
 * The only FAILED codes whose wording may say the buyer was not charged: a human verified it at the provider
 * (`operator_confirmed_not_charged`), or the provider confirmed a decline in writing (`operator_confirmed_declined`).
 */
const OPERATOR_NOT_CHARGED_CODES = new Set(['operator_confirmed_not_charged']);
const OPERATOR_DECLINED_CODES = new Set(['operator_confirmed_declined']);
/** The one FAILED code of an order that was placed and paid: the store cancelled it or gave the money back. */
const OPERATOR_REFUNDED_CODES = new Set(['operator_confirmed_refunded']);

/** Held for a check (the backend keeps the purchase in `paying`): the order may exist, or money may have moved. */
const HELD_CODES = new Set([
  // _CHECKOUT_HOLD_CODES
  'checkout_confirm_unresolved', 'checkout_confirm_unrecognised', 'checkout_confirm_text_only',
  'checkout_confirm_error_card', 'checkout_confirm_conflict', 'checkout_confirm_ambiguous_4xx',
  'checkout_setup_submitted', 'checkout_setup_unresolved', 'checkout_task_invalid', 'checkout_task_mismatch',
  'checkout_result_unrecognised', 'checkout_result_overdue', 'checkout_total_unverified', 'checkout_total_over_approved',
  'checkout_payment_no_order', 'checkout_order_id_card_shaped', 'checkout_unknown_timeout',
  'checkout_unknown_script_error', 'checkout_cancel_unresolved', 'checkout_confirm_pending_check',
  'checkout_confirm_not_sent', 'checkout_paying_without_task',
  // The provider reported payment-reached without success: money may have moved.
  'checkout_payment_reached_unconfirmed',
  // The provider reported payment-reached with success EXACTLY false and no order id: a measured decline, but still
  // a payment-reached hold until a human closes it on the provider's written word (`operator_confirmed_declined`).
  'checkout_payment_reached_declined',
  // After the confirm, the provider's answer echoed a card code and was scrubbed: held, and one of the backend's
  // payment-reached codes (`_CHECKOUT_PAYMENT_REACHED_CODES`): never "not charged".
  'checkout_answer_scrubbed',
  // Paid, but the store's item price is not the one the buyer approved: it may be another item.
  'checkout_item_price_mismatch',
  'money_result_seen',
  // _VIC_HOLD_CODES
  'vic_order_stale', 'vic_total_over_approved', 'vic_currency_mismatch', 'vic_currency_missing', 'vic_total_missing',
  'vic_approved_amount_missing', 'vic_submit_unresolved',
  // The other outcome-unknown codes the worker writes.
  'outcome_unknown', 'vic_order_outcome_unknown', 'pending_write_unreconcilable',
  'vic_status_inconsistent', 'vic_order_mismatch', 'checkout_outcome_unknown', 'charge_pending', 'money_result_parked',
  'vic_held',
  // The Reap rail's (see above).
  ...REAP_HELD_CODES,
  ...SHOP_PAY_HELD_CODES,
]);

/** On a COMPLETED purchase: the order IS placed, but the merchant's order number was not kept (withheld because it
 * looked card-shaped, or invalid): `merchant_order_id` is null. Neither a hold nor a failure. */
const COMPLETED_REFERENCE_CODES = new Set(['checkout_order_reference_withheld', 'checkout_order_reference_invalid',
  'vic_order_reference_invalid', 'vic_order_number_missing']);

/** The worker's ordinary progress codes (routine retries and reconciliation; not holds): the screen is the state's own.
 * `checkout_placing` is written while the checkout is being placed, and also after a lookup finds it in progress.
 * They never override a HELD code (HELD is decided first). Anomalies (`transition_refused`, `rail_refused`,
 * `no_step_for_state`, `vic_order_step_disabled`, `checkout_answer_unrecognised`) are deliberately NOT here: from
 * placing on they keep the checking wording. */
// `waiting_on_buyer_step`: the Shop Pay rail's complete waits for the buyer on the store's page (its `authenticate`).
const PROGRESS_CODES = new Set(['checkout_placing', 'checkout_ready', 'checkout_read', 'await_read', 'reconciled',
  'waiting_on_buyer_step']);

/** Paused before the checkout step; not terminal. */
const PARKED_CODES = new Set(['checkout_step_disabled', 'checkout_schema_incomplete']);

const OUTCOME_UNKNOWN_SHAPE_RE = /(?:outcome_unknown|unresolved|unresolvab|unreconcil|unrecognised|unrecognized|ambiguous|mismatch|parked|inconsistent|charge_pending|money_result)/;

const OUTCOME_UNKNOWN_COPY = Object.freeze({
  kind: 'outcome_unknown',
  title: "We're checking with the store",
  message: "We're checking with the store — don't try again. Your order may already be in progress, and we'll confirm what happened in the chat.",
  retry_hint: false,
  outcome_unknown: true,
});

const HELD_COPY = Object.freeze({
  kind: 'held',
  title: "We're checking with the store",
  message: "We're checking with the store — don't try again. This can take a while; we'll confirm what happened in the chat.",
  retry_hint: false,
  outcome_unknown: true,
});

const PARKED_COPY = Object.freeze({
  kind: 'parked',
  title: 'Getting things ready…',
  message: 'This is taking a little longer than usual. This page updates on its own.',
  retry_hint: false,
  outcome_unknown: false,
});

const NOT_CHARGED_COPY = Object.freeze({
  kind: 'not_charged',
  title: "This purchase didn't go through",
  message: "This purchase didn't go through and you weren't charged. You can start again from the chat.",
  retry_hint: true,
  outcome_unknown: false,
});

const DECLINED_COPY = Object.freeze({
  kind: 'payment_declined',
  title: 'Your payment was declined',
  message: "The payment was declined, so the order wasn't placed and you weren't charged. You can start again from the chat.",
  retry_hint: true,
  outcome_unknown: false,
});

/** No retry offered: the store had taken this order as something other than what the buyer approved. */
const REFUNDED_COPY = Object.freeze({
  kind: 'order_refunded',
  title: 'The store cancelled or refunded this order',
  message: 'The store confirmed that it cancelled this order or refunded it in full. A refund can take a few days to show on your card. Go back to the chat for other options.',
  retry_hint: false,
  outcome_unknown: false,
});

const NOT_SUBMITTED_COPY = Object.freeze({
  kind: 'not_submitted',
  title: "This purchase didn't go through",
  message: "The store's checkout couldn't be completed, so no order was sent to the store.",
  retry_hint: false,
  outcome_unknown: false,
});

/**
 * Reap: the buyer's card step ended before a card was added. `enrollment_dead` is written ONLY from needs_enrollment, when
 * Reap reads the buyer's pending enrollment as dead (its hosted card page EXPIRED unused, or the enrollment FAILED)
 * (pivota-backend services/reap_agentic_purchase.py, the needs_enrollment step). No checkout was created, so "no order was
 * sent" holds; it is a card step that ran out, not the store's checkout, and a new link from the chat starts it again.
 */
const CARD_STEP_ENDED_CODES = new Set(['enrollment_dead']);
const CARD_STEP_ENDED_COPY = Object.freeze({
  kind: 'card_step_ended',
  title: 'The card step ended',
  message: 'No card was added before the card step ended, so no order was sent to the store. You can start again from the chat.',
  retry_hint: true,
  outcome_unknown: false,
});

/**
 * A2A: the checkout answered the setup that carried the card values, but not with something we could confirm. We never
 * asked for the order (the confirm goes out later, pivota-backend a2a_rail_worker.py `_checkout_confirm`), and that is all
 * we know ourselves: what reached the store rests on the rail's answer.
 */
const NOT_ASKED_CODES = new Set(['checkout_setup_incomplete', 'checkout_setup_unrecognised']);
const NOT_ASKED_COPY = Object.freeze({
  ...NOT_SUBMITTED_COPY,
  message: "The store's checkout couldn't be completed, so we did not ask for the order to be placed.",
});

/**
 * The rp_ rail's refusal reasons (`refusal_reason` on a `refused` row; pivota-backend services/reap_agentic_purchase.py
 * `_QUOTE_REFUSAL_KINDS`, `_preflight_refusal_reason`, `_cart_link_verdict`, `_single_variant_verdict`,
 * `_price_verdict`, `merchant_not_completable`, routes/agent_commerce_reap.py `duplicate_idempotency_key`, and the
 * client's resolution reasons, services/reap_agentic_client.py, which reach the column verbatim). Compound reasons
 * match on a segment (`ambiguous_on_axis:<axis>`, `value_has_no_option_id:<axis>`). `price_changed` is its own group.
 * The generic heads `search:`, `details:`, `options:`, `variant:` are matched only on a refused row (below).
 */
const REAP_REFUSAL_REASONS = Object.freeze([
  'merchant_not_completable', 'cart_link_rejected', 'card_payment_unavailable', 'quote_unfulfillable',
  'variant_unavailable', 'no_shipping_option', 'price_unverifiable', 'preflight_refused', 'cart_link_disabled',
  'cart_link_invalid', 'unverified_single_variant', 'duplicate_idempotency_key', 'resolve_failed',
  'cart_link_quote_unbuildable',
  'no_products_returned', 'no_product_name_supplied', 'merchant_not_in_results', 'no_exact_name_match',
  'ambiguous_name_match', 'product_id_not_in_reap_namespace', 'product_has_no_option_axes', 'variant_title_unusable',
  'no_variant_title_supplied', 'single_variant_product_has_no_variant_id', 'resolved_id_not_in_reap_namespace',
  'ambiguous_on_axis', 'duplicate_axis_name', 'label_too_long_to_compare', 'value_has_no_option_id',
]);
/** The client's compound refusal heads (`search:<reason>`, `details:<err>`, `options:<reason>`, `variant:<mismatch>`). */
const REAP_REFUSAL_HEADS = new Set(['search', 'details', 'options', 'variant']);
/**
 * Codes too generic to match on any other row, read ONLY on a refused rp_-rail row (all before the checkout create):
 * `invalid_request` (a `_row_scope` refusal), and the preflight witness's `preflight_interrupted` / `unverified`
 * (its `last_error_code` beside a refusal reason).
 */
const REAP_REFUSED_ONLY_CODES = new Set(['invalid_request', 'preflight_interrupted', 'unverified',
  // The quote verdict's and the cart-link verdict's own codes (`QuoteCheck(False, reason, code)`, `_cart_link_verdict`):
  // always beside a listed refusal reason, which decides the wording.
  'quote_adjustments_unsupported', 'quote_amounts_unreadable', 'quote_currency_mismatch', 'quote_items_mismatch',
  'quote_items_subtotal_mismatch', 'quote_no_shipping_option', 'quote_row_unverifiable', 'quote_shipping_not_reconciled',
  'quote_shipping_options_malformed', 'quote_total_not_reconciled', 'cart_link_quantity_mismatch']);
/** `cart_link_<reason>` (the cart-link verdict's run-time code), read on a refused row only. */
const REAP_REFUSED_ONLY_PREFIXES = Object.freeze(['cart_link_']);

const REASON_GROUPS = [
  {
    // Either rail, before any token, quote or checkout: the card the buyer added is not the kind they said they would pay
    // with, and nothing on that rail takes it (pivota-backend payment_programs.py `wrong_card`). Never another partner.
    kind: 'card_not_usable_here',
    codes: ['card_not_usable_here'],
    title: "This card can't be used here",
    message: 'Go back to the chat to choose another card.',
    retry_hint: true,
  },
  {
    kind: 'declined',
    codes: ['vic_authorization_declined'],
    title: 'The approval was declined',
    message: "Your card issuer didn't approve this purchase, so the order wasn't placed.",
    retry_hint: true,
  },
  {
    // A2A, after the confirm: the store did not take the payment, and the provider says that no order went through
    // (pivota-backend a2a_rail_worker.py `_ends_as_declined`: the system ended it, no person checked it). It says that no
    // order was placed, and nothing about charges: a bank may show a pending amount for some days.
    kind: 'payment_not_accepted',
    codes: ['checkout_payment_declined'],
    title: "Your payment didn't go through",
    message: "The store didn't accept the payment, so no order was placed. You can start again from the chat, with this card or another one.",
    retry_hint: true,
  },
  {
    kind: 'approval_timed_out',
    // `buyer_action_expired`: the approval page lapsed before the buyer approved (the paid step mints a token; nothing
    // is charged), e.g. `paid_sent:2:<variant>:buyer_action_expired`.
    codes: ['vic_authorization_expired', 'vic_authorization_overdue', 'vic_buyer_abandoned', 'buyer_action_expired'],
    title: 'The approval timed out',
    message: "The purchase wasn't approved in time, so the order wasn't placed.",
    retry_hint: true,
  },
  {
    // Reap's `approval_window_lapsed` is the backend's best reading, not a diagnosis (a late approval that then failed
    // reads the same): the copy says the order was not placed, and does not say the buyer failed to approve.
    kind: 'approval_timed_out',
    codes: ['approval_window_lapsed'],
    title: "The approval didn't go through in time",
    message: "The approval didn't go through in time, so the order wasn't placed. You can start again from the chat.",
    retry_hint: true,
  },
  {
    kind: 'card_not_added',
    codes: ['binding_refused', 'token_refused', 'token_failed', 'token_method_unavailable', 'method_not_listed',
      'vic_method_missing', 'card_binding_disabled', 'card_binding_expired'],
    title: "Your card couldn't be used",
    message: "The card couldn't be set up for this purchase, so the order wasn't placed.",
    retry_hint: true,
  },
  {
    // The card page ended without a card: a passkey not completed, or a card this browser already holds a passkey for,
    // added through another assistant (there the buyer is another buyer to the partner). One code for both.
    kind: 'card_not_added',
    codes: ['card_binding_failed'],
    title: "Your card wasn't added",
    message: "No order was placed and you weren't charged. Start again from the chat with a different card. If you've used this card with another AI assistant, you can also open the new link in another browser.",
    retry_hint: true,
  },
  {
    // The time on the provider's card page ran out without a card (pivota-backend db/a2a_rail_ledger.py, the sweep). It may have
    // told the buyer why; nothing told us.
    kind: 'card_not_added',
    codes: ['card_page_expired'],
    title: "Your card wasn't added",
    message: "No order was placed and you weren't charged. Start again from the chat, with this card or another one.",
    retry_hint: true,
  },
  {
    kind: 'price_changed',
    codes: ['price_changed', 'vic_quote_price_changed', 'vic_quote_mismatch', 'row_price_stale'],
    title: 'The price changed',
    message: "The store's price changed before the order was placed, so it wasn't placed.",
    retry_hint: true,
  },
  {
    // The backend sets no spending limit of its own as the target (the buyer approves the total, the card issuer
    // authorises it): these codes now mean a total the rail cannot take (a cap an operator set, or a number that
    // cannot be a price). The copy never says "allowed" or names a limit.
    kind: 'over_approved_amount',
    codes: ['vic_quote_over_limit', 'amount_over_limit'],
    title: "This total couldn't be approved here",
    message: "The store's total couldn't be approved through this checkout, so the order wasn't placed. Go back to the chat for other options.",
    retry_hint: false,
  },
  {
    // The rail's own refusals of the checkout (refusal_reason): plain refusal wording.
    kind: 'checkout_refused',
    // `buyer_approval_missing` (A2A, quoting -> refused): the rail minted a token with no buyer approval step, which
    // this flow never uses (`token_id_unstorable` beside it: that token's id could not be kept). Nothing was charged.
    // `checkout_ceiling_unconfigured` (A2A, quoting -> refused): no maximum can be built for the currency; before the
    // order is locked, so no token is asked for and nothing is ordered.
    codes: ['checkout_currency_unsupported', 'checkout_ceiling_over_cap', 'checkout_ceiling_over_rail_limit',
      'buyer_approval_missing', 'token_id_unstorable', 'checkout_ceiling_unconfigured'],
    title: "This purchase couldn't be started",
    message: "Our payment partner couldn't take this purchase. Go back to the chat for other options.",
    retry_hint: false,
  },
  {
    kind: 'not_purchasable',
    codes: ['merchant_not_eligible', 'merchant_disabled', 'merchant_not_purchasable', 'row_not_found', 'row_unpriced',
      'row_price_ambiguous', 'row_not_shopify', 'row_variant_unverified', 'row_variant_ambiguous',
      'row_currency_mismatch', 'seller_identity_unverified', 'currency_unsupported', 'vic_currency_unsupported',
      // The rp_ rail's pilot scope (`_row_scope`, quoting -> refused before the checkout create).
      'pilot_scope_invalid', 'pilot_scope_refused'],
    title: "This item can't be bought here right now",
    message: "This item can't be bought through AgenPaz at the moment. Nothing more needs to be done.",
    retry_hint: false,
  },
  {
    kind: 'details_needed',
    // A2A: `buyer_email_required` (opened -> refused, no email to bind a card), `contact_purged` (opened /
    // needs_payment_method -> failed, the contact was deleted after its retention), `token_payer_missing` (the token
    // needs the payer's name and email), `shipping_market_mismatch` (quoting / awaiting_authorization -> failed: the
    // address is in another market than the currency. A token may exist by then, so nothing here speaks of one).
    codes: ['invalid_address', 'consent_required', 'vic_contact_missing', 'buyer_email_missing', 'buyer_email_required',
      'contact_purged', 'token_payer_missing', 'shipping_market_mismatch'],
    title: 'Some details were missing',
    message: 'The store needs a bit more information. Go back to the chat to check your details.',
    retry_hint: true,
  },
  // ---- definite pre-order endings (every write site checked: docs/agenpas.md, "Final states") ----
  {
    // A2A `attempts_exhausted` (opened -> failed); rp_-rail `attempts_exhausted` and `contact_reentry_lapsed` (both SQL
    // statements require `checkout_dispatch_key IS NULL`: no checkout was ever sent).
    kind: 'not_started',
    // A2A `approval_consent_missing` (quoting -> failed): the approval's terms were never accepted; no token was asked for.
    codes: ['attempts_exhausted', 'contact_reentry_lapsed', 'approval_consent_missing'],
    title: "This purchase didn't go through",
    message: "It couldn't be completed, so nothing was ordered or charged. You can start again from the chat.",
    retry_hint: true,
  },
  {
    // A2A `shipping_address_expired` (opened -> expired): the address step lapsed.
    kind: 'address_timed_out',
    codes: ['shipping_address_expired'],
    title: 'This purchase expired',
    message: "The shipping address wasn't given in time, so nothing was ordered or charged. You can start again from the chat.",
    retry_hint: true,
  },
  {
    // A2A `card_consent_expired` (expired): the card step's terms were not accepted in time (no card
    // page was kept for the buyer, and no store step had begun).
    kind: 'terms_timed_out',
    codes: ['card_consent_expired'],
    title: 'This purchase expired',
    message: "The terms weren't accepted in time, so nothing was ordered.",
    retry_hint: true,
  },
  {
    // A2A `shipping_country_unsupported` (the owner's words, 12-01): the purchase's market was switched off after it
    // opened. The worker ends it before any new call, `opened` -> refused or `needs_payment_method` -> failed, and never
    // a row with a payment token, so nothing was ordered or charged.
    kind: 'market_closed',
    codes: ['shipping_country_unsupported'],
    title: "This purchase can't be completed",
    message: "We can't deliver this order to your country right now, so it has ended. Nothing was ordered and nothing was charged.",
    retry_hint: false,
  },
  {
    // A2A `shipping_address_not_collected` (expired): the row waited for the address when collection was turned off.
    kind: 'address_not_collected',
    codes: ['shipping_address_not_collected'],
    title: "This purchase didn't go through",
    message: "We can't take the shipping address here any more, so nothing was ordered or charged. Go back to the chat to start again.",
    retry_hint: true,
  },
  {
    // The rp_-rail expiry sweep's code for rows that never reached a payment (no checkout id, no dispatch key).
    kind: 'expired_unused',
    codes: ['hosted_url_expired'],
    title: 'This purchase expired',
    message: "It wasn't completed in time, so nothing was ordered or charged. You can start again from the chat.",
    retry_hint: true,
  },
  {
    // The A2A sweep's `stale` (no pending write, never `paying`): no order was asked for. It also ends a purchase whose
    // payment token was already issued, so whether anything was charged is not ours to say.
    kind: 'expired_unused',
    codes: ['stale'],
    title: 'This purchase expired',
    message: "It wasn't completed in time, so nothing was ordered. You can start again from the chat.",
    retry_hint: true,
  },
  {
    // rp_-rail refusals (resolving / quoting -> refused, every one before the checkout create's dispatch): the item, the
    // cart link or the quote could not be taken as asked.
    kind: 'refused_before_order',
    codes: REAP_REFUSAL_REASONS,
    title: "This purchase couldn't be started",
    message: "The store couldn't take this purchase as it was asked for, so nothing was ordered or charged. Go back to the chat for other options.",
    retry_hint: false,
  },
  {
    kind: 'offer_code_refused',
    codes: ['invalid_offer_code', 'offer_code_malformed', 'offer_code_rejected'],
    title: "The discount code couldn't be used",
    message: "The discount code wasn't accepted, so the purchase wasn't started and nothing was charged. Go back to the chat to try again without it.",
    retry_hint: true,
  },
];
const REASON_BY_CODE = new Map();
for (const group of REASON_GROUPS) {
  for (const code of group.codes) REASON_BY_CODE.set(code, group);
}

const GENERIC_BY_STATE = Object.freeze({
  failed: {
    kind: 'failed',
    title: "This purchase didn't complete",
    message: 'Go back to the chat for the latest on this purchase.',
    retry_hint: false,
  },
  refused: {
    kind: 'refused',
    title: "This purchase couldn't be started",
    message: "The store or our payment partner couldn't accept this purchase. Go back to the chat for other options.",
    retry_hint: false,
  },
  expired: {
    kind: 'expired',
    title: 'This purchase expired',
    message: "It wasn't completed in time. Go back to the chat to check on it or to start again.",
    retry_hint: true,
  },
});

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

const SEGMENT_RE = /^[a-z0-9_]{1,64}$/;
/** Step prefixes: bookkeeping, never matched against any list. */
const BOOKKEEPING_SEGMENTS = new Set(['paid_sent', 'bound_sent']);

/** Every well-formed segment of every code: lower-cased, split on ':', step prefixes skipped. A field holding a
 * list of codes is read as those codes (one level). */
function codeSegments(codes) {
  const out = [];
  const flat = (Array.isArray(codes) ? codes : []).flatMap((c) => (Array.isArray(c) ? c : [c]));
  for (const code of flat) {
    if (typeof code !== 'string' || code.length > 512) continue;
    for (const part of code.toLowerCase().split(':')) {
      const seg = part.trim();
      if (SEGMENT_RE.test(seg) && !BOOKKEEPING_SEGMENTS.has(seg)) out.push(seg);
    }
  }
  return out;
}

function isExplicit(seg) {
  return FAILED_CODES.has(seg) || HELD_CODES.has(seg) || PARKED_CODES.has(seg) || REASON_BY_CODE.has(seg)
    || COMPLETED_REFERENCE_CODES.has(seg) || PROGRESS_CODES.has(seg)
    || POST_CHECKOUT_GENERIC_CODES.has(seg) || REAP_PROGRESS_CODES.has(seg) || FINAL_CHECKING_CODES.has(seg);
}

/** A code the explicit lists do not name, with the hold shape or the `reap_` prefix (an unlisted Reap code). */
function isHoldShaped(seg) {
  return !isExplicit(seg) && (OUTCOME_UNKNOWN_SHAPE_RE.test(seg) || seg.startsWith(REAP_UNLISTED_PREFIX));
}

/** What the codes say, by the precedence above: 'failed' | 'held' | a named group | 'generic' | 'shape_unknown' | null. */
function classify(segments) {
  if (segments.some((seg) => HELD_CODES.has(seg))) return { kind: 'held' };
  if (segments.some((seg) => FINAL_CHECKING_CODES.has(seg))) return { kind: 'final_checking' };
  // A code that says a checkout may have existed keeps a FAILED code from claiming "no order was sent".
  if (segments.some((seg) => FAILED_CODES.has(seg)) && !segments.some((seg) => POST_CHECKOUT_CODES.has(seg))) return { kind: 'failed' };
  const named = segments.map((seg) => REASON_BY_CODE.get(seg)).find(Boolean);
  if (named) return { kind: 'named', group: named };
  if (segments.some((seg) => POST_CHECKOUT_GENERIC_CODES.has(seg))) return { kind: 'generic' };
  if (segments.some(isHoldShaped)) return { kind: 'shape_unknown' };
  return null;
}

/** True when the codes, by the precedence above, say the outcome is unknown (held, or hold-shaped). */
function isOutcomeUnknownCode(code) {
  const c = classify(codeSegments(Array.isArray(code) ? code : [code]));
  return Boolean(c) && (c.kind === 'held' || c.kind === 'shape_unknown' || c.kind === 'final_checking');
}

/** The refusal group a refused row's compound client reason names by its head (`options:<reason>`, ...), or null. */
function refusalHeadGroup(codes) {
  const flat = (Array.isArray(codes) ? codes : []).flatMap((c) => (Array.isArray(c) ? c : [c]));
  const named = flat.some((code) => {
    if (typeof code !== 'string') return false;
    const head = code.trim().toLowerCase().split(':')[0];
    return REAP_REFUSAL_HEADS.has(head) || REAP_REFUSED_ONLY_PREFIXES.some((p) => head.startsWith(p))
      || codeSegments([code]).some((seg) => REAP_REFUSED_ONLY_CODES.has(seg));
  });
  return named ? REASON_BY_CODE.get(REAP_REFUSAL_REASONS[0]) : null;
}

/**
 * True when a final code is on an explicit list for that state (any segment), or, on a refused row, has a known
 * client refusal head. The terminal-code parity test holds every code the backend writes to this.
 */
function isKnownFinalCode(state, code) {
  if (typeof code !== 'string') return false;
  if (codeSegments([code]).some((seg) => isExplicit(seg))) return true;
  return state === 'refused' && refusalHeadGroup([code]) !== null;
}

/**
 * The plain-language outcome for the state, from its codes:
 *   failed / refused / expired  -> by the precedence above
 *   ANY state not yet final     -> the checking wording while held (an EXPLICIT HELD code before placing; held or
 *                                  hold-shaped from placing on): the page then shows no buyer step at all (a held
 *                                  VIC row can still be in awaiting_buyer_authorization);
 *                                  else, while parked: "Getting things ready…", except in placing, where a confirm may
 *                                  already have gone out, so the checking wording; else null
 *   completed                   -> null
 */
// Before `placing` the buyer may still have a step to take, and the backend's own READ-RETRY codes have the hold shape
// (`vic_status:unrecognised`, `paid_sent:<n>:await:await_answer_unrecognised`, `vic_quote:unrecognised:<n>`); one of
// them sticks on the row for the whole approval window. So there, only an EXPLICIT HELD code drops the step: the shape
// fallback applies from `placing` on (where a confirm may have gone out) and in final states.
const PRE_PLACING_STATES = new Set(['routing', 'needs_payment_method', 'locking', 'awaiting_buyer_authorization', 'needs_shipping_address', 'unknown']);

/**
 * True when a code is on the purchase that the gateway does not recognise at all: none of its segments is on an
 * explicit list or has the hold shape (a brand-new code, a malformed or oversized one, a bare `paid_sent:<n>:<v>`).
 * Nothing known says the order was not placed, so from `placing` on and in final states it is read as "checking".
 */
function hasUnrecognisedCode(codes) {
  const flat = (Array.isArray(codes) ? codes : []).flatMap((c) => (Array.isArray(c) ? c : [c]));
  return flat.some((code) => {
    if (typeof code !== 'string' || code.trim() === '') return false;
    return !codeSegments([code]).some((seg) => isExplicit(seg) || OUTCOME_UNKNOWN_SHAPE_RE.test(seg));
  });
}

function outcomeFor(state, codes) {
  const segments = codeSegments(codes);
  const c = classify(segments);
  // Only when nothing on any list (or of the hold shape) decides: explicit lists and the shape keep their precedence.
  const unrecognised = !c && hasUnrecognisedCode(codes);
  if (!TERMINAL_STATES.has(state)) {
    const preplacing = PRE_PLACING_STATES.has(state);
    const held = c && c.kind === 'held'
      && (!preplacing || segments.some((seg) => HELD_CODES.has(seg) && !PRE_PLACING_SOFT_HELD_CODES.has(seg)));
    if (held || (c && (c.kind === 'shape_unknown' || c.kind === 'final_checking') && !preplacing)) return { ...HELD_COPY };
    // Before placing an unrecognised code changes nothing: the buyer's step stays.
    if (unrecognised && !preplacing && !segments.some((seg) => PARKED_CODES.has(seg))) return { ...HELD_COPY };
    if (segments.some((seg) => PARKED_CODES.has(seg))) return state === 'placing' ? { ...HELD_COPY } : { ...PARKED_COPY };
    return null;
  }
  if (!GENERIC_BY_STATE[state]) return null;
  // `refused` and `expired` end a purchase BEFORE any money step on both rails (every write site checked against the
  // backend source: docs/agenpas.md, "Final states"). There only an explicit HELD or FINAL_CHECKING code reads
  // "checking"; a hold-shaped or unrecognised code reads the state's own wording. `failed` (which can follow a confirm)
  // keeps the checking wording for both.
  const definite = state === 'refused' || state === 'expired';
  if (c && c.kind === 'final_checking') return { ...OUTCOME_UNKNOWN_COPY };
  if (c && c.kind === 'failed') {
    // HELD has already won above if any hold code is present. "You weren't charged" is said ONLY when nothing else on
    // the purchase is even hold-SHAPED: a claim that strong needs a clean record; otherwise, the checking wording.
    // A refunded order was paid: it beats every other FAILED code, which say that nothing was.
    if (segments.some((seg) => OPERATOR_REFUNDED_CODES.has(seg))) {
      return segments.some(isHoldShaped) ? { ...OUTCOME_UNKNOWN_COPY } : { ...REFUNDED_COPY };
    }
    const declined = segments.some((seg) => OPERATOR_DECLINED_CODES.has(seg));
    if (declined || segments.some((seg) => OPERATOR_NOT_CHARGED_CODES.has(seg))) {
      const holdShaped = segments.some(isHoldShaped);
      if (holdShaped) return { ...OUTCOME_UNKNOWN_COPY };
      return declined ? { ...DECLINED_COPY } : { ...NOT_CHARGED_COPY };
    }
    // Only when no other FAILED code is there: some of those follow a confirm, where "we did not ask" would be false.
    const failedSegs = segments.filter((seg) => FAILED_CODES.has(seg));
    // Keep hold and post-checkout precedence. Additional diagnostics do
    // not turn a card setup issue into a claim about the merchant.
    if (segments.includes('duplicate_purchase')) return { ...NOT_SUBMITTED_COPY, title: 'You may already have an order for this item',
      message: 'Another purchase of this item may already have gone through, so this one was closed and nothing was sent to the store for it. See the chat for the other one.' };
    if (segments.includes('token_request_unresolved')) return { ...NOT_SUBMITTED_COPY,
      title: 'Card setup could not be confirmed', message: 'No order was sent to the store. Do not retry while payment setup is under review.' };
    if (segments.includes('vic_eligibility_unknown')) return { ...NOT_SUBMITTED_COPY,
      title: 'Card eligibility unconfirmed', message: 'We could not verify this card for AgenPaz. No order was sent.' };
    if (segments.includes('vic_card_ineligible')) return { ...NOT_SUBMITTED_COPY,
      title: 'This card is ineligible', message: 'Choose another card for AgenPaz. No order was sent.' };
    if (segments.some((seg) => CARD_CANNOT_PAY_CODES.includes(seg))) return { ...NOT_SUBMITTED_COPY,
      title: "This card can't be used here", message: 'No order was placed. You can start again from the chat with another card.', retry_hint: true };
    if (segments.some((seg) => MC_SETUP_FAILED_CODES.includes(seg))) return { ...NOT_SUBMITTED_COPY,
      title: "Your Mastercard couldn't be used", message: 'No order was placed. You can start again from the chat with another card.', retry_hint: true };
    if (segments.includes('mc_checkout_disabled')) return { ...NOT_SUBMITTED_COPY,
      title: "Mastercard isn't available right now", message: 'No order was placed. You can start again from the chat with another card.', retry_hint: true };
    if (segments.includes('token_currency_unmeasured')) return { ...NOT_SUBMITTED_COPY,
      title: "This card can't pay in this currency", message: 'No order was placed. Go back to the chat for other options.' };
    if (segments.includes('checkout_live_proof_refused')) return { ...NOT_SUBMITTED_COPY,
      title: 'We stopped before ordering', message: "A final check on the store's checkout didn't pass, so no order was placed. Go back to the chat for other options." };
    // No retry offered: a cart may have been left at the store.
    if (segments.includes('guest_cart_unavailable')) return { ...NOT_SUBMITTED_COPY,
      title: "The store's cart couldn't be set up", message: "We couldn't prepare this item at the store, so no order was placed. Go back to the chat for other options." };
    if (segments.includes('guest_cart_relay_required')) return { ...NOT_SUBMITTED_COPY,
      title: "This item can't be bought here right now", message: 'No order was placed. Go back to the chat for other options.' };
    if (segments.some(seg => ['token_refused', 'token_failed', 'token_method_unavailable', 'token_answer_unrecognised',
      'token_mismatch', 'checkout_card_unavailable', 'checkout_token_unavailable'].includes(seg))) return {
      ...NOT_SUBMITTED_COPY, title: 'Card setup did not finish', message: 'AgenPaz could not finish setting up the card for this purchase.' };
    if (failedSegs.every((seg) => NOT_ASKED_CODES.has(seg))) return { ...NOT_ASKED_COPY };
    // The card step ran out (and nothing else failed): say so, not "the store's checkout".
    if (failedSegs.every((seg) => CARD_STEP_ENDED_CODES.has(seg))) return { ...CARD_STEP_ENDED_COPY };
    return { ...NOT_SUBMITTED_COPY };
  }
  if (c && (c.kind === 'held' || (c.kind === 'shape_unknown' && !definite))) return { ...OUTCOME_UNKNOWN_COPY };
  // An unrecognised code on a failed purchase: the checking wording, never "no order was sent", never a retry.
  if (unrecognised && !definite) return { ...OUTCOME_UNKNOWN_COPY };
  const headGroup = state === 'refused' && (!c || c.kind === 'shape_unknown') ? refusalHeadGroup(codes) : null;
  if (headGroup) {
    const { codes: _codes, ...copy } = headGroup;
    return { ...copy, outcome_unknown: false };
  }
  if (c && c.kind === 'named') {
    const { codes: _codes, ...copy } = c.group;
    return { ...copy, outcome_unknown: false };
  }
  return { ...GENERIC_BY_STATE[state], outcome_unknown: false };
}

/**
 * The screen the page shows. `state` is the unified state; `actionKind` the vetted action's kind, or null.
 *   routing                          -> preparing
 *   needs_payment_method             -> add_card
 *   locking                          -> confirming_total (the merchant prices the exact cart; nothing approved yet),
 *                                       or choose_card while the backend's card_choice waits on the buyer (flag on)
 *   awaiting_buyer_authorization     -> approve
 *   placing                          -> placing, or authenticate while the bank's check page is offered, or
 *                                       outcome_unknown (NOT terminal: polling goes on) while a hold code is set
 *   ANY state with a held (or hold-shaped) code -> outcome_unknown, with the buyer step dropped
 *   any non-terminal with a parked code (and no action to take) -> parked (NOT terminal)
 *   completed                        -> done
 *   failed / refused / expired       -> failed / refused / expired, or outcome_unknown for a held code
 *   anything else                    -> unknown (keep polling; claim nothing)
 */
function screenFor(state, { actionKind = null, outcome = null } = {}) {
  // Held, in any state: the checking screen, never a buyer step.
  if (outcome && outcome.outcome_unknown) return 'outcome_unknown';
  if (outcome && outcome.kind === 'parked' && !actionKind) return 'parked';
  switch (state) {
    case 'routing': return 'preparing';
    case 'needs_payment_method': return 'add_card';
    case 'locking': return 'confirming_total';
    case 'awaiting_buyer_authorization': return 'approve';
    case 'needs_shipping_address': return 'preparing';
    case 'placing':
      if (outcome && outcome.outcome_unknown) return 'outcome_unknown';
      return actionKind === 'authenticate' ? 'authenticate' : 'placing';
    case 'completed': return 'done';
    case 'failed':
    case 'refused':
    case 'expired':
      return outcome && outcome.outcome_unknown ? 'outcome_unknown' : state;
    default: return 'unknown';
  }
}

// ---- the card the purchase pays with ------------------------------------------------------------------------------
//
// The backend's top-level `payment_card = {network, last4}` (pivota-backend docs/agent_purchases_routes.md, behind its
// AGENPAS_PAYMENT_CARD_ENABLED): the two display attributes of the card a BOUND checkout pays with. Read only from the
// top level (never `detail`), shown only on the approval screen and on "Your order is placed": a card the purchase may
// still not use (before its checkout), or on a held / stopped purchase, is never named. The network becomes a label
// from this fixed list (the partner's word is never shown as is); an unknown one is "Card". No field at all without
// exactly four digits.
const CARD_SCREENS = new Set(['approve', 'done']);
const LAST4_RE = /^[0-9]{4}$/;
const CARD_NETWORK_LABELS = Object.freeze({
  visa: 'Visa',
  mastercard: 'Mastercard',
  mc: 'Mastercard',
  amex: 'American Express',
  americanexpress: 'American Express',
  discover: 'Discover',
  jcb: 'JCB',
  unionpay: 'UnionPay',
  cup: 'UnionPay',
  diners: 'Diners Club',
  dinersclub: 'Diners Club',
});

function cardLabelFor(network) {
  const key = typeof network === 'string' ? network.toLowerCase().replace(/[\s_-]+/g, '') : '';
  return Object.prototype.hasOwnProperty.call(CARD_NETWORK_LABELS, key) ? CARD_NETWORK_LABELS[key] : 'Card';
}

/** The kinds of card the buyer may add now: the backend's `card_networks` (pivota-backend, behind its
 * AGENPAS_CARD_KIND_ENABLED), each with its name from the list above. One with no name here is left out. */
const CARD_NETWORK_RE = /^[a-z]{2,24}$/;
function cardNetworksFor(raw) {
  const out = [];
  for (const network of Array.isArray(raw) ? raw : []) {
    if (typeof network !== 'string' || !CARD_NETWORK_RE.test(network) || out.some((n) => n.network === network)) continue;
    const label = cardLabelFor(network);
    if (label !== 'Card') out.push({ network, label });
  }
  return out;
}

function paymentCardFor(raw, screen) {
  if (!CARD_SCREENS.has(screen) || !isPlainObject(raw)) return null;
  const last4 = typeof raw.last4 === 'string' ? raw.last4 : '';
  if (!LAST4_RE.test(last4)) return null;
  return { label: cardLabelFor(raw.network), last4 };
}

// ---- the buyer's card choice (AGENPAS_CARD_PICKER_ENABLED) --------------------------------------------------------
//
// The backend's top-level `card_choice = {confirmed, expires_at, cards: [{handle, network, last4, added_at, selected}]}`
// (pivota-backend docs/agent_purchases_routes.md, behind its AGENPAS_CARD_PICKER_ENABLED): an A2A purchase whose order is
// locked waits for the buyer to confirm the card BEFORE any token is asked for. Read only from the top level (never
// `detail`). Every card is checked again and never repaired: one bad card (a handle out of shape, or no four digits:
// two cards the buyer cannot tell apart are no choice), two selected, or a deadline already passed, and there is no
// choice at all (the page then says "not available right now", never a spinner). `handle` names the card for this purchase only
// (never the rail's card id); the network becomes a label from the fixed list above; `added_on` is a real calendar
// date (YYYY-MM-DD) or null.
const CARD_HANDLE_RE = /^[0-9a-f]{24}$/;
const CARD_CHOICE_MAX = 10;
const CARD_ADDED_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:[T ]|$)/;

/** How many more card pages one purchase opens at most (pivota-backend a2a_rail_worker.py CARD_PAGE_RETRIES). */
const CARD_PAGES_AGAIN_MAX = 2;

/** `card_page_again`: whether the buyer may ask for another card page than the one they are on, and which one that is. Or null. */
function cardPageAgainFor(raw) {
  if (!isPlainObject(raw) || !Number.isInteger(raw.number) || raw.number < 0 || raw.number > CARD_PAGES_AGAIN_MAX) return null;
  return ['yes', 'asked', 'no'].includes(raw.again) ? { number: raw.number, again: raw.again } : null;
}

function cardChoiceFor(raw, nowMs) {
  if (!isPlainObject(raw) || !Array.isArray(raw.cards)) return null;
  // A buyer with no card yet (the backend's exact `first_card`): the same choice with nothing saved to show, only a card to add.
  if (raw.first_card === true) {
    const due = isoOrNull(raw.expires_at, nowMs);
    if (raw.cards.length || raw.confirmed === true || !due.iso || due.past) return null;
    return { confirmed: false, first_card: true, ...(raw.new_card === true ? { new_card: true } : {}), cards: [] };
  }
  if (raw.cards.length < 1 || raw.cards.length > CARD_CHOICE_MAX) return null;
  const cards = [];
  const late = new Set();
  const seen = new Set();
  for (const c of raw.cards) {
    if (!isPlainObject(c) || typeof c.handle !== 'string' || !CARD_HANDLE_RE.test(c.handle) || seen.has(c.handle)) return null;
    seen.add(c.handle);
    if (typeof c.last4 !== 'string' || !LAST4_RE.test(c.last4)) return null;
    const last4 = c.last4;
    if (c.late === true) late.add(c.handle);
    const match = typeof c.added_at === 'string' ? CARD_ADDED_RE.exec(c.added_at) : null;
    // A real calendar date only (2026-02-31 is none).
    const added = match && new Date(Date.UTC(+match[1], +match[2] - 1, +match[3])).getUTCDate() === +match[3] ? match : null;
    cards.push({
      handle: c.handle,
      label: cardLabelFor(c.network),
      last4,
      added_on: added ? `${added[1]}-${added[2]}-${added[3]}` : null,
      selected: c.selected === true,
    });
  }
  const selectedCount = cards.filter((c) => c.selected).length;
  // A newly added method can be absent from the previous saved-card list.
  if (selectedCount !== 1 && !(raw.choose_another === true && selectedCount === 0)) return null;
  const confirmed = raw.confirmed === true;
  if (!confirmed) {
    const expires = isoOrNull(raw.expires_at, nowMs);
    if (!expires.iso || expires.past) return null;
  }
  // The purchase has asked for as many new cards as it may: the page offers none any more.
  const spent = raw.new_card_spent === true && !confirmed ? { new_card_spent: true } : {};
  if (raw.choose_another === true) {
    if (confirmed || raw.new_card === true) return null;
    const alternatives = cards.filter(c => !c.selected);
    // Never a card that was added after the buyer went back to the saved ones (`late`): only the buyer picks that one.
    const first = alternatives.find((c) => !late.has(c.handle));
    if (first) first.selected = true;
    return { confirmed, choose_another: true, ...spent, cards: alternatives };
  }
  // The buyer asked to add a new card (the backend's `new_card`): the page waits for the card page.
  return raw.new_card === true && !confirmed ? { confirmed, new_card: true, cards } : { confirmed, ...spent, cards };
}

// ---- the address, before the approval (AGENPAS_SHIP_TO_ENABLED) ----------------------------------------------------
//
// The backend's top-level `ship_to` (pivota-backend services/payment_orchestration/a2a_ship_to, behind its flag of the same
// name): the name and address an A2A purchase's checkout would be sent. Read only from the top level (never `detail`), only
// these fields, each its own value: nothing is joined, so one field cannot run into the next. Control, format (bidi,
// zero-width) and the like are each shown as U+FFFD, never dropped: the buyer sees that something was there. A missing
// required field, a value with no letter or digit, one over the checkout's own limit (pivota-backend a2a_rail
// `_CHECKOUT_SHIPPING_MAX`; never cut: the buyer would approve an address that is not the one shown) or a country off the
// list is no address at all, and then the approval offers nothing (an optional line of "-" or "#" alone included). The list is
// the A2A rail's own markets (pivota-backend a2a_markets.MARKETS). And only for a page that says it draws it
// (`pageShowsShipTo`, the header of the page's own requests): a page loaded before this one would get the button and draw no
// address.
const SHIP_TO_MAX_CHARS = 256;
const SHIP_TO_FIELDS = Object.freeze(['first_name', 'last_name', 'line1', 'line2', 'city', 'region', 'postal_code']);
const SHIP_TO_REQUIRED = Object.freeze(['first_name', 'last_name', 'line1', 'city']);
// Also what a reader cannot see though it is a letter, a mark or a symbol (the Hangul fillers, the variation selectors, the
// braille blank, the null notehead): replaced BEFORE the letter test, or a name of nothing but them would pass. The backend
// holds the same set (pivota-backend services/payment_orchestration/a2a_ship_to; tests/fixtures/agenpas_ship_to_text.json is
// in both repos). One exception: a single joiner (U+200C, U+200D) between two letters of a script that is written with it
// (Persian, the Indic scripts; a mark may stand on the first letter) is part of the name and stays. It is no letter, so it never
// makes a name of nothing.
const JOINING = ['Arabic', 'Syriac', 'Nko', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada',
  'Malayalam', 'Sinhala', 'Khmer', 'Myanmar'].map((name) => `\\p{Script=${name}}`).join('');
const JOINED_LETTER = `(?=\\p{L})[${JOINING}]`;
const SHIP_TO_REPLACED_RE = new RegExp(`(?!(?<=${JOINED_LETTER}\\p{M}*)[\\u200C\\u200D]${JOINED_LETTER})`
  + '[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\u2800\\u{1D159}\\u{13441}\\u{13442}]', 'gu');
const SHIP_TO_COUNTRIES = new Map([['US', 'United States'], ['CA', 'Canada'], ['AU', 'Australia'], ['NZ', 'New Zealand'],
  ['SG', 'Singapore'], ['JP', 'Japan'], ['KR', 'South Korea'], ['TW', 'Taiwan'], ['HK', 'Hong Kong']]);

/** One value as the page draws it, or null when nothing of it can be read. */
function drawnText(value) {
  if (typeof value !== 'string' || [...value].length > SHIP_TO_MAX_CHARS) return null;
  const text = value.replace(/[\t\n\v\f\r]+/g, ' ').replace(SHIP_TO_REPLACED_RE, '\uFFFD').replace(/\s+/gu, ' ').trim();
  return /[\p{L}\p{N}]/u.test(text) ? text : null;
}

function shipToFor(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  for (const field of SHIP_TO_FIELDS) {
    const value = Object.prototype.hasOwnProperty.call(raw, field) ? raw[field] : undefined;
    if (value === undefined || value === null) {
      if (SHIP_TO_REQUIRED.includes(field)) return null;
      continue;
    }
    const text = drawnText(value);
    if (text === null) return null;
    out[field] = text;
  }
  const country = typeof raw.country === 'string' ? SHIP_TO_COUNTRIES.get(raw.country) : undefined;
  if (!country) return null;
  out.country = country;
  return out;
}

// ---- the agent's name ---------------------------------------------------------------------------------------------
//
// The backend's top-level `agent_display_name` (pivota-backend docs/agent_purchases_routes.md): a name set by hand,
// else the agent's developer-portal name after the backend's block list, lookalike and rename checks (backend only;
// not repeated here). Read only from the top level (never `detail`). The same shape the backend checks
// (db/agents.clean_buyer_display_name), checked again here and NEVER repaired: a name that fails is no member at all,
// so the checkout context stays generic. 1-64 code points, NFC, no surrounding space, the only space
// U+0020 and never two in a row, no control / format (bidi, zero-width) / surrogate / private-use / unassigned code
// point or line / paragraph separator, at least one letter or digit.
const AGENT_NAME_MAX_CHARS = 64;
const AGENT_NAME_REFUSED_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;
const AGENT_NAME_BAD_SPACE_RE = /[^\S ]| {2}/u;
const AGENT_NAME_LETTER_RE = /[\p{L}\p{N}]/u;

function agentDisplayNameFor(raw) {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim()) return null;
  if ([...raw].length > AGENT_NAME_MAX_CHARS || raw.normalize('NFC') !== raw) return null;
  if (AGENT_NAME_REFUSED_RE.test(raw) || AGENT_NAME_BAD_SPACE_RE.test(raw)) return null;
  return AGENT_NAME_LETTER_RE.test(raw) ? raw : null;
}

function cleanText(value) {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const out = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!out) return null;
  return out.length > MAX_TEXT_CHARS ? `${out.slice(0, MAX_TEXT_CHARS - 1)}…` : out;
}

function minor(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isoOrNull(value, nowMs) {
  if (typeof value !== 'string') return { iso: null, past: false };
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return { iso: null, past: false };
  return { iso: new Date(t).toISOString(), past: t <= nowMs };
}

function containsCardNumber(text) {
  // Match the ledger's Luhn check without rejecting every long numeric order ID.
  const candidates = text.match(/(?<!\d)\d(?:[ +\-]?\d){13,18}(?!\d)/g) || [];
  return candidates.some(candidate => {
    const digits = candidate.replace(/\D/g, '');
    let sum = 0;
    for (let i = digits.length - 1; i >= 0; i--) {
      const n = Number(digits[i]) * ((digits.length - i) % 2 ? 1 : 2);
      sum += n > 9 ? n - 9 : n;
    }
    return sum % 10 === 0;
  });
}

function inspectOrderUrl(value) {
  const decoded = decodeURIComponent(value);
  return (/%[0-9a-f]{2}/i.test(decoded) ? decodeURIComponent(decoded) : decoded).normalize('NFKC');
}

// Any order path, even without a query string, may itself grant access.
// Only the independent Shop sign-in identifies a buyer on this surface.
// Check the unified receipt's identity again before using the session.
function shopReceiptMatches(src, detail, purchaseId, merchantDomain) {
  if (src.rail !== 'shop_pay' || hasA2aMarker(src, purchaseId) ||
      typeof src.purchase_id !== 'string' || !/^pp_[0-9a-f]{24}$/.test(src.purchase_id) ||
      typeof src.rail_purchase_id !== 'string' || !/^sp_[0-9a-f]{24}$/.test(src.rail_purchase_id) ||
      (purchaseId !== src.purchase_id && purchaseId !== src.rail_purchase_id) ||
      detail.id !== src.rail_purchase_id || detail.merchant_domain !== merchantDomain ||
      detail.state !== 'completed' || src.rail_state !== 'completed') return false;
  return [src, detail].every(v =>
    (v.rail == null || v.rail === 'shop_pay') &&
    (v.status == null || v.status === 'completed') && (v.rail_state == null || v.rail_state === 'completed') &&
    !v.reconciliation_required && v.retry_allowed !== false && !v.next_action && !v.action &&
    !v.buyer_step && !v.buyer_action && !v.page_step && !v.card_choice && !v.card_choice_required &&
    !v.hosted_url && !v.requires_action && !v.shipping_address_required);
}

function merchantOrderUrlAllowed(url, merchantDomain) {
  if (typeof url !== 'string' || url.length > 2048 || !merchantDomain) return false;
  // Refuse a malformed authority before the URL parser can repair it (empty user info,
  // missing slashes, backslashes, percent-encoded hosts or a stripped control character).
  if (/[\x00-\x20\\\x7f]/.test(url) || /%(?![a-f0-9]{2})/i.test(url)) return false;
  const authority = /^https:\/\/([a-z0-9.-]+)(?::443)?(?:[/?#]|$)/i.exec(url);
  if (!authority) return false;
  let u;
  try {
    encodeURI(url); // Reject lone surrogates before URL replaces them.
    u = new URL(url);
    const decoded = inspectOrderUrl(url);
    if (containsCardNumber(decoded) ||
        /[?&#;](?:[di]?cv[cvn]2?|davv|dtvc|[df]?pan|card[_-]?number|security[_-]?code|(?:token|payment)?cryptogram)=/i.test(decoded)) return false;
    const path = normalizePath(inspectOrderUrl(u.pathname).replace(/\\/g, '/')).toLowerCase();
    if (/\/(?:cart|basket|pay|payment|payments)(?:\/|$)/.test(path)) return false;
    if (/\/checkouts?(?:\/|$)/.test(path) &&
        !/\/(?:thank[-_]you|order-received|order-status|status|confirmation)(?:\/|$)/.test(path)) return false;
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port !== '' && u.port !== '443')) return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (host !== authority[1].toLowerCase().replace(/\.$/, '') || host.length > 253 || !DOMAIN_RE.test(host)
    || /\.(?:\d+|localhost|local|internal)$/.test(host)) return false;
  return host === merchantDomain || host.endsWith(`.${merchantDomain}`);
}

/**
 * The rail a body is on: 'reap' when ANY of its fields says so (fail closed), then 'shop_pay' (pivota-backend ADR-036)
 * only when NO field says another rail, then 'a2a', or null.
 */
function railOf(src, detail, purchaseId) {
  const ids = [src.rail_purchase_id, detail.id, purchaseId].filter((v) => typeof v === 'string');
  if (src.rail === 'reap' || detail.rail === 'reap' || ids.some((v) => v.startsWith('rp_'))) return 'reap';
  const saysShopPay = src.rail === 'shop_pay' || detail.rail === 'shop_pay' || ids.some((v) => v.startsWith('sp_'));
  const saysA2aToo = src.rail === 'a2a' || detail.rail === 'a2a' || ids.some((v) => v.startsWith('ap_'));
  if (saysShopPay) return saysA2aToo ? null : 'shop_pay';
  if (src.rail === 'a2a' || ids.some((v) => v.startsWith('ap_'))) return 'a2a';
  return null;
}

/** The store's escalation page on the Shop Pay rail: https, default port, no credentials, on the store, www or shop.app. */
function shopPayStepUrlAllowed(url, merchantDomain) {
  if (typeof url !== 'string' || url.length > 4096 || !merchantDomain) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port !== '' && u.port !== '443')) return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const apex = merchantDomain.startsWith('www.') ? merchantDomain.slice(4) : merchantDomain;
  return host === apex || host === `www.${apex}` || SHOP_PAY_STEP_HOSTS.includes(host);
}

/** Any of its fields says A2A (whatever the others say). */
function saysA2a(src, detail, purchaseId) {
  const ids = [src.rail_purchase_id, detail.id, purchaseId].filter((v) => typeof v === 'string');
  return src.rail === 'a2a' || detail.rail === 'a2a' || ids.some((v) => v.startsWith('ap_'));
}

/**
 * What `quoted_total_minor` IS, for the page's words. A closed set that never falls back to the quote's wording:
 *   allowance  `totals.ceiling_source` is exactly "allowance_v1": Pivota's own maximum (items + a shipping and a tax
 *              allowance), not a total the store gave
 *   quote      the Reap rail and nothing else says otherwise, and no ceiling_source: the store's own quoted total
 *   unknown    everything else (a new source, the A2A rail with none, a body whose fields disagree on the rail)
 */
function ceilingOf(src, detail, totals, purchaseId) {
  const source = totals.ceiling_source;
  if (source === 'allowance_v1') return 'allowance';
  if ((source === undefined || source === null) && !saysA2a(src, detail, purchaseId) && railOf(src, detail, purchaseId) === 'reap') return 'quote';
  return 'unknown';
}

/**
 * The parts of a maximum we built (`totals.ceiling_parts`, beside `ceiling_source` "allowance_v1" only): the items, the
 * tax allowance and the shipping allowance. Kept only when each is a whole number of minor units and the three add up
 * to the quoted total EXACTLY; otherwise null and the page shows the maximum alone.
 */
function ceilingPartsOf(totals, ceiling, amount) {
  const raw = totals.ceiling_parts;
  if (ceiling !== 'allowance' || !isPlainObject(raw)) return null;
  const items = amount(raw.items_minor);
  const tax = amount(raw.tax_allowance_minor);
  const shipping = amount(raw.shipping_allowance_minor);
  const quoted = amount(totals.quoted_total_minor);
  if ([items, tax, shipping, quoted].some((v) => !Number.isSafeInteger(v) || v < 0)) return null;
  if (items + tax + shipping !== quoted) return null;
  return { items_minor: items, tax_allowance_minor: tax, shipping_allowance_minor: shipping };
}

/** The backend's consent block, validated field by field (a link off the legal hosts, or not https, is dropped). */
function consentBlockOf(raw, legalHosts) {
  if (!isPlainObject(raw)) return null;
  const legalUrl = (u) => (isAllowedHostedUrl(u, legalHosts) ? new URL(u).href : null);
  const version = (v) => (typeof v === 'string' && CONSENT_VERSION_RE.test(v) ? v : null);
  const offerRaw = isPlainObject(raw.offer) ? raw.offer : null;
  const offer = offerRaw && typeof offerRaw.id === 'string' && CONSENT_OFFER_ID_RE.test(offerRaw.id)
    && typeof offerRaw.issued_at === 'string' && CONSENT_ISSUED_AT_RE.test(offerRaw.issued_at)
    ? { id: offerRaw.id, issued_at: offerRaw.issued_at } : null;
  const dwellRaw = raw.min_dwell_seconds !== undefined ? raw.min_dwell_seconds : (offerRaw ? offerRaw.min_dwell_seconds : undefined);
  const minDwell = Number.isSafeInteger(dwellRaw) && dwellRaw >= 0 && dwellRaw <= CONSENT_MAX_DWELL_SECONDS ? dwellRaw : null;
  return {
    min_dwell_seconds: minDwell,
    required: raw.required === true,
    available: raw.available === true,
    satisfied: raw.satisfied === true,
    step: GATED_KINDS.has(raw.step) ? raw.step : null,
    also: raw.step === 'approval' && raw.also === 'card_binding' ? raw.also : null,
    terms_url: legalUrl(raw.terms_url),
    privacy_url: legalUrl(raw.privacy_url),
    terms_version: version(raw.terms_version),
    privacy_version: version(raw.privacy_version),
    offer,
  };
}

/** A block the buyer can accept now, for `step`: required, available, unsatisfied, complete. */
function isOfferable(block, step) {
  return Boolean(block && block.required && block.available && !block.satisfied && block.step === step
    && block.terms_url && block.privacy_url && block.terms_version && block.privacy_version && block.offer);
}

/** The body asks for the buyer's shipping address (the form, or the consent-gated marker), A2A wording. */
function isShippingStep(state, rawAction, buyerStep) {
  return state === SHIPPING_STATE || Boolean(rawAction && rawAction.kind === SHIPPING_STEP)
    || Boolean(buyerStep && buyerStep.kind === SHIPPING_STEP);
}

/** The backend's gate marker on the address step: `consent_required: true` on its next_action or its buyer_step. */
function shippingMarked(rawAction, buyerStep) {
  return Boolean((rawAction && rawAction.kind === SHIPPING_STEP && rawAction.consent_required === true)
    || (buyerStep && buyerStep.kind === SHIPPING_STEP && buyerStep.consent_required === true));
}

const DETAILS_NEEDED_COPY = Object.freeze({
  kind: 'details_needed',
  title: 'Some details are needed',
  message: 'Your contact details need to be entered again before this purchase can go on. Go back to the chat to continue.',
  retry_hint: false,
  outcome_unknown: false,
});

/**
 * The view and, when the page would offer the terms, what a consent for it records (`record`: step and the two
 * versions FROM THIS READ). Internal: projectPurchaseView returns the view; consentToRecord the record.
 */
function buildView(body, {
  purchaseId, hostedHosts = [], embed = false, now, linkExpiresAt, linkTtlMinutes, collectShipping = false,
  consentEnabled = false, legalHosts = [], cardPicker = false, shipTo = false, pageShowsShipTo = false, sealShipTo = null,
  shopPay = false, shopSessionPurchaseId = null, reconciliationHold = false, deliveryChange = false,
  oneWindow = false,
} = {}) {
  const nowMs = typeof now === 'number' ? now : Date.now();
  const src = isPlainObject(body) ? body : {};
  const detail = isPlainObject(src.detail) ? src.detail : {};
  const pick = (name) => (src[name] !== undefined && src[name] !== null ? src[name] : detail[name]);
  const totals = isPlainObject(src.totals) ? src.totals : isPlainObject(detail.totals) ? detail.totals : src;

  const rawState = typeof src.state === 'string' ? src.state : null;
  const state = KNOWN_STATES.includes(rawState) ? rawState : 'unknown';
  // Keep polling on a contradictory failure or expiry. A completed order keeps its receipt. ONLY with
  // `reconciliationHold` (config.js urlPurchaseEnabled, the product-link path on): off, these fields are not read and
  // every view is exactly as before.
  const hold = reconciliationHold === true
    && (src.reconciliation_required === true || detail.reconciliation_required === true);
  const pollOnly = reconciliationHold === true && state !== 'completed'
    && (hold || src.retry_allowed === false || detail.retry_allowed === false);
  const terminal = TERMINAL_STATES.has(state) && !pollOnly;

  const domainRaw = typeof pick('merchant_domain') === 'string' ? pick('merchant_domain').trim().toLowerCase().replace(/\.$/, '') : '';
  const merchantDomain = DOMAIN_RE.test(domainRaw) ? domainRaw : null;
  const quantity = Number.isSafeInteger(pick('quantity')) && pick('quantity') >= 1 && pick('quantity') <= 99 ? pick('quantity') : null;
  // Two currencies that disagree: no amount is shown at all (none could be trusted to be in the right currency).
  // A currency that is not an ISO 4217 upper-case code (e.g. 'eur') also counts as a disagreement.
  const presentCurrencies = [totals.currency, pick('currency')].filter((c) => c !== undefined && c !== null && c !== '');
  const currencies = presentCurrencies.filter((c) => typeof c === 'string' && CURRENCY_RE.test(c));
  const currencyConflict = currencies.length !== presentCurrencies.length || new Set(currencies).size > 1;
  const currency = currencyConflict ? null : currencies[0] || null;
  const amount = (value) => (currencyConflict ? null : minor(value));

  // The buyer's action: the unified `next_action`, or a flatter `action` / `buyer_action`.
  const rawAction = [src.next_action, src.action, src.buyer_action].find(isPlainObject) || null;
  const rail = railOf(src, detail, purchaseId);
  const shopPayRail = rail === 'shop_pay';
  let action = null;
  const expectedKind = (shopPayRail ? SHOP_PAY_KIND_FOR_STATE : ACTION_KIND_FOR_STATE)[state] || null;
  if (rawAction && expectedKind && rawAction.kind === expectedKind && !SHOP_PAY_PAGE_KINDS.has(expectedKind)) {
    const url = typeof rawAction.url === 'string' ? rawAction.url : rawAction.action_url;
    // The Shop Pay rail's escalation page has no deadline of the backend's (the store keeps its own): its host rule only.
    const expires = shopPayRail ? { iso: null, past: false } : isoOrNull(rawAction.expires_at, nowMs);
    // A page with no readable deadline is not shown: the buyer could be sent to a page that has silently lapsed.
    // The URL goes out in its PARSED, re-serialized form (what the allowlist judged), never the raw string.
    if (shopPayRail) {
      if (shopPay && shopPayStepUrlAllowed(url, merchantDomain)) {
        action = { kind: expectedKind, url: new URL(url).href, expires_at: null, open_mode: 'popup' };
      }
    } else if (isAllowedHostedUrl(url, hostedHosts) && expires.iso && !expires.past) {
      action = { kind: expectedKind, url: new URL(url).href, expires_at: expires.iso, open_mode: embed ? 'embed' : 'popup' };
    }
  }

  // THE CONSENT GATE. A card / approval step is gated on the Reap rail (always, R3-4: whatever the body says), and on
  // any rail whose body says consent is required (the backend's gate marker, or its consent block). A gated step
  // shows its hosted page only once the block says THAT step is satisfied: until then no URL reaches the page, even
  // one the body carried.
  const block = consentBlockOf(src.consent !== undefined ? src.consent : detail.consent, legalHosts);
  const buyerStep = [src.buyer_step, detail.buyer_step].find(isPlainObject) || null;
  const marked = Boolean((rawAction && rawAction.consent_required === true) || (buyerStep && buyerStep.consent_required === true));
  // The Shop Pay rail's sign-in is ALWAYS a consent step (the backend refuses to start it without one).
  const gated = GATED_KINDS.has(expectedKind)
    && (rail === 'reap' || shopPayRail || marked || Boolean(block && block.required));
  const satisfiedFor = (step) => Boolean(block && block.satisfied && block.step === step);
  if (gated && !satisfiedFor(expectedKind)) action = null;
  const consentStep = (shopPayRail ? SHOP_PAY_CONSENT_STEP_FOR_STATE : CONSENT_STEP_FOR_STATE)[state] || null;
  const offerable = consentEnabled && consentStep && !satisfiedFor(consentStep) && isOfferable(block, consentStep);
  // Gated, unsatisfied and nothing the buyer can accept here (the flag off, an incomplete block, no block at all):
  // "not available right now". Never a dead approve screen.
  const unavailable = gated && !satisfiedFor(expectedKind) && !offerable;

  const codes = [detail.refusal_reason, detail.last_error_code, src.refusal_reason, src.last_error_code,
    src.failure_code, src.refusal_code, src.error_code];

  let order = null;
  if (state === 'completed') {
    // The link holder can be the agent. Neither an A2A passkey step on
    // another origin nor a bearer mutation proves who is reading this view.
    const verifiedShop = shopPay && shopPayRail && shopSessionPurchaseId === purchaseId &&
      shopReceiptMatches(src, detail, purchaseId, merchantDomain);
    const refRaw = [src.order_reference, detail.order_reference, src.merchant_order_id, detail.merchant_order_id]
      .find((v) => safeOrderReference(v, verifiedShop));
    const statusRaw = verifiedShop ? detail.merchant_order_status_url : null;
    order = {
      reference: refRaw ? refRaw.trim() : null,
      status_url: merchantOrderUrlAllowed(statusRaw, merchantDomain) ? new URL(statusRaw).href : null,
      // A completed purchase always carries a verified final total; only two disagreeing currencies hide it (the
      // page then says "see your email receipt").
      total_unparsed: currencyConflict,
    };
    // A2A supplies an untyped checkout reference. Even a numeric value may differ from the
    // order number the store issues later. Keep the reference verbatim and the rail private.
    if (order.reference && rail === 'a2a') order.reference_kind = 'checkout';
    // The reference was withheld (or invalid) and not kept: the page points to the store's confirmation email.
    if (!order.reference && codeSegments(codes).some((seg) => COMPLETED_REFERENCE_CODES.has(seg))) order.reference_withheld = true;
  }

  let outcome = outcomeFor(state, codes);
  // A signed link may already be open when reconciliation begins. The owner read
  // can withhold the rail's private error code and still require polling only.
  if (pollOnly) outcome = hold ? { ...HELD_COPY } : { ...OUTCOME_UNKNOWN_COPY };
  if (rail === 'a2a' && state === 'locking' && outcome?.outcome_unknown) outcome = { ...outcome,
    title: 'Checking payment setup', message: 'We are checking the payment setup. Do not retry. Check this page for updates.' };
  // A held purchase offers the buyer NO step, whatever the rail still lists: approving or adding a card on an order
  // that may already be on its way to the store is exactly what "don't try again" forbids.
  if (outcome && outcome.outcome_unknown) action = null;
  let screen = screenFor(state, { actionKind: action ? action.kind : null, outcome });

  // THE ADDRESS STEP (shippingAddress.js): the buyer gives the shipping address / email the partner did not send. Never
  // while held. With AGENPAS_COLLECT_SHIPPING off the page only says to add it in the chat, and the view carries no
  // `address_request` (every other view is byte-identical either way).
  // Consent-gated (A2A; the header above): no form until the block says THIS step is satisfied, whatever the body
  // listed; the terms are offered on the address screen, or the step is "not available right now".
  const held = Boolean(outcome && outcome.outcome_unknown);
  const shippingGated = !held && !terminal && rail !== 'reap' && PRE_PLACING_STATES.has(state)
    && isShippingStep(state, rawAction, buyerStep)
    && (shippingMarked(rawAction, buyerStep) || Boolean(block && block.required && block.step === SHIPPING_STEP))
    && !satisfiedFor(SHIPPING_STEP);
  const shippingOfferable = shippingGated && consentEnabled && isOfferable(block, SHIPPING_STEP);
  // A marker without a field list is never a form (it would read as "every field"), satisfied or not.
  const markerOnly = shippingMarked(rawAction, null) && !Array.isArray(rawAction.fields_missing);
  // The rp_ rail never takes an address on this page, whatever a body carries: "add it in the chat".
  const reapAddress = rail === 'reap' && !held && !terminal && PRE_PLACING_STATES.has(state)
    && isShippingStep(state, rawAction, buyerStep);
  const addressRequest = held || shippingGated || markerOnly || reapAddress ? null : readAddressRequest(state, rawAction, { now: nowMs, currency });
  if (reapAddress) screen = 'shipping_address_elsewhere';
  if (addressRequest) screen = collectShipping ? 'shipping_address' : 'shipping_address_elsewhere';
  else if (shippingGated) screen = !collectShipping ? 'shipping_address_elsewhere' : shippingOfferable ? 'shipping_address' : 'unavailable';

  // The rail paused the purchase for the buyer's contact details (Reap's `contact_reentry_required`): no card button,
  // no consent; the chat takes the details. Held still wins (screenFor already said outcome_unknown).
  if (!terminal && screen !== 'outcome_unknown' && pick('contact_reentry_required') === true) {
    action = null;
    outcome = { ...DETAILS_NEEDED_COPY };
    screen = 'details_needed';
  }
  if (unavailable && (screen === 'add_card' || screen === 'approve')) screen = 'unavailable';
  // THE CARD CHOICE: only while the total is being confirmed (the backend's `locking`: the order is locked, nothing is
  // minted), only on the A2A rail, never while held. Unconfirmed, the buyer picks and approves; confirmed, the page shows
  // the card while the secure page is got ready. The backend takes the card only after the approval step's terms (its
  // consent gate): unaccepted, they are offered here first (`consent_pending`), or, when they cannot be offered, the
  // step is "not available right now". Never an Approve the backend would refuse.
  const cardChoiceShown = cardPicker && screen === 'confirming_total' && rail === 'a2a' && !held
    && src.card_choice !== undefined && src.card_choice !== null;
  let cardChoice = cardChoiceShown ? cardChoiceFor(src.card_choice, nowMs) : null;
  // A choice the backend sent that does not check out: never a spinner until its deadline, never a repaired choice.
  if (cardChoiceShown && !cardChoice) screen = 'unavailable';
  // A new-card request needs no terms check here: the backend records one only after the approval step's terms
  // (its consent check), and the write's own answer carries no consent block (a check on it would flash "not available
  // right now" before the card page; staging run-through 11-27).
  if (cardChoice && !cardChoice.confirmed && !cardChoice.new_card && !satisfiedFor('approval')) {
    if (consentEnabled && isOfferable(block, 'approval')) cardChoice = { ...cardChoice, consent_pending: true };
    else {
      cardChoice = null;
      screen = 'unavailable';
    }
  }
  if (cardChoice) screen = 'choose_card';
  // THE SHOP PAY RAIL'S PAGE STEPS (ADR-036 D1): the sign-in and the review + Pay, each only while the backend offers it
  // (a next_action of its kind, with no URL and a deadline ahead), never while held or final, and only with
  // AGENPAS_SHOP_PAY_ENABLED on (off: "not available right now"). The sign-in needs the rail's consent: unaccepted, the
  // terms are offered with it (`consent_pending`, one tap agrees and signs in), or, when they cannot be offered, the step
  // is "not available right now". Without a step: the Pay tap is in (or the step lapsed and the purchase will end), so
  // the page says the order is being placed; before the sign-in, that things are being got ready.
  let shopStep = null;
  if (shopPayRail && !terminal && !held && SHOP_PAY_PAGE_KINDS.has(expectedKind)) {
    const raw = rawAction && rawAction.kind === expectedKind && typeof rawAction.url !== 'string'
      && typeof rawAction.action_url !== 'string' ? rawAction : null;
    const expires = raw ? isoOrNull(raw.expires_at, nowMs) : null;
    const signIn = expectedKind === 'wallet_sign_in';
    if (!shopPay) screen = 'unavailable';
    else if (!raw || !expires.iso || expires.past) screen = signIn ? 'preparing' : 'placing';
    else if (signIn && !satisfiedFor('wallet_sign_in') && !offerable) screen = 'unavailable';
    else {
      shopStep = { kind: expectedKind, expires_at: expires.iso };
      if (signIn && !satisfiedFor('wallet_sign_in')) shopStep.consent_pending = true;
      screen = signIn ? 'shop_sign_in' : 'shop_pay_review';
    }
  }
  // THE ADDRESS, BEFORE THE APPROVAL: with the flag on, an A2A buyer accepts the approval's terms and approves only beside the
  // address the checkout would be sent. No address: no terms, no card choice, no hosted page. (A choice already confirmed, or
  // a new card already asked for, asks nothing more here.) A rail no field names counts as A2A, and so does one the fields
  // disagree on: only a body that is the Reap rail's in every field is not asked.
  // The Shop Pay rail has no approval step here: the store's total is confirmed on its own review screen.
  const needsAddress = shipTo && !shopPayRail && (rail !== 'reap' || saysA2a(src, detail, purchaseId));
  // Its email is shown with it once the backend sends one (deliveryChange): one that cannot be drawn is no address either.
  const hasEmail = deliveryChange && src.ship_to_email !== undefined;
  const email = hasEmail ? drawnText(src.ship_to_email) : null;
  const address = needsAddress && pageShowsShipTo && (!hasEmail || email) ? shipToFor(src.ship_to) : null;
  // What the page sends back with a write once it has DRAWN this address (router.js): of the values as they were sent here.
  const seal = address && typeof sealShipTo === 'function' ? sealShipTo(src.ship_to, ...(hasEmail ? [src.ship_to_email] : [])) : null;
  const approves = screen === 'approve' || (screen === 'choose_card' && !cardChoice.confirmed && !cardChoice.new_card);
  // Whatever the screen: no approval page in the answer either.
  if (needsAddress && !address && action && action.kind === 'approval') action = null;
  if (needsAddress && approves && !address) {
    cardChoice = null;
    screen = 'address_unavailable';
  }
  const shippingConsentScreen = shippingOfferable && screen === 'shipping_address';
  const consentScreen = screen === 'add_card' || screen === 'approve' || screen === 'confirming_total'
    || screen === 'choose_card' || screen === 'shop_sign_in' || shippingConsentScreen;
  const offeredStep = shippingConsentScreen ? SHIPPING_STEP : consentStep;
  let consent = null;
  let record = null;
  const termsNeedAddress = needsAddress && consentStep === 'approval' && !shippingConsentScreen && !address;
  if ((shippingConsentScreen || offerable) && consentScreen && !termsNeedAddress) {
    // The versions shown are the very values recorded (`record`, below): the buyer sees what the record names.
    consent = {
      step: offeredStep, terms_url: block.terms_url, privacy_url: block.privacy_url,
      terms_version: block.terms_version, privacy_version: block.privacy_version, offer: { ...block.offer },
    };
    // Only when the backend states it (the page then waits at least that long plus a second; else its own 4 s).
    if (block.min_dwell_seconds !== null) consent.min_dwell_seconds = block.min_dwell_seconds;
    record = { step: offeredStep, terms_version: block.terms_version, privacy_version: block.privacy_version };
    // The buyer is choosing a card: a NEW one may take one agreement, worded for both steps (the backend records both).
    if (block.also && offeredStep === 'approval' && cardChoice && cardChoice.consent_pending) {
      consent.also = block.also;
      record.also = block.also;
    }
  }

  let poll = null;
  if (!terminal) {
    const n = Number(src.poll_after_seconds);
    poll = Number.isFinite(n) && n > 0 ? Math.min(POLL_MAX_SECONDS, Math.max(POLL_MIN_SECONDS, Math.round(n))) : POLL_DEFAULT_SECONDS;
  }

  const view = {
    purchase_id: purchaseId,
    state,
    screen,
    terminal,
    merchant_domain: merchantDomain,
    product_name: cleanText(pick('product_name')),
    variant_title: cleanText(pick('variant_title')),
    quantity,
    currency,
    amounts: {
      unit_price_minor: amount(totals.our_price_minor),
      quoted_total_minor: amount(totals.quoted_total_minor),
      final_total_minor: amount(totals.final_total_minor),
      shipping_minor: amount(totals.shipping_minor),
      tax_minor: amount(totals.tax_minor),
      ceiling: ceilingOf(src, detail, totals, purchaseId),
      ceiling_parts: ceilingPartsOf(totals, ceilingOf(src, detail, totals, purchaseId), amount),
    },
    action,
    order,
    outcome,
    poll_after_seconds: poll,
    link_expires_at: Number.isSafeInteger(linkExpiresAt) ? new Date(linkExpiresAt * 1000).toISOString() : null,
    link_ttl_minutes: Number.isSafeInteger(linkTtlMinutes) && linkTtlMinutes > 0 ? linkTtlMinutes : null,
    ...(addressRequest && collectShipping && screen === 'shipping_address' ? { address_request: addressRequest } : {}),
  };
  // The A2A rail asks for a Mastercard the buyer already added once more, on another of the partner's pages (pivota-backend
  // a2a_purchase_view `card_step_reason`): the page says why. Only beside that page: otherwise no member at all.
  if (screen === 'add_card' && action && action.kind === 'card_binding' && detail.card_step_reason === 'add_mastercard_again') {
    view.card_again = true;
  }
  // The card page before this one ended without a card (a passkey not completed, say): the page says so and offers another.
  if (screen === 'add_card' && action && action.kind === 'card_binding' && detail.card_step_reason === 'card_not_added') {
    view.card_retry = true;
  }
  // Too late to start this approval, and the purchase has not ended (`approval_link_closed`, the same file): a Mastercard's waits
  // on for one that was started in time, any purchase for a moment. The page says so, instead of getting a page ready that never comes.
  if (screen === 'approve' && !action && rail === 'a2a' && isPlainObject(detail.approval_link_closed)) {
    view.approval_closed = { ends_at: isoOrNull(detail.approval_link_closed.ends_at, nowMs).iso };
  }
  // The buyer may say that their card was not added (`card_page_again`, beside the backend's view while its switch is on): only on
  // the step that waits on the card page. Once they have said it, that page is over: its address goes, until the next one is there.
  const pageAgain = screen === 'add_card' && action && action.kind === 'card_binding' && rail === 'a2a'
    ? cardPageAgainFor(src.card_page_again) : null;
  if (pageAgain) {
    view.card_page_again = pageAgain;
    if (pageAgain.again === 'asked') view.action = null;
  }
  // How the page treats the partner's window (config.js, AGENPAS_ONE_WINDOW_ENABLED). Otherwise no member at all.
  if (oneWindow) view.one_window = true;
  // Only while AGENPAS_CONSENT_ENABLED is on: off, the view has exactly the members it always had.
  if (consentEnabled) view.consent = consent;
  // Only while the buyer chooses the card: otherwise no member at all (and never with the flag off).
  if (cardChoice) view.card_choice = cardChoice;
  // Which kind of card they are about to add: only where their next press opens the card page (its terms, or an open choice).
  const addsCard = (screen === 'add_card' && !action && consent && consent.step === 'card_binding')
    || (screen === 'choose_card' && cardChoice && !cardChoice.confirmed && !cardChoice.new_card && !cardChoice.new_card_spent);
  const cardNetworks = addsCard && rail === 'a2a' ? cardNetworksFor(src.card_networks) : [];
  if (cardNetworks.length) view.card_networks = cardNetworks;
  // The partner's page to open takes one kind of card only (the backend's `card_page_network`): the page says which.
  const [pageNetwork] = screen === 'add_card' && action && action.kind === 'card_binding' && rail === 'a2a'
    ? cardNetworksFor([src.card_page_network]) : [];
  if (pageNetwork) view.card_page_network = pageNetwork;
  // "Use a saved card": only while the backend says the buyer may go back from the new card, on the step that waits for it (a
  // held or ended purchase has another screen).
  if (cardPicker && src.can_use_saved_card === true && rail === 'a2a'
    && (screen === 'add_card' || (screen === 'choose_card' && cardChoice.new_card === true))) view.can_use_saved_card = true;
  // Only on the Shop Pay rail's two page steps: otherwise no member at all (and never with its flag off).
  if (shopStep) view.shop_step = shopStep;
  // The Shop Pay rail, with its flag on: the page words its totals as exact (the store's, not a maximum) and its card
  // note as Shop Pay's. Otherwise no member at all.
  if (shopPayRail && shopPay) view.wallet = 'shop_pay';
  // Only where the buyer is asked to approve (or has just chosen the card): otherwise no member at all.
  if (address && (screen === 'approve' || screen === 'choose_card' || (screen === 'confirming_total' && consent))) {
    view.ship_to = address;
    if (email) view.ship_to_email = email;
    // "Change": while the backend says so, on the open card choice only (its country is the purchase's own, and stays).
    if (email && src.can_change_ship_to === true && rail === 'a2a' && cardChoice && !cardChoice.confirmed && !cardChoice.new_card) {
      view.ship_to_change = { country: src.ship_to.country };
    }
    if (seal) view.ship_to_seal = seal;
    if (record && seal && record.step === 'approval') record = { ...record, ship_to_seal: seal };
  }
  // A purchase that stopped for good: whether a payment token may be left over. Only an exact yes, only with the flag on,
  // never beside "checking" (nothing is settled there).
  if (needsAddress && outcome && !outcome.outcome_unknown && src.token_requested === true
    && (state === 'failed' || state === 'refused' || state === 'expired')) view.token_note = true;
  // Only when the backend names the card and the screen may show it: otherwise no member at all.
  const paymentCard = paymentCardFor(src.payment_card, screen);
  if (paymentCard) view.payment_card = paymentCard;
  // Only when the backend names a name of the right shape: otherwise no member at all.
  const agentName = agentDisplayNameFor(src.agent_display_name);
  if (agentName) view.agent_display_name = agentName;
  // THE PRODUCT IMAGE (productImage.js): only a flag. The page never learns the store's URL; it asks
  // /agenpas/api/p/:id/image, which fetches the URL the backend names (top level only, never `detail`) server-side.
  if (productImageUrlFor(src.product_image_url)) view.product_image = true;
  return { view, record, shippingConsentPending: shippingGated };
}

/**
 * Project one backend body for the page.
 * @param {object} body  the backend's unified purchase body
 * @param {{ purchaseId: string, hostedHosts: string[], embed?: boolean, now?: number, linkExpiresAt?: number,
 *           linkTtlMinutes?: number, collectShipping?: boolean, consentEnabled?: boolean, legalHosts?: string[],
 *           cardPicker?: boolean, shipTo?: boolean, pageShowsShipTo?: boolean,
 *           sealShipTo?: (raw, email?) => string, deliveryChange?: boolean }} opts
 *        linkExpiresAt is the link token's `exp` (unix seconds); linkTtlMinutes its lifetime, for the page's copy;
 *        consentEnabled is AGENPAS_CONSENT_ENABLED, legalHosts AGENPAS_LEGAL_HOSTS
 */
function projectPurchaseView(body, opts = {}) {
  return buildView(body, opts).view;
}

/**
 * What accepting the terms on this body would record, or null when the page would not offer them (nothing to accept,
 * a held / paused purchase, the wrong state, the flag off): `{ step, terms_version, privacy_version }`, the versions
 * taken from THIS read, never from the browser. With the address shown beside the approval's terms, its seal too.
 */
function consentToRecord(body, opts = {}) {
  return buildView(body, { ...opts, consentEnabled: opts.consentEnabled === true }).record;
}

/**
 * True while the purchase's shipping-address step waits for the buyer's consent (the backend's gate marker or its
 * consent block, and no satisfied consent for `shipping_address`): the address write must not go on.
 */
function shippingConsentPending(body, opts = {}) {
  return buildView(body, opts).shippingConsentPending === true;
}

module.exports = {
  SHIP_TO_FIELDS,
  CARD_PAGES_AGAIN_MAX,
  ACTION_KIND_FOR_STATE,
  CONSENT_STEP_FOR_STATE,
  KNOWN_STATES,
  POLL_MAX_SECONDS,
  POLL_MIN_SECONDS,
  FAILED_CODES,
  HELD_CODES,
  POST_CHECKOUT_GENERIC_CODES,
  REAP_FAILED_CODES,
  REAP_HELD_CODES,
  REAP_PROGRESS_CODES,
  REAP_REFUSAL_HEADS,
  REAP_REFUSAL_REASONS,
  FINAL_CHECKING_CODES,
  codeSegments,
  isKnownFinalCode,
  consentToRecord,
  isOutcomeUnknownCode,
  outcomeFor,
  projectPurchaseView,
  screenFor,
  shippingConsentPending,
};
