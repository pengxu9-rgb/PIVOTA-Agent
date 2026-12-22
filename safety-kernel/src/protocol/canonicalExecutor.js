// The canonical executor — the ONE execution bridge every protocol adapter (UCP/ACP/MCP) calls. It enforces
// the canonical contract's safety flags in a single place (deny without a verified buyer; require an
// idempotency key on mutations; require verified payment authorization on complete) and routes each canonical
// operation to the kernel. Safety (INV-1..5, charge-once, ownership/T7) is therefore enforced once and never
// forked per ecosystem.
//
// The checkout-session lifecycle maps onto the kernel:
//   create/update_checkout_session -> previewQuote        (session_id == quote_id)
//   get_checkout_session           -> quotes.resolveForOrder (ownership + expiry checked)
//   complete_checkout_session      -> verifyPaymentAuthorization -> createOrder -> mintConfirmation -> submitPayment
//   cancel_checkout_session        -> cancel an unordered session (its claim); an order is refused by name; with
//                                     CHECKOUT_CANCEL_UPSTREAM_ENABLED, the backend cancel's own outcome
//   get_order                      -> one dispatch over the order-id shape (orderIdShape): a rail purchase (`pp_`/`rp_`/
//                                     `ap_`) -> the backend ledger read; a storefront hand-off (`esc_`) -> its record;
//                                     else get_order_status (kernel ownership-gated; a foreign order is not found)
//   request_after_sales            -> refused: the store that sold the order handles it (afterSalesAnswer.cjs)
//   search_catalog / get_product   -> upstream reads
//   start_identity_linking         -> handled at the edge (OAuth), not here
//   exchange_payment_token         -> PERMANENTLY REFUSED (see delegatedPaymentRefusal.js): that operation is
//                                     delegated-payment VAULTING, which belongs to the merchant's PSP.

import { PivotaCommerceError, KERNEL_OUTCOME_UNKNOWN_REASONS, kernelOutcomeUnknown, kernelOutcomeUnknownOf, upstreamFailureOutcomeUnknown, answerAfterOrder } from '../errors.js';
import { effectiveShippingAddress } from '../kernel.js';
import { fulfillmentAddressRequiredRefusal, assertIdempotencyKeyAcceptable, assertLineQuantitiesWithinMaximum, assertNoDuplicateLines, intakeRefusal } from './buyerIntake.js';
import { canonicalOp } from './canonicalContract.js';
import { delegatedPaymentRefusalDetail } from './delegatedPaymentRefusal.js';
import afterSalesAnswer from './afterSalesAnswer.cjs';

const nonEmpty = (s) => typeof s === 'string' && s.trim() !== '';
const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// ---- delegated PSP token (Stripe SharedPaymentToken) recognition -------------------------------------------
//
// An `spt_` in ACP `payment_data.token` is NOT a signed grant. It is an opaque handle minted by the buyer's
// agent platform against the MERCHANT's Stripe account; its allowance (`usage_limits{currency, max_amount,
// expires_at}`, single use, merchant scope) is readable and enforceable ONLY with the merchant's key, which
// this gateway does not and must not hold. `verifyPaymentAuthorization` attests signed JWS grants against
// pinned JWKS — it cannot attest this, and INV-3 forbids pretending it did. So the completion is ROUTED to the
// backend's own money endpoint, where the merchant's key confirms the charge and Stripe performs the
// attestation at confirmation time. The gateway keeps enforcing everything it CAN prove (buyer/session
// linkage, quote ownership + expiry, single-use claim, amount/currency identity with the locked quote); it
// simply refuses to claim an attestation it did not make.
const DELEGATED_PSP_TOKEN_PREFIX = 'spt_';

/**
 * Return the delegated PSP token iff `payment_data` carries one, else null. Deliberately narrow: ONLY a string
 * `token` with the `spt_` prefix. Anything else — including a signed grant that happens to sit next to one —
 * takes the verifier path unchanged (INV-3 is not weakened for non-SPT authorizations).
 */
// The ONLY door this lane serves. It is both the ctx gate above and the `protocol_name` written onto the
// backend order, so the label the backend gates on can never disagree with the door the request came from.
const DELEGATED_LANE_PROTOCOL = 'acp';

export function delegatedPspToken(paymentAuthorization) {
  if (!isPlainObject(paymentAuthorization)) return null;
  // OWN property only (review F3). A `token` inherited from a polluted Object.prototype must never route a
  // completion to the delegated lane: a legitimate SIGNED GRANT would then be diverted past the verifier and
  // charged with an attacker-chosen token. Not reachable through either door today (Express's JSON parse does
  // not pollute and the MCP surface strips `__proto__`), but this is a money branch and the codebase already
  // uses hasOwn for exactly this reason elsewhere.
  const raw = Object.hasOwn(paymentAuthorization, 'token') ? paymentAuthorization.token : undefined;
  if (typeof raw !== 'string') return null;
  const token = raw.trim();
  return token.startsWith(DELEGATED_PSP_TOKEN_PREFIX) && token.length > DELEGATED_PSP_TOKEN_PREFIX.length
    ? token
    : null;
}

// Flags are accepted as a boolean OR a thunk. The executor is built ONCE per process, so a boolean freezes the
// flag at build time; a money kill-switch must be readable live, and the app wiring passes a thunk.
const flagOn = (v) => (typeof v === 'function' ? v() === true : v === true);

// Namespace a caller-chosen idempotency key by the verified buyer + session. Idempotency keys are not
// globally unique across users; the ledger replays a hit BEFORE ownership is checked, so an un-scoped key
// lets one user read back another's cached result. We encode (user_ref, acp_session_id, rawKey) as a JSON
// array so the scoping is UNAMBIGUOUS regardless of field contents: a plain delimiter could collide if a
// field held it (e.g. a space inside acp_session_id re-segmenting into a different triple), and a NUL
// delimiter would break Postgres text keys. Distinct triples => distinct strings. user_ref is always present
// here (the contract required it upstream), so the base is always over the ledger min-length floor.
const scopedBaseKey = (rawKey, ctx) => JSON.stringify(['cs', ctx.user_ref ?? null, ctx.acp_session_id ?? null, rawKey ?? null]);

/**
 * Build the PivotaCommerceError for a PERMANENTLY-refused canonical operation. One function so the pre-gate
 * refusal and the switch-case backstop can never drift. Takes only the op id — never params: one operation in this
 * class (`exchange_payment_token` == ACP delegate_payment) carries raw cardholder data, and the other
 * (`request_after_sales`) must read the same whoever asks and whatever order is named.
 */
function refusalFor(opId) {
  if (opId === 'exchange_payment_token') {
    return new PivotaCommerceError('OPERATION_NOT_ALLOWED', delegatedPaymentRefusalDetail(opId));
  }
  if (opId === 'request_after_sales') {
    return new PivotaCommerceError('OPERATION_NOT_ALLOWED', afterSalesAnswer.afterSalesRefusalDetail());
  }
  return new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op: opId, reason: 'operation_permanently_refused' });
}

/**
 * @param {{
 *   kernel: object,                      // SafetyKernel
 *   upstream?: (op:string, payload:object, headers?:object) => Promise<any>,  // for reads
 *   // NOTE: on complete, `bound.order_id` is null — the authorization is verified against the locked quote
 *   // BEFORE the order exists (see completeCheckout). A verifier must bind on amount/currency/merchant_id/
 *   // checkout_session_id/user_ref, never on order_id.
 *   verifyPaymentAuthorization?: (authorization:any, bound:{order_id,user_ref,amount,currency,merchant_id,checkout_session_id,ctx}) => Promise<void>,
 *   localReads?: Record<string, (params:object, ctx:object) => Promise<any>>,  // read-only intelligence ops (get_alternatives/get_offers)
 *   // The DELEGATED-PSP-TOKEN lane (ACP `payment_data.token = spt_…`). Transport-agnostic by injection: the
 *   // executor is kernel-side and must never speak HTTP, so the app wiring supplies the dispatcher that calls
 *   // the backend's off-session money endpoint on the merchant's key. Charged through kernel.submitPayment's
 *   // dispatch seam, so every charge-once guard still applies.
 *   submitDelegatedPayment?: (bound:{order_id,amount,currency,idempotency_key,token,user_ref}) => Promise<object>,
 *   delegatedTokenHandoffEnabled?: boolean | (() => boolean),   // ACP_SPT_GATEWAY_HANDOFF_ENABLED; default OFF
 *   // AP2: mints the merchant-signed Checkout JWT a wallet hashes into its Checkout Mandate
 *   // (ap2CheckoutBinding.js). Attached to checkout-session results as `ap2_checkout_jwt`;
 *   // absent hook = field absent = AP2 fails closed at verification, sessions unaffected.
 *   mintAp2CheckoutJwt?: (input:{checkout_session_id:string, expires_at?:string}) => Promise<string>|string,
 * }} deps
 */
// A rail purchase id: the backend's rail-neutral `pp_` id (pivota-backend db/agent_purchase_ledger.py), or a
// rail's own id (Reap `rp_`, the A2A token rail `ap_`), which the backend read accepts too. Identical to
// src/services/agentPurchaseReadClient.js (a test holds the two together).
export const AGENT_PURCHASE_ID_RE = /^(?:pp|rp|ap)_[0-9a-f]{24}$/;

// Marks a get_order result that THIS mapper built from the backend's rail purchase read. A Symbol (registry key,
// so the tool surface can read it without importing this module) cannot arrive in any JSON upstream body, so a
// kernel order result can never claim it; the surface preserves buyer handoff URLs only on marked results.
export const AGENT_PURCHASE_RESULT = Symbol.for('pivota.commerce.agentPurchaseResult');

// The UCP storefront escalation's checkout id prefix (mcp-server/src/ucpCheckoutEscalation.js ESCALATION_ID_PREFIX).
export const STOREFRONT_HANDOFF_ID_PREFIX = 'esc_';

// get_order's order-id shapes, each read by exactly one reader (createCanonicalExecutor, case 'get_order').
export const ORDER_ID_SHAPE = Object.freeze({
  agentPurchase: 'agent_purchase',         // `pp_`/`rp_`/`ap_` + 24 hex: the backend's rail purchase ledger
  storefrontHandoff: 'storefront_handoff', // `esc_`: a UCP storefront hand-off (FIX_PLAN O-02)
  kernelOrder: 'kernel_order',             // anything else: an order this gateway's kernel placed
});

/** Which reader answers get_order for this id. Pure: says nothing about whether the id exists or whose it is. */
export function orderIdShape(orderId) {
  if (typeof orderId !== 'string') return ORDER_ID_SHAPE.kernelOrder;
  if (AGENT_PURCHASE_ID_RE.test(orderId)) return ORDER_ID_SHAPE.agentPurchase;
  if (orderId.startsWith(STOREFRONT_HANDOFF_ID_PREFIX)) return ORDER_ID_SHAPE.storefrontHandoff;
  return ORDER_ID_SHAPE.kernelOrder;
}

/**
 * Map a storefront hand-off read (src/services/storefrontHandoffRecord.js `read`, plus `unrecorded` for an esc id
 * that carries no record) onto get_order's answer.
 *
 *   accepted    the hand-off, as recorded, with what is known of it since (`status`: handed_off,
 *               buyer_followed_link or seller_order_observed). `source: 'storefront_handoff'`: Pivota neither charges
 *               nor ships it, so there is no Pivota order behind it.
 *   unrecorded  a well-formed esc id with no record in it: issued before the record existed, or its write failed.
 *               Never "not found" (the id may well be real): a terminal statement that no status is kept for it.
 *   not_found   the record does not exist under this exact id: an id nobody issued (forged, or altered).
 *   not_owner   recorded for another partner.
 *   unattributed  the request names no partner: refused, never read.
 *   assertion_rejected  the backend refused the request's partner assertion (PARTNER_ASSERTION_REJECTED) or adopted no
 *               partner from it (partner_identity_required): the non-retriable PARTNER_ASSERTION_REJECTED every
 *               other op answers for it (O-04), never a retriable MERCHANT_UNAVAILABLE.
 *   otherwise   retriable, says nothing about the hand-off.
 */
export function storefrontHandoffOrder(orderId, answered) {
  switch (answered.kind) {
    case 'accepted': {
      const h = answered.handoff;
      const out = {
        order_id: orderId,
        status: h.status,
        source: 'storefront_handoff',
        completes_on: 'seller_storefront',
        handoff: {
          handed_off_at: h.handed_off_at ?? null,
          seller_host: h.seller_host ?? null,
          buyer_market: h.buyer_market ?? null,
          quote_source: h.quote_source ?? null,
          price_as_of: h.price_as_of ?? null,
          quoted_total: isPlainObjectValue(h.quoted_total) ? { amount: h.quoted_total.amount, currency: h.quoted_total.currency } : null,
        },
      };
      if (typeof h.link_followed_at === 'string') out.handoff.link_followed_at = h.link_followed_at;
      if (typeof h.seller_order_observed_at === 'string') out.handoff.seller_order_observed_at = h.seller_order_observed_at;
      return out;
    }
    case 'unrecorded':
      throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op: 'get_order', reason: 'storefront_handoff_unrecorded', order_id: orderId });
    case 'unattributed':
      // The request names no partner (no verified agent behind it), and a hand-off is answered only to its partner.
      throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op: 'get_order', reason: 'storefront_handoff_partner_required' });
    case 'not_found':
      throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'storefront_handoff_not_found', order_id: orderId });
    case 'not_owner':
      throw new PivotaCommerceError('STATE_LINKAGE_MISMATCH', { order_id: orderId, reason: 'agent_mismatch' });
    case 'assertion_rejected':
      throw new PivotaCommerceError('PARTNER_ASSERTION_REJECTED', {
        op: 'get_order', reason: 'storefront_handoff_partner_assertion_rejected', upstream_code: answered.code ?? null,
      });
    default:
      throw new PivotaCommerceError('MERCHANT_UNAVAILABLE', { reason: 'storefront_handoff_read_unavailable' });
  }
}

/**
 * Map a rail-neutral purchase read onto get_order's answer. `answered` is the read client's
 * `{ kind, purchase?, code? }` (src/services/agentPurchaseReadClient.js).
 *
 * Exported for the commerce surface's `start_purchase`, which answers with the SAME shape (so an agent polls the
 * purchase it just opened with get_order and reads one vocabulary throughout).
 *
 * not_found is QUOTE_NOT_FOUND / order_not_found: the SAME answer an untracked kernel order gets, so
 * the two id spaces cannot be told apart by probing. unavailable is retriable and says nothing about
 * the purchase; it must never read as "gone", or an agent would start a second purchase.
 */
export function agentPurchaseOrder(orderId, answered) {
  switch (answered.kind) {
    case 'accepted': {
      const purchase = answered.purchase;
      const out = { ...purchase, order_id: purchase.purchase_id, status: purchase.state, source: 'agent_purchase' };
      // `next_action.url` is re-keyed `action_url`, a key the result sanitizer recognises as a buyer handoff:
      // under a plain `url` key the approval link would have its query scrubbed and the buyer could not act.
      if (isPlainObjectValue(purchase.next_action)) {
        const { url, ...rest } = purchase.next_action;
        out.next_action = typeof url === 'string' ? { ...rest, action_url: url } : rest;
      }
      Object.defineProperty(out, AGENT_PURCHASE_RESULT, { value: true, enumerable: false });
      return out;
    }
    case 'not_found':
      throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'order_not_found', order_id: orderId });
    case 'unauthenticated':
      // The rail read needs the calling agent's API key and the buyer's token. A door that authenticates
      // differently (MCP OAuth, a checkout token) has no such key: that is not "sign in again" (which would
      // loop), it is a read this door cannot make.
      throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op: 'get_order', reason: 'agent_api_key_required' });
    case 'rejected':
      // The backend refused the caller's credentials (401). Non-retriable: retrying the same token cannot work.
      throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op: 'get_order', reason: 'caller_credentials_rejected' });
    case 'identity_mismatch':
      throw new PivotaCommerceError('STATE_LINKAGE_MISMATCH', { order_id: orderId, reason: 'agent_mismatch' });
    default:
      // No backend detail: "unavailable" must say nothing about the purchase or about the backend's dials.
      throw new PivotaCommerceError('MERCHANT_UNAVAILABLE', { reason: 'agent_purchase_read_unavailable' });
  }
}

// --- the market a checkout is priced for -------------------------------------------------------------
//
// A QUOTE PIVOTA PRICES ITSELF IS IN THE SELLER'S OWN CURRENCY: the pricing engine answers in the currency the
// seller's store is priced in, and the request's market does not change that. So a checkout that NAMES a market is
// held to it here, in the one place every door's quote passes through:
//   - `params.market` is the market the request named, as the door read it (an upper-case ISO 3166-1 alpha-2 code),
//     and `params.market_currency` the currency the door's market -> currency source prices that market in. The
//     executor keeps no market table of its own;
//   - a market with no currency is refused by name (`market_not_priced`) BEFORE any quote: it is never answered as
//     another market, and no currency is assumed for it;
//   - otherwise the market travels in the quote body (`market`), and the quote must come back in the market's
//     currency. One that does not is refused by name (`seller_not_priced_in_market_currency`) before anything is
//     snapshotted: no session exists, and no amount is stated, converted or relabelled.
// A request that carries no `market` is priced exactly as it was before this rule: nothing is assumed for it.
//
// A SESSION KEEPS THE MARKET IT WAS CREATED FOR. The market and its currency are recorded on the session's snapshot
// (quoteRegistry.js), and an update re-quotes FOR THAT MARKET (sessionMarketParams): the same refusals, in the same
// order, and since a refused quote is never snapshotted, the session the update named is exactly as it was. The
// session's market is the one judged even when the update itself carries another: an update cannot move a session
// to another market, and it cannot give a market to a session that was created with none.
//
// ONLY WHEN THE DOOR SAYS SO: `params.judge_session_market === true`. The session's record is read, and the re-quote
// judged for its market, only on an update a door marked with that member. A door sets it when ITS market rule is on
// for this call; no request field can (every door builds `params` by allowlist, and this member is the door's own,
// as `market` and `market_currency` are). The executor reads no switch. Without the member an update makes no read
// of the session and is priced exactly as it was before this rule, a session that was bound while the rule was on
// included: turning a door's rule off returns its updates to what they were, at once. The session such an update
// answers is a new, unbound one, and completes as any unjudged session does; the session it named stays as it was.
//
// THE ONE EXCEPTION IS STATED BY THE DOOR, NOT BY THE CALLER. On a door whose protocol names the buyer's market by
// the fulfillment address (the ACP REST door), an update that carries an address REPLACES the address, so the market
// it is judged for is the new address's. That door says so on the call (`params.market_replaces_session_market`),
// and it is honoured only for a call that door built (`ctx.protocol`, which a door sets and no request member
// reaches) and only when the call names a market: omitting a market never takes one away from a session. The quote
// is then judged, sent and recorded for the request's market exactly as a create's is. A refused one records
// nothing, so the session keeps the quote and the market it had. On every other door the flag is not read.
// Same refusal codes, reasons and detail members as a seller-storefront checkout answers under the currency rule
// (mcp-server/src/ucpCheckoutEscalation.js).
//
// A SESSION THAT EXISTS IS HELD TO THE SAME RULE WHEN A DOOR NAMES A MARKET FOR IT. A read
// (get_checkout_session) and a completion (complete_checkout_session) judge the session's own locked quote for
// every market the door names (judgeSessionMarkets): a market with no currency, or a quote that is not in a
// market's currency, is refused by the same names and the session is neither read out nor paid. Nothing is
// repriced. A door that names no market for a session (every door but the ACP REST one, today) is answered
// exactly as before.

// What the refusal says happened to the checkout, by where the rule was applied: one set of stages for every door.
const MARKET_REFUSAL_OUTCOME = Object.freeze({
  create: 'no checkout session was created',
  update: 'the checkout session was not re-priced',
  session: 'this checkout session was neither read out nor paid',
});
// A currency code as a refusal may state it. What an upstream sent that is not one is never echoed.
const statedCurrency = (value) => (typeof value === 'string' && /^[A-Z]{3}$/.test(value) ? value : null);

/**
 * `null` when the request names no market; else `{ market, currency, accept }`. Throws the named refusal for an
 * unpriced one. `stage` only words the refusal: 'create' (the default), 'update', or 'session' (a session that
 * already exists, being read or completed).
 */
export function quoteMarketOf(params, stage = 'create') {
  const outcome = MARKET_REFUSAL_OUTCOME[stage] || MARKET_REFUSAL_OUTCOME.create;
  const market = params ? params.market : undefined;
  if (market === undefined || market === null) return null;
  if (typeof market !== 'string' || !/^[A-Z]{2}$/.test(market)) {
    // A door hands over a code it has already read. Anything else is not echoed and is never priced.
    throw intakeRefusal('QUOTE_REQUIRED', 'market_invalid',
      '`market` is not a country code this door can read, so there is no buyer market to price this checkout for. Send the buyer\'s country as ISO 3166-1 alpha-2 (two letters); a market is never guessed, and nothing was priced.',
      { rejected_field: 'market' });
  }
  const currency = params.market_currency;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw intakeRefusal('NO_MERCHANT_OFFER', 'market_not_priced', [
      `No price can be stated for a buyer in ${market}: this door prices no market by that code, so this checkout was not priced for it.`,
      `A request for ${market} is never answered as another market, and a price in another market's currency is never shown for it.`,
      'This will not change on retry; offer the buyer alternatives, or create the checkout for a market this door prices.',
    ].join(' '), { market });
  }
  const accept = (quoteCurrency) => {
    if (quoteCurrency === currency) return;
    // The seller's currency is named only when it is a well-formed code: anything else the pricing engine sent is
    // not repeated, in the message or in the detail (`seller_currencies` is then left out).
    const sellerCurrency = statedCurrency(quoteCurrency);
    throw intakeRefusal('NO_MERCHANT_OFFER', 'seller_not_priced_in_market_currency', [
      `No price can be stated for a buyer in ${market} for this checkout: its seller is priced in ${sellerCurrency || 'another currency'}, and a price for ${market} must be in ${currency}.`,
      `Nothing was converted or relabelled, and ${outcome}.`,
      `This will not change on retry; offer the buyer alternatives priced for ${market}.`,
    ].join(' '), { market, market_currency: currency, ...(sellerCurrency ? { seller_currencies: [sellerCurrency] } : {}) });
  };
  return { market, currency, accept };
}

/**
 * EVERY MARKET A DOOR NAMES FOR A SESSION THAT EXISTS (a read, a completion), judged against the session's own
 * locked quote. Each is judged; none stands in for another:
 *   1. `params.market` (+ `market_currency`): the market THIS REQUEST names (on the ACP REST door, the country of
 *      the address a completion carries, which is where the order ships when the quote holds no address). Judged
 *      first, so a refusal names the request's own market.
 *   2. the market RECORDED on the quote, when the request names one too: they must be the same market. A request
 *      that names another country, even one priced in the same currency, asks for a checkout that was never priced
 *      for it (its tax and shipping were computed for the recorded market): refused by name, to be re-priced by an
 *      update that carries the address.
 *   3. `params.held_market` (+ `held_market_currency`): a market the door holds against the session (one an earlier
 *      request of the buyer named, that the session was refused for).
 * A market with no currency, or a quote that is not in a market's currency, is refused by the rule's own names.
 */
function judgeSessionMarkets(params, quote) {
  const named = quoteMarketOf(params, 'session');
  if (named) {
    named.accept(quote.currency);
    if (typeof quote.market === 'string' && quote.market !== named.market) {
      throw intakeRefusal('QUOTE_REQUIRED', 'market_changed_without_requote', [
        `This checkout session was priced for a buyer in ${quote.market}, and this request names ${named.market}.`,
        'A session is priced for one market: send the new address with an update, so the checkout is re-priced for it, then complete.',
        'Nothing was charged and no order was created.',
      ].join(' '), { market: named.market, session_market: quote.market });
    }
  }
  const held = params && params.held_market !== undefined && params.held_market !== null
    ? quoteMarketOf({ market: params.held_market, market_currency: params.held_market_currency }, 'session')
    : null;
  if (held) held.accept(quote.currency);
}

/**
 * The market members an UPDATE is judged with: the request's own when the door states that this update replaces the
 * session's market (updateReplacesSessionMarket); else, on an update the door marked
 * (`params.judge_session_market === true`), the ones recorded on the session it names, when that session is this
 * buyer's and was created for a market; else the request's own, untouched.
 * Reads exactly one thing, and only on a marked update: the session's record, by `params.session_id`, for its
 * recorded market. Nothing else of the session is read or checked here, and an id that names no session of this
 * buyer changes nothing.
 */
async function sessionMarketParams(kernel, params, ctx) {
  if (updateReplacesSessionMarket(params, ctx)) return params;
  if (!params || params.judge_session_market !== true) return params; // not marked by a door: nothing is read
  const recorded = kernel.quotes && typeof kernel.quotes.sessionMarket === 'function'
    ? await kernel.quotes.sessionMarket(params ? params.session_id : undefined, ctx)
    : null;
  return recorded ? { market: recorded.market, market_currency: recorded.market_currency } : params;
}

// The door whose protocol names the market by the fulfillment address, as that door declares itself in ctx.
const ADDRESS_MARKET_PROTOCOL = 'acp';
/** Does this update state, with the authority to, that the market it names replaces the session's? */
function updateReplacesSessionMarket(params, ctx) {
  if (!ctx || ctx.protocol !== ADDRESS_MARKET_PROTOCOL) return false;
  if (!params || params.market_replaces_session_market !== true) return false;
  return params.market !== undefined && params.market !== null;
}

/**
 * Does this completion come from the door that refuses, by name, a completion with no address to ship to? The ACP
 * REST door says so on the call (`params.fulfillment_address_required`: where its caller can supply the address),
 * and it is read only on a call that door built. Every other door's completion is exactly as it was.
 */
function completionRequiresFulfillmentAddress(params, ctx) {
  if (!ctx || ctx.protocol !== ADDRESS_MARKET_PROTOCOL) return toolDoorAddressStep(params, ctx);
  const hint = params ? params.fulfillment_address_required : undefined;
  return typeof hint === 'string' && hint.trim() !== '' ? { updateHint: hint } : null;
}

// THE TOOL DOORS (`/mcp`, `/ucp/mcp`) REFUSE THE SAME COMPLETION BY THE SAME NAME. An address is optional when one of
// their sessions is created or updated, and the backend refuses every order without one, so a `complete` or a payment
// link with none to ship to is refused here, before an order is asked for, instead of coming back from the order call
// as a retriable "temporarily unreachable" after the quote was spent. The door names the tool that re-prices a session
// with an address (`params.fulfillment_address_update_tool`, a member the door sets after its allowlist, which no
// request argument reaches); the words are this table's, never the request's. Never read on the ACP REST door, which
// states its own.
const TOOL_DOOR_ADDRESS_STEPS = Object.freeze({
  update_checkout_session: Object.freeze({
    updateHint: 'the `update_checkout_session` tool',
    nextStep: 'Send a complete `shipping_address` with this call, or re-price the checkout with the `update_checkout_session` tool (it answers with a new session_id) and use that session; then call again with the same idempotency_key.',
  }),
  update_checkout: Object.freeze({
    updateHint: 'the `update_checkout` tool',
    nextStep: 'Re-price the checkout with the `update_checkout` tool, carrying the destination as `checkout.fulfillment.methods[0].destinations[0]`, then complete the checkout it answers with.',
  }),
});
function toolDoorAddressStep(params, ctx) {
  if (ctx && ctx.protocol === ADDRESS_MARKET_PROTOCOL) return null;
  const tool = params ? params.fulfillment_address_update_tool : undefined;
  return typeof tool === 'string' && Object.hasOwn(TOOL_DOOR_ADDRESS_STEPS, tool) ? TOOL_DOOR_ADDRESS_STEPS[tool] : null;
}

/** Throws the named refusal when the order this session would be created with has no complete address to ship to. */
function assertAddressToShipTo(quote, params, step) {
  const shipTo = effectiveShippingAddress(
    isPlainObjectValue(quote.buyer_context) ? quote.buyer_context.shipping_address : undefined,
    params.shipping_address,
  );
  const refusal = fulfillmentAddressRequiredRefusal(shipTo, step);
  if (refusal) throw refusal;
}

// ---- after the order exists: an outcome nobody can know is said so, with the order's id ---------------------
//
// Once the kernel order exists, a later money call that comes back with no readable answer (no response at all, the
// deadline passed, a 5xx, a 2xx with nothing in it) may or may not have done what it was asked. Answered as the
// transport's retriable MERCHANT_UNAVAILABLE ("try again shortly"), the caller retried, was told the session was used,
// and could not find out what happened: the order's id was never given. It is answered CHECKOUT_OUTCOME_UNKNOWN
// (kernelOutcomeUnknown: not retriable, the order id in its detail) instead, and a same-key retry gets that same answer
// (the ledger keeps it). A refusal the upstream ANSWERED (a status below 500) and every refusal raised in this process
// before anything was sent are known outcomes, and stay exactly as they were.
// (errors.js upstreamFailureOutcomeUnknown is the one test of "no readable answer", shared with kernel.createOrder.)
// (errors.js answerAfterOrder: also a refusal whose words would say it had no effect, since the order exists.)
// createOrder answered that the order call's outcome is unknown: the outer attempt is held too (an order may exist),
// so the same key is answered the same way again rather than being told the session was already used.
function holdOuterAttemptOnUnknownCreate(err, runCtx) {
  if (kernelOutcomeUnknownOf(err)) runCtx.sideEffectDone = true;
  return err;
}

function isPlainObjectValue(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function createCanonicalExecutor({
  kernel,
  upstream,
  verifyPaymentAuthorization,
  hostedLinkEnabled = false,
  localReads,
  submitDelegatedPayment,
  mintAp2CheckoutJwt,
  delegatedTokenHandoffEnabled = false,
  readAgentPurchase,
  readStorefrontHandoff,
  // FIX_PLAN C-11. `cancelUpstreamOrder(order_id, ctx)` asks the backend to cancel the order and close its
  // hosted payment page, and answers one of the kinds of classifyUpstreamCancel (src/services/
  // checkoutCancelUpstream.js). Used only while `cancelUpstreamEnabled` (CHECKOUT_CANCEL_UPSTREAM_ENABLED,
  // a boolean or a thunk, default OFF) is on.
  cancelUpstreamOrder,
  cancelUpstreamEnabled = false,
} = {}) {
  if (!kernel || typeof kernel.previewQuote !== 'function') {
    throw new Error('createCanonicalExecutor requires a kernel');
  }

  // `options` travel BESIDE the payload (the upstream's fourth argument), so the request body stays what the
  // caller's payload says. Only get_product passes any: the caller's declared market.
  const read = async (backendOp, payload, options) => {
    if (typeof upstream !== 'function') {
      throw new PivotaCommerceError('MERCHANT_UNAVAILABLE', { reason: 'no_upstream_for_reads', op: backendOp });
    }
    return options ? upstream(backendOp, payload || {}, {}, options) : upstream(backendOp, payload || {});
  };

  async function execute(opId, params = {}, ctx = {}) {
    const op = canonicalOp(opId); // throws on unknown — adapters can never route an unknown op

    // A PERMANENTLY-REFUSED operation is answered BEFORE the auth/session/idempotency gates. Those gates exist
    // to protect an operation that can succeed; running them first would answer "sign in and bind a session"
    // to a caller who can never get past this line — the sign-in-then-be-refused loop this refusal exists to
    // end. Nothing is disclosed by answering early: `op.refusalOnly` is a fixed property of the published
    // contract, and no params are read. See delegatedPaymentRefusal.js.
    if (op.refusalOnly) throw refusalFor(opId);

    // --- contract-level safety enforcement (single place, all protocols) ---
    // A user-scoped op needs BOTH a verified buyer AND a verified session id. Enforcing the session id HERE
    // (not only deep in the kernel, and not only in the MCP adapter) means every executor consumer — the MCP
    // surface today, an ACP REST adapter tomorrow — gets consistent T7 (quote↔order) session binding and
    // can't be called with a buyer but no session. (Codex re-review: defense-in-depth, no direct-adapter gap.)
    if (op.requiresUserRef && !nonEmpty(ctx?.user_ref)) {
      throw new PivotaCommerceError('USER_AUTH_REQUIRED', { op: opId });
    }
    if (op.requiresUserRef && !nonEmpty(ctx?.acp_session_id)) {
      throw new PivotaCommerceError('STATE_LINKAGE_MISMATCH', { op: opId, reason: 'missing_acp_session' });
    }
    if (op.mutating && !nonEmpty(params?.idempotency_key)) {
      throw new PivotaCommerceError('IDEMPOTENCY_CONFLICT', { reason: 'missing_idempotency_key', op: opId });
    }
    // A key that IS present has a minimum length (buyerIntake.js). The doors refuse a short one before they read
    // or call anything; this is the same rule for every caller of the executor, before the kernel is reached.
    if (op.mutating) assertIdempotencyKeyAcceptable(params.idempotency_key);

    switch (opId) {
      case 'search_catalog': {
        // Lane selection: an UNscoped search ("find a niacinamide serum") must hit the multi-merchant
        // canonical index (find_products_multi) — the per-merchant find_products lane degenerates to a
        // single store's catalog without a merchant_id (observed live: 2 products from one Shopify store).
        // A merchant-scoped search keeps the per-merchant lane, so in-store agent flows are unchanged.
        const searchPayload = params.payload ?? params;
        const merchantScoped =
          searchPayload && typeof searchPayload === 'object' &&
          searchPayload.search && typeof searchPayload.search === 'object' &&
          typeof searchPayload.search.merchant_id === 'string' && searchPayload.search.merchant_id.trim() !== '';
        return read(merchantScoped ? 'find_products' : 'find_products_multi', searchPayload);
      }
      case 'get_product': {
        // `market` is not part of the detail request, which stays byte-identical. It goes beside it (read's
        // options): the gateway's unscoped hop prices the page in that market's currency (src/services/
        // pdpDetailHop.js), and the live read below asks for that market.
        const detailParams = params.payload ?? params;
        const { market: _liveReadMarket, ...detailPayload } =
          detailParams && typeof detailParams === 'object' ? detailParams : {};
        const declaredMarket =
          typeof _liveReadMarket === 'string' && _liveReadMarket.trim() ? _liveReadMarket.trim() : undefined;
        let result = await read(
          'get_product_detail',
          detailParams && typeof detailParams === 'object' ? detailPayload : detailParams,
          declaredMarket ? { market: declaredMarket } : undefined,
        );
        // Optional inline decision substrate (why/fit/evidence) attached when the caller asks for it via
        // include:['decision']. Double-gated: the get_intel localRead is itself flag-gated (returns no
        // signal when the intel surface is off), and the caller must opt in. Read-only + best-effort — a
        // failure here NEVER affects the product result.
        try {
          const reqPayload = (params && params.payload) || params || {};
          const include = Array.isArray(reqPayload.include)
            ? reqPayload.include
            : Array.isArray(params?.include) ? params.include : [];
          const getIntel = localReads && typeof localReads.get_intel === 'function' ? localReads.get_intel : null;
          if (getIntel && include.includes('decision') && result && typeof result === 'object') {
            const target = result.product && typeof result.product === 'object' ? result.product : result;
            const reqProduct = (reqPayload.product && typeof reqPayload.product === 'object') ? reqPayload.product : reqPayload;
            const intel = await getIntel({
              payload: {
                product_id: target.product_id ?? reqProduct.product_id,
                merchant_id: target.merchant_id ?? reqProduct.merchant_id,
                pivota_signature_id: target.pivota_signature_id ?? reqProduct.pivota_signature_id,
              },
            }, ctx);
            const sig = intel && Array.isArray(intel.signals) ? intel.signals[0] : null;
            if (sig && sig.value) {
              target.decision = {
                ...sig.value,
                evidence: sig.evidence,
                freshness: sig.freshness,
                review_state: sig.review_state,
              };
            }
          }
        } catch {
          /* decision block is best-effort; the base product result is unaffected */
        }
        // Optional LIVE READ of the variants from the merchant's own catalog (UCP lookup_catalog), for the
        // caller's DECLARED market only (ADR-026: never one inferred from the listing; no market, no read).
        // Injected as localReads.live_product_read
        // (services/ucpLiveOfferRead); null means "serve the result unchanged". Best-effort like the
        // decision block: a failure never affects the product result.
        try {
          // OPT-IN per call (`params.live_read === true`, set by the agent's own get_product tool call). Never
          // for internal reads through this executor -- checkout's default-variant resolver
          // (buyerIntake.createDefaultVariantResolver) runs get_product under a 3s deadline, and a merchant
          // round trip inside it would refuse creates with `resolution_unavailable` (review of #2438).
          const liveRead = params && params.live_read === true && localReads && typeof localReads.live_product_read === 'function'
            ? localReads.live_product_read
            : null;
          if (liveRead && result && typeof result === 'object') {
            const market = typeof _liveReadMarket === 'string' ? _liveReadMarket : undefined;
            const served = await liveRead(result, { market, ...(ctx.freshMerchantRead === true ? { freshMerchantRead: true } : {}) });
            if (served && typeof served === 'object') result = served;
          }
        } catch {
          /* live read is best-effort; the base product result is unaffected */
        }
        return result;
      }

      case 'get_alternatives':
      case 'get_offers':
      case 'get_intel':
      case 'recommend_products': {
        // Read-only intelligence projections (relationships, cross-merchant offers, why/fit/evidence, and the
        // need-anchored recommendation shortlist) → Signal envelope.
        // Handled by an app-layer handler injected as localReads[opId] (the relationship graph + offers
        // live in the app DB, not the kernel). No money, no state; the contract gates above already passed
        // (requiresUserRef:false, mutating:false). Fail closed if no handler is wired.
        const handler = localReads && typeof localReads[opId] === 'function' ? localReads[opId] : null;
        if (!handler) throw new PivotaCommerceError('MERCHANT_UNAVAILABLE', { reason: 'no_local_read_handler', op: opId });
        return handler(params, ctx);
      }

      case 'create_checkout_session':
      case 'update_checkout_session': {
        // The per-line quantity ceiling (buyerIntake.js), for a create and an update alike, before anything is priced.
        assertLineQuantitiesWithinMaximum(params.quote?.items);
        // One line per product and variant, on the lines about to be priced (only a KERNEL row's cart reaches
        // this). A door has already asked this on the lines as sent; here a line that named no variant carries
        // the one intake resolved for it, so two lines that turned out to be the same product and variant are
        // refused before they are priced as one.
        assertNoDuplicateLines(params.quote?.items);
        // THE ORDER: the bounds decided on the request alone (the key, above; the quantity ceiling and the
        // duplicate lines, here) answer first, as on every door. Only then the market the request names, when a
        // door carries one (quoteMarketOf): refused here, before any quote, when nothing is priced for it; else it
        // travels in the quote body and the quote must be in its currency.
        // An update is judged for the market its SESSION was created for (sessionMarketParams), read after the
        // bounds and before anything is priced.
        const quoteMarket = opId === 'update_checkout_session'
          ? quoteMarketOf(await sessionMarketParams(kernel, params, ctx), 'update')
          : quoteMarketOf(params);
        const quote = quoteMarket
          ? await kernel.previewQuote({ quote: params.quote ?? {}, market: quoteMarket.market }, ctx, {
            acceptQuoteCurrency: quoteMarket.accept,
            sessionMarket: { market: quoteMarket.market, market_currency: quoteMarket.currency },
          })
          : await kernel.previewQuote({ quote: params.quote ?? {} }, ctx);
        const session = toSession(quote);
        // AN UPDATE OF A SESSION THAT IS ALREADY AN ORDER prices a separate, new session (the one answered here), as it
        // always did; it now also says what the id it was sent is (`previous_session`), so the caller is not left
        // believing the new session replaced an order. Only for a session of this buyer; nothing else changes.
        if (opId === 'update_checkout_session') {
          const previous = await previousSessionNote(kernel, params.session_id, ctx);
          if (previous) session.previous_session = previous;
        }
        return attachAp2CheckoutJwt(session, mintAp2CheckoutJwt, ctx);
      }

      case 'get_checkout_session': {
        if (!nonEmpty(params.session_id)) throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'missing_session_id' });
        // WHAT HOLDS A SESSION'S CLAIM, AND NOTHING ELSE, for the door that keeps one session id across re-quotes (the
        // ACP REST door, which asks it on a call it built, for the quote its own owned record names). No expiry check:
        // an update may re-quote an expired session, and a claim never expires. `{ session_id, status, order_id, ... }`
        // as sessionClaimStatus reads it; the order is named only when it is this caller's.
        if (sessionClaimOnly(params, ctx)) {
          return { session_id: params.session_id, ...sessionClaimStatus(await claimStateOf(kernel, params.session_id, ctx)) };
        }
        const snapshot = await kernel.quotes.resolveForOrder(params.session_id, ctx); // ownership + expiry
        // The markets a door names for this session (judgeSessionMarkets): the session is read out only when its
        // own quote is in their currency. After ownership and expiry, so those answer as they always did.
        judgeSessionMarkets(params, snapshot);
        // A SESSION THAT BECAME AN ORDER READS AS ONE (sessionClaimStatus): `completed` with its order id, not
        // `ready_for_payment`, which told the caller it could still be paid.
        return attachAp2CheckoutJwt(withClaimStatus(toSession(snapshot), await claimStateOf(kernel, snapshot.quote_id, ctx)), mintAp2CheckoutJwt, ctx);
      }

      case 'cancel_checkout_session':
        // CHECKOUT_CANCEL_UPSTREAM_ENABLED (default OFF): the backend cancel is the answer (FIX_PLAN C-11).
        // Off, the gateway-row-only cancel below, byte-identical to before this lane existed.
        if (flagOn(cancelUpstreamEnabled) && typeof cancelUpstreamOrder === 'function') {
          return cancelSessionUpstream({ kernel, cancelUpstreamOrder }, params, ctx);
        }
        return cancelSession(kernel, params, ctx);

      case 'complete_checkout_session':
        return completeCheckout(
          { kernel, verifyPaymentAuthorization, submitDelegatedPayment, delegatedTokenHandoffEnabled },
          params,
          ctx,
        );

      case 'create_payment_link':
        // GUEST hosted checkout: lock the quote into an order, then mint a hosted Stripe URL the buyer
        // pays on. NON-charging — never calls submitPayment, so no payment authorization is required.
        // Defense-in-depth: enforce the enable flag HERE (not only in the /mcp route) so every adapter
        // — MCP today, ACP/UCP tomorrow — inherits the gate and can't reach it with the flag off.
        if (!hostedLinkEnabled) {
          throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op: opId, reason: 'hosted_link_disabled' });
        }
        return createPaymentLink({ kernel, upstream }, params, ctx);

      case 'get_order': {
        if (!nonEmpty(params.order_id)) throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'missing_order_id' });
        const orderId = params.order_id;
        // ONE DISPATCH FOR EVERY ORDER-ID SHAPE (orderIdShape below). Each shape has exactly one reader, and each
        // reader answers a caller that does not own the id the way that id's owner-of-record answers it: not found,
        // or (a hand-off) the backend's 409 not_owner. Never another partner's data.
        //   - a RAIL PURCHASE (`pp_`/`rp_`/`ap_`): the backend's rail-neutral ledger read, owner-scoped in SQL on
        //     the calling agent AND buyer (the caller's own credentials, never the internal key). A foreign agent
        //     or buyer is 404 purchase_not_found -> QUOTE_NOT_FOUND, the same answer as an untracked kernel order.
        //   - a UCP STOREFRONT HAND-OFF (`esc_`, FIX_PLAN O-02): the backend's hand-off record, answered only to the
        //     partner it was recorded for (a foreign partner is 409 not_owner -> STATE_LINKAGE_MISMATCH; an unknown
        //     record or a binding that does not match is 404 -> QUOTE_NOT_FOUND).
        //   - anything else is a KERNEL ORDER (below).
        // A reader returns null while its own switches are off (AGENT_PURCHASE_ORDER_READ_ENABLED;
        // UCP_STOREFRONT_HANDOFF_RECORD_ENABLED with PARTNER_IDENTITY_FORWARDING_ENABLED) or for an id it does not
        // decode: the id then takes the kernel path exactly as before its lane existed, which fails closed
        // (QUOTE_NOT_FOUND: the kernel tracks no such order).
        switch (orderIdShape(orderId)) {
          case ORDER_ID_SHAPE.agentPurchase: {
            if (typeof readAgentPurchase !== 'function') break;
            const answered = await readAgentPurchase(orderId, ctx);
            if (answered != null) return agentPurchaseOrder(orderId, answered);
            break;
          }
          case ORDER_ID_SHAPE.storefrontHandoff: {
            if (typeof readStorefrontHandoff !== 'function') break;
            const answered = await readStorefrontHandoff(orderId, ctx);
            if (answered != null) return storefrontHandoffOrder(orderId, answered);
            break;
          }
          default:
            break;
        }
        // A KERNEL ORDER. Fail CLOSED (Codex P0): prove kernel ownership before any read. requireOwnedOrder answers
        // QUOTE_NOT_FOUND for an id the kernel never tracked AND for another agent's, buyer's or session's order
        // (the kernel's STATE_LINKAGE_MISMATCH would confirm the id exists); store errors propagate.
        //
        // WHERE ISOLATION IS ENFORCED TODAY: HERE, AND ONLY HERE. The backend read that follows (get_order_status:
        // GET /agent/v2/orders/{id}/tracking and GET /agent/v2/orders/{id}, src/server.js
        // invokeCommerceKernelRawUpstream) is sent on this gateway's OWN service key, with no partner assertion
        // (get_order_status is not in PARTNER_IDENTITY_OPS, src/attribution/issuingAgentAssertion.js) and no
        // buyer identity those routes read (a GET carries no body, so the `user_ref` below never leaves this
        // process). The backend's own check there, order.agent_id == the calling key's agent, therefore proves
        // only that the order is one this gateway placed; it cannot tell one partner or buyer from another.
        const owned = await requireOwnedOrder(kernel, orderId, ctx);
        if (params.require_bound_order === true && (!ctx.acp_session_id || owned.acp_session_id !== ctx.acp_session_id
            || !owned.merchant_of_record || (typeof ctx.allowMerchant === 'function' && !await ctx.allowMerchant(owned.merchant_of_record)))) {
          throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'order_not_found' });
        }
        return read('get_order_status', { status: { order_id: orderId, user_ref: ctx.user_ref } });
      }

      case 'request_after_sales':
        // Backstop, as for exchange_payment_token below: the pre-gate check above already threw this.
        throw refusalFor(opId);

      case 'start_identity_linking':
        // OAuth identity linking is performed at the edge (verified token -> ctx.user_ref), not in the kernel.
        throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { reason: 'identity_linking_is_edge_oauth', op: opId });

      case 'exchange_payment_token':
        // Backstop: the pre-gate `op.refusalOnly` check above already threw this. Kept so the refusal survives
        // even if the contract flag is ever dropped — an operation that vaults cardholder data must never be
        // able to fall through to the kernel because of an edit elsewhere.
        throw refusalFor(opId);

      default:
        throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op: opId });
    }
  }

  // EVERY get_order ANSWERED QUOTE_NOT_FOUND SAYS THE SAME WORDS, whichever reader found nothing. The code's own words
  // are about a quote ("Let me get a new price"), said to an agent asking about an order the buyer may already have
  // placed. Code and `reason` are unchanged, and so is every other refusal (a hand-off read by an agent or a session
  // it was not made for keeps STATE_LINKAGE_MISMATCH).
  async function executeOperation(opId, params, ctx) {
    try {
      return await execute(opId, params, ctx);
    } catch (err) {
      if (opId === 'get_order' && err instanceof PivotaCommerceError && err.code === 'QUOTE_NOT_FOUND') {
        throw new PivotaCommerceError('QUOTE_NOT_FOUND', afterSalesAnswer.orderNotFoundDetail(err.detail));
      }
      throw err;
    }
  }

  return { execute: executeOperation };
}

// complete = (idempotent, replayable on the base key) resolve locked quote -> verify payment authorization ->
// createOrder -> re-check the attestation against the minted order -> mintConfirmation -> submitPayment.
//
// The verify comes BEFORE createOrder deliberately. createOrder claims the quote single-use (INV-1), so
// verifying after it meant a complete whose authorization did NOT verify permanently burned the checkout
// session: no order was payable and no money had moved, yet a retry with a CORRECTED authorization got
// QUOTE_ALREADY_USED ("this checkout was already completed" — untrue). Nothing is lost by verifying first:
// the binding invariant is over the money (amount/currency/merchant), the checkout session and the buyer,
// and the LOCKED QUOTE fixes all of those before an order exists — createOrder derives order.amount_total /
// currency / merchant_of_record from that same snapshot. Step 3 re-checks the attestation against the
// authoritative order anyway, so a divergence still fails closed before any confirmation or charge.
async function completeCheckout(
  { kernel, verifyPaymentAuthorization, submitDelegatedPayment, delegatedTokenHandoffEnabled },
  params,
  ctx,
) {
  if (!nonEmpty(params.session_id)) throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'missing_session_id' });

  // THE ROUTING DECISION, taken once and before anything else reads the authorization. P5 of the routing
  // design: it must precede the kernel verifier. Flag OFF (default) ⇒ always null ⇒ every line below behaves
  // exactly as it did before this lane existed.
  // Scoped to the ACP door (review F2). This branch lives in the SHARED completeCheckout, and the MCP tool
  // surface also accepts a free-form `payment_authorization` — so without this an /mcp completion carrying an
  // `spt_` would route here too, under a flag named ACP_SPT_GATEWAY_HANDOFF_ENABLED, and would write
  // `protocol_name: 'acp'` onto the backend order. That field is exactly what the backend's off-session gate
  // keys on, so a false value there is a falsified provenance record on the money path. The door declares
  // itself in ctx; anything that is not the ACP door takes the verifier path unchanged.
  const delegatedToken = flagOn(delegatedTokenHandoffEnabled) && ctx?.protocol === DELEGATED_LANE_PROTOCOL
    ? delegatedPspToken(params.payment_authorization)
    : null;

  if (typeof verifyPaymentAuthorization !== 'function' && !delegatedToken) {
    // Fail closed: never complete a charge without a way to verify the buyer's payment authorization.
    //
    // The delegated-PSP-token lane is exempt because it never calls this verifier — its trust anchor is
    // Stripe's enforcement of the token's usage_limits at confirmation on the merchant's key (§3), not a JWS
    // attestation. Requiring an unrelated JWKS verifier to be configured would gate that lane on something it
    // does not use. Its OWN fail-closed gates are the flag, the route-level submit_payment kill-switch, and
    // the dispatcher-presence check in completeWithDelegatedPspToken.
    throw new PivotaCommerceError('CONFIRMATION_INVALID', { reason: 'no_payment_authorization_verifier' });
  }
  if (params.payment_authorization == null) {
    // Require the authorization up front — don't create an order (and consume the single-use quote) for a
    // request that carries no payment authorization at all.
    throw new PivotaCommerceError('CONFIRMATION_INVALID', { reason: 'missing_payment_authorization' });
  }

  // Cross-user replay defense (Codex re-review): idempotency keys are caller-chosen and NOT globally unique
  // across users, and the ledger short-circuits a replay BEFORE ownership is checked. So namespace EVERY
  // ledger key on this money path by the verified buyer + session: User B replaying User A's captured
  // key+body lands on a DIFFERENT ledger key and can never read back A's cached {order, payment}. The scope
  // also makes the base always long enough for the ledger's min-length check, regardless of the raw key.
  const base = scopedBaseKey(params.idempotency_key, ctx);

  // Codex P1: make the WHOLE complete idempotent + replayable on the base key. A retry after a SUCCESSFUL
  // complete returns the original {order, payment} (no IDEMPOTENCY_CONFLICT from a freshly-minted token, no
  // re-charge). A retry after a FAILED verify (no charge yet) is allowed — the ledger releases the key
  // because sideEffectDone is still false. That release only makes retrying POSSIBLE; what makes it
  // SUCCEED is that a failed verify now happens before createOrder, so the quote is still unspent.
  //
  // On retry keys, precisely (an earlier draft of this comment got it wrong): after a FAILED verify the
  // ledger has COMPARE-AND-DELETED its record, so there is nothing left to conflict with — the buyer may
  // retry a corrected authorization on the SAME key or a new one, and both work. A fingerprint conflict
  // only arises while a prior attempt is still pending/done/ambiguous, i.e. never on this recovery path.
  // The inner createOrder/submitPayment ledgers remain the charge-once backstop.
  const { result } = await kernel.idempotency.run(
    base,
    {
      op: 'complete_checkout_session',
      user_ref: ctx.user_ref,
      acp_session_id: ctx.acp_session_id ?? null,
      session_id: params.session_id,
      authorization_checkout_session_id: params.authorization_checkout_session_id ?? null,
      payment_authorization: params.payment_authorization,
      shipping_address: params.shipping_address ?? null,
    },
    async (runCtx) => {
      // createOrder and submitPayment cannot share an idempotency key (different fingerprints conflict in the
      // ledger), so derive distinct, stable sub-keys from the single (user-scoped) base (a retry replays both).
      const orderKey = `${base}:order`;
      const payKey = `${base}:pay`;

      // 1. INV-1/5: resolve the session's LOCKED quote. This is a READ — it enforces existence, expiry and
      //    user/session linkage exactly as createOrder does, but it does NOT claim the quote (createOrder's
      //    atomic putIfAbsent is what makes a quote single-use). So it hands us the authoritative money —
      //    the same snapshot createOrder will price the order from — while the session is still spendable.
      const quote = await kernel.quotes.resolveForOrder(params.session_id, ctx);
      // resolveForOrder matches createOrder on existence, expiry and user/session linkage but NOT on the
      // single-use claim, so without this a SPENT quote would reach the verifier — presenting the buyer's
      // grant before refusing. That costs nothing with a pure-crypto verifier, but a verifier that consumes
      // the grant (PSP-side validation, a jti replay cache) would burn it and answer CONFIRMATION_INVALID
      // where the honest answer is QUOTE_ALREADY_USED — the same misreporting this reordering set out to fix.
      // Advisory only: createOrder's atomic claim below is still the enforcement, so a concurrent claim that
      // lands after this read is refused there, exactly as before.
      if (typeof kernel.isQuoteClaimed === 'function' && (await kernel.isQuoteClaimed(quote.quote_id))) {
        throw typeof kernel.quoteAlreadyUsed === 'function'
          ? await kernel.quoteAlreadyUsed(quote.quote_id, ctx)
          : new PivotaCommerceError('QUOTE_ALREADY_USED', { quote_id: quote.quote_id });
      }

      // THE MARKETS A DOOR NAMES FOR THIS COMPLETION (judgeSessionMarkets): the money about to be taken is the
      // locked quote's, so it is the locked quote's currency that is judged, here, before either payment lane and
      // before anything irreversible (no order, no authorization presented, no charge). A refusal is raised inside
      // the idempotency run with no side effect done, so the caller's key is released with it.
      judgeSessionMarkets(params, quote);

      // AN ADDRESS TO SHIP TO, ON THE DOOR THAT STATES IT IS REQUIRED HERE (completionRequiresFulfillmentAddress).
      // The address the order below would be created with is the locked quote's, completed by this request's:
      // computed by the function kernel.createOrder builds the order's address with (effectiveShippingAddress),
      // so what is judged here is what would be sent. When that is not a complete address, there is nothing to
      // create an order with, and so no buyer country either: refused by name here, after the market rule and
      // before either payment lane, with no authorization presented, no order asked for and nothing charged.
      // Raised inside the idempotency run with no side effect done, so the caller's key is released with it.
      // The tool doors state the same requirement through their own member (toolDoorAddressStep).
      const addressStep = completionRequiresFulfillmentAddress(params, ctx);
      if (addressStep) assertAddressToShipTo(quote, params, addressStep);

      // --- THE BRANCH (decided above, taken here) -------------------------------------------------------
      // A delegated PSP token (`spt_`) is routed to the backend's off-session money endpoint INSTEAD of being
      // handed to the verifier — which would answer CONFIRMATION_INVALID / unknown_authorization_method, its
      // correct answer for a token it cannot attest. The branch is taken HERE, after the shared prologue, so
      // quote ownership, expiry, buyer/session linkage and the spent-quote pre-check are enforced in exactly
      // ONE place for both lanes, and the whole completion stays inside the same user-scoped idempotency run.
      if (delegatedToken) {
        return completeWithDelegatedPspToken(
          { kernel, submitDelegatedPayment },
          { params, ctx, runCtx, quote, orderKey, payKey, token: delegatedToken },
        );
      }

      // Shaped like the order the kernel is about to mint, so the ONE attestation check runs against the
      // quote here and against the real order in step 3 with no second, drifting copy of the rules.
      const authorized = {
        amount_total: quote.locked_totals?.total,
        currency: quote.currency,
        merchant_of_record: quote.merchant_of_record,
      };

      // 2. INV-3: verify the buyer's payment authorization (ACP delegated token / AP2 Checkout Mandate) BEFORE
      //    anything irreversible — before the quote is consumed and long before minting confirmation. Codex P0:
      //    require a POSITIVE attestation, not merely a non-throw — a verifier that silently returns
      //    (undefined / {ok:false}) for malformed auth must FAIL CLOSED — and the attestation must MATCH the
      //    authoritative amount/currency/buyer.
      const attestation = await verifyPaymentAuthorization(params.payment_authorization, {
        // No order exists yet, by design. order_id was never part of the binding invariant
        // (assertPaymentBinding checks merchant/amount/currency/checkout session/buyer/expiry and never reads
        // it); the checkout session id below is what ties a grant to THIS checkout.
        order_id: null,
        user_ref: ctx.user_ref,
        amount: authorized.amount_total,
        currency: authorized.currency,
        merchant_id: authorized.merchant_of_record,
        checkout_session_id: nonEmpty(params.authorization_checkout_session_id)
          ? params.authorization_checkout_session_id
          : params.session_id,
        ctx,
      });
      assertAttestation(attestation, authorized, ctx);

      // 3. Order from the locked quote (this is what claims it single-use); amount is the server-side
      //    snapshot, not the caller's. Then re-check the attestation against the AUTHORITATIVE order and
      //    confirm its merchant too. The order is derived from the very snapshot we just verified against, so
      //    these must agree; a divergence means the money we are about to charge is not the money the buyer
      //    authorized — fail CLOSED here, before any confirmation is minted. (The authorization is verified
      //    ONCE: re-running the verifier would re-present a single-use/nonce-bearing grant.)
      const order = await kernel.createOrder(
        { idempotency_key: orderKey, order: { quote_id: params.session_id, shipping_address: params.shipping_address ?? {} } },
        ctx,
      ).catch((err) => { throw holdOuterAttemptOnUnknownCreate(err, runCtx); });
      assertAttestation(attestation, order, ctx);
      // Require the field on BOTH sides: a bare string compare would pass when both are absent
      // ("undefined" === "undefined"), which is exactly the regression class this line exists to catch.
      // (previewQuote already refuses a quote with no merchant_of_record, so this is defense in depth.)
      if (!nonEmpty(order.merchant_of_record) || !nonEmpty(authorized.merchant_of_record)
        || String(order.merchant_of_record) !== String(authorized.merchant_of_record)) {
        throw new PivotaCommerceError('CONFIRMATION_INVALID', { reason: 'authorization_merchant_mismatch' });
      }

      // 4. host-mint the confirmation (ownership + amount/currency bound inside the kernel).
      const confirmation_token = await kernel.mintConfirmation({ order_id: order.order_id }, ctx);

      // 5. INV-2/4: charge once; amount/currency from the order, never the caller. From here a failure is
      //    AMBIGUOUS (a charge may have landed) — mark the outer attempt so a base-key retry can't re-run it.
      runCtx.sideEffectDone = true;
      const payment = await kernel.submitPayment(
        {
          idempotency_key: payKey,
          confirmation_token,
          payment: { order_id: order.order_id, expected_amount: order.amount_total, currency: order.currency },
        },
        ctx,
      ).catch((err) => { throw answerAfterOrder(err, order.order_id, KERNEL_OUTCOME_UNKNOWN_REASONS.payment); });

      return { order, payment };
    },
  );
  return result;
}

// The DELEGATED-PSP-TOKEN lane. Runs INSIDE completeCheckout's idempotency run, on the already-resolved
// (owned, unexpired, unspent) locked quote — it never re-derives any of that, and it never re-enters the
// ledger under a second base key.
//
// What differs from the normal lane, and only this:
//   - no attestation is claimed. There is no verifier call, and nothing here fabricates an `ok:true`. The
//     buyer's authorization is attested by STRIPE at confirmation, on the merchant's key (usage_limits,
//     merchant scope, single use). §3 of the routing design: a different trust anchor, not a waived one.
//   - the charge is dispatched to the backend's off-session money endpoint instead of the hosted-checkout
//     surface `kernel._upstream('submit_payment')` routes to. Everything AROUND the charge — the per-order
//     lock, the payable-status allowlist, the amount/currency pin from the kernel's own order record, the
//     host-minted confirmation token, the durable charge_pending write BEFORE dispatch, the attempt-scoped
//     idempotency key — still runs, because the dispatch is injected into kernel.submitPayment rather than
//     replacing it.
//
// THE TOKEN IS NEVER PERSISTED OR LOGGED. It lives only in this function's arguments and in the dispatch
// closure: it is not part of any idempotency fingerprint, not written to the order record, and never placed
// in a PivotaCommerceError detail (which flows to logs and to /invoke error bodies).
async function completeWithDelegatedPspToken(
  { kernel, submitDelegatedPayment },
  { params, ctx, runCtx, quote, orderKey, payKey, token },
) {
  // Fail closed BEFORE the quote is claimed: with no dispatcher wired there is no way to charge this token,
  // and burning the single-use quote for a completion that cannot proceed is the QUOTE_ALREADY_USED trap
  // PR #1902 removed. Nothing irreversible has happened at this point, so the ledger releases the base key
  // and the buyer may retry once the lane is wired.
  if (typeof submitDelegatedPayment !== 'function') {
    throw new PivotaCommerceError('CONFIRMATION_INVALID', { reason: 'no_delegated_payment_dispatcher' });
  }

  // 1. Order from the locked quote — SAME call as the normal lane, so INV-1's single-use claim, the
  //    createOrder idempotency ledger and `quote_id: quote.upstream_quote_id` (the backend's OWN quote id,
  //    i.e. the price the agent was quoted) are all inherited rather than reimplemented.
  //
  //    `metadata.protocol_name = 'acp'` is REQUIRED, not decorative: without it the backend's off-session
  //    gate evaluates guarded=False/engaged=False and the delegated-token capture lane never engages — the
  //    charge falls to a client-confirm path that cannot complete off-session. The gateway's own order
  //    metadata builder merges rather than replaces, so this key survives to POST /agent/v2/orders alongside
  //    whatever else that builder adds.
  //
  //    RESOLVED (traced in pivota-backend origin/main): applyStrictHostedOrderMetadata also stamps
  //    `metadata.agent_v2.{checkout_provider:'pivota_hosted_checkout', hosted_checkout:true}` on every order,
  //    including this one — which is not a hosted checkout. The backend's off-session lane reads only
  //    `protocol_name` and `payment_flow` from order metadata (agent_payment_sdk / acp_offsession_payment /
  //    acp_offsession_capture contain no reference to the hosted keys, and the gateway never sets
  //    `payment_flow`), so those keys are inert here. Left in place: they are honest about which builder made
  //    the order, and removing them would change the normal lane too.
  const order = await kernel.createOrder(
    {
      idempotency_key: orderKey,
      order: {
        quote_id: params.session_id,
        shipping_address: params.shipping_address ?? {},
        metadata: { protocol_name: DELEGATED_LANE_PROTOCOL },
      },
    },
    ctx,
  ).catch((err) => { throw holdOuterAttemptOnUnknownCreate(err, runCtx); });

  // 2. The money the backend will charge must be the money the locked quote fixed — the amount the buyer's
  //    token allowance was sized against. createOrder derives both from that snapshot and cross-checks the
  //    backend's own figures, so a divergence here means a kernel/adapter regression. Fail CLOSED, before any
  //    confirmation is minted and before any charge. (Same three checks the normal lane runs in its step 3;
  //    there they compare against the attestation, here against the snapshot itself.)
  if (!Number.isSafeInteger(order.amount_total) || order.amount_total !== quote.locked_totals?.total) {
    throw new PivotaCommerceError('CONFIRMATION_INVALID', { reason: 'delegated_amount_mismatch' });
  }
  if (!nonEmpty(order.currency) || !nonEmpty(quote.currency)
    || String(order.currency).toUpperCase() !== String(quote.currency).toUpperCase()) {
    throw new PivotaCommerceError('CONFIRMATION_INVALID', { reason: 'delegated_currency_mismatch' });
  }
  // Require the field on BOTH sides — a bare string compare passes when both are absent.
  if (!nonEmpty(order.merchant_of_record) || !nonEmpty(quote.merchant_of_record)
    || String(order.merchant_of_record) !== String(quote.merchant_of_record)) {
    throw new PivotaCommerceError('CONFIRMATION_INVALID', { reason: 'delegated_merchant_mismatch' });
  }

  // 3. Host-mint the confirmation (ownership + amount/currency bound inside the kernel), exactly as the
  //    normal lane does. submitPayment consumes it; keeping it means INV-3's host-minted binding still gates
  //    this charge even though the buyer's authorization is attested downstream.
  const confirmation_token = await kernel.mintConfirmation({ order_id: order.order_id }, ctx);

  // 4. Charge once. From here a failure is AMBIGUOUS — the backend may have dispatched to Stripe — so mark
  //    the outer attempt: the ledger records the base key 'ambiguous' and refuses a same-key retry, while a
  //    NEW-key retry is refused by the quote's single-use claim (QUOTE_ALREADY_USED). Neither route can mint
  //    a second charge.
  runCtx.sideEffectDone = true;
  const payment = await kernel.submitPayment(
    {
      idempotency_key: payKey,
      confirmation_token,
      payment: { order_id: order.order_id, expected_amount: order.amount_total, currency: order.currency },
    },
    ctx,
    {
      // The token rides the closure, NOT the payment payload — so it stays out of the submit_payment
      // idempotency fingerprint and out of the kernel's order record. amount/currency/idempotency_key are
      // supplied BY the kernel from its authoritative record; this closure may not choose its own.
      dispatch: async ({ order_id, amount, currency, idempotency_key }) => submitDelegatedPayment({
        order_id,
        amount,
        currency,
        idempotency_key,
        token,
        user_ref: ctx.user_ref,
      }),
    },
  ).catch((err) => { throw answerAfterOrder(err, order.order_id, KERNEL_OUTCOME_UNKNOWN_REASONS.payment); });

  return { order, payment };
}

// GUEST hosted checkout (grant-free). Locks the quote into an order (server-side amount) and asks the
// backend to mint a HOSTED checkout surface (Stripe Checkout page) the buyer pays on. This path MUST NEVER
// call kernel.submitPayment / charge: the agent only ever hands the buyer a page; the buyer authorizes
// payment by paying on it, and the PSP webhook finalizes the order. So no delegated payment grant is needed.
async function createPaymentLink({ kernel, upstream }, params, ctx) {
  if (!nonEmpty(params.session_id)) throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'missing_session_id' });
  if (typeof upstream !== 'function') {
    throw new PivotaCommerceError('MERCHANT_UNAVAILABLE', { reason: 'no_upstream_for_hosted_checkout' });
  }
  // User-scoped, single-use-quote, replay-safe — same base-key discipline as complete (so a retry returns
  // the SAME order + checkout link, never a second order or a second hosted session).
  const base = scopedBaseKey(params.idempotency_key, ctx);
  const { result } = await kernel.idempotency.run(
    base,
    {
      op: 'create_payment_link',
      user_ref: ctx.user_ref,
      acp_session_id: ctx.acp_session_id ?? null,
      session_id: params.session_id,
      customer_email: params.customer_email ?? null,
      shipping_address: params.shipping_address ?? null,
      return_url: params.return_url ?? null,
    },
    async (runCtx) => {
      const orderKey = `${base}:order`;
      // 0. A DOOR THAT STATES AN ADDRESS IS REQUIRED HERE (toolDoorAddressStep) is answered by name, before an order is
      //    asked for: read the session (ownership + expiry, as createOrder does), answer a spent one as spent first
      //    (so a used session is never told it lacks an address), then judge the address the order would be created
      //    with. Raised with no side effect done, so the key is released and no claim is taken. Read-only; createOrder's
      //    atomic claim below is still the enforcement. A door that states nothing is exactly as before.
      const addressStep = toolDoorAddressStep(params, ctx);
      if (addressStep) {
        const quote = await kernel.quotes.resolveForOrder(params.session_id, ctx);
        if (typeof kernel.isQuoteClaimed === 'function' && (await kernel.isQuoteClaimed(quote.quote_id))) {
          throw await kernel.quoteAlreadyUsed(quote.quote_id, ctx);
        }
        assertAddressToShipTo(quote, params, addressStep);
      }
      // 1. INV-1/5: order from the session's locked quote; amount is the server-side snapshot, not the caller's.
      const order = await kernel.createOrder(
        { idempotency_key: orderKey, order: { quote_id: params.session_id, shipping_address: params.shipping_address ?? {} } },
        ctx,
      ).catch((err) => { throw holdOuterAttemptOnUnknownCreate(err, runCtx); });
      // 2. Mint the HOSTED checkout surface. Creating a backend session is a side effect; mark it so a
      //    base-key retry replays the cached link rather than minting a second session. NO CHARGE happens
      //    here — the buyer pays on the returned page.
      runCtx.sideEffectDone = true;
      const hosted = await upstream('create_payment_link', {
        order_id: order.order_id,
        customer_email: params.customer_email ?? null,
        shipping_address: params.shipping_address ?? null,
        return_url: params.return_url ?? null,
        user_ref: ctx.user_ref,
      }).catch((err) => { throw answerAfterOrder(err, order.order_id, KERNEL_OUTCOME_UNKNOWN_REASONS.paymentLink); });
      // accept either a flat shape ({checkout_url,...}) or the backend's nested {checkout_session:{hosted_url,...}}.
      const cs = (hosted && typeof hosted.checkout_session === 'object' && hosted.checkout_session) || hosted || {};
      const checkout_url = cs.hosted_url ?? cs.checkout_url ?? cs.url ?? cs.redirect_url ?? null;
      if (!nonEmpty(checkout_url)) {
        // fail closed: a hosted-checkout op that didn't return a payable URL must not look successful. An answer that
        // names no page (empty, unreadable, or simply none) says nothing about whether one was opened: an unknown
        // outcome, with the order's id.
        throw kernelOutcomeUnknown(KERNEL_OUTCOME_UNKNOWN_REASONS.paymentLink, order.order_id);
      }
      // The URL is surfaced verbatim to the buyer; require https so a malformed/typo'd upstream field can't
      // relay a non-secure or javascript:/data: link. (Host allowlisting is a further hardening option.)
      let parsedUrl;
      try { parsedUrl = new URL(checkout_url); } catch { parsedUrl = null; }
      if (!parsedUrl || parsedUrl.protocol !== 'https:') {
        throw new PivotaCommerceError('MERCHANT_UNAVAILABLE', { reason: 'hosted_checkout_bad_url', order_id: order.order_id });
      }
      return {
        order_id: order.order_id,
        status: 'awaiting_payment',
        checkout_url,
        checkout_session_id: cs.checkout_session_id ?? cs.session_id ?? null,
        expires_at: cs.expires_at ?? null,
        currency: order.currency,
        amount_total: order.amount_total,
      };
    },
  );
  return result;
}

// A payment-authorization verifier must return a POSITIVE attestation that matches the authoritative order.
// Absence-of-throw is NOT success (Codex P0). Codex re-review: the echo fields are MANDATORY, not optional —
// a verifier returning bare {ok:true} (no amount/currency/user_ref) proves nothing about WHICH order/buyer it
// authorized, so an authorization bound to a different user or amount would slip through. Require all three
// present AND exactly matching the authoritative order; anything missing or mismatched fails CLOSED.
function assertAttestation(attestation, order, ctx) {
  if (!attestation || attestation.ok !== true) {
    throw new PivotaCommerceError('CONFIRMATION_INVALID', { reason: 'payment_authorization_not_attested' });
  }
  if (!Number.isSafeInteger(attestation.amount) || attestation.amount !== order.amount_total) {
    throw new PivotaCommerceError('CONFIRMATION_INVALID', { reason: 'authorization_amount_mismatch' });
  }
  if (typeof attestation.currency !== 'string' || attestation.currency.toUpperCase() !== String(order.currency).toUpperCase()) {
    throw new PivotaCommerceError('CONFIRMATION_INVALID', { reason: 'authorization_currency_mismatch' });
  }
  if (attestation.user_ref !== ctx.user_ref) {
    throw new PivotaCommerceError('CONFIRMATION_INVALID', { reason: 'authorization_user_mismatch' });
  }
}

async function cancelSession(kernel, params, ctx) {
  const order_id = params.order_id;
  if (!nonEmpty(order_id) && cancelClaimsSession(params, ctx)) {
    // A SESSION THAT NEVER BECAME AN ORDER, ON THE DOOR THAT RECORDS ITS CANCELLATIONS. The cancellation takes the
    // quote's single-use claim, the same record createOrder takes, so a cancellation and a completion of one
    // session are decided by one atomic write and exactly one of them wins:
    //   - the cancellation holds the claim: no completion can create an order from this quote, now or later;
    //   - an order holds it (a completion got there first, finished or still in flight): the session is not
    //     cancelled, and the caller is told so instead of "canceled".
    // Cancelling again is the same answer: a claim this door's cancellation already holds is not a refusal.
    if (!nonEmpty(params.session_id)) throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'missing_session_id' });
    const claimed = await kernel._quoteClaims.putIfAbsent(params.session_id, { canceled: true });
    if (!claimed) {
      const held = await kernel._quoteClaims.get(params.session_id);
      if (!(held && held.canceled === true)) {
        throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op: 'cancel_checkout_session', reason: 'session_already_ordered' });
      }
    }
    return { session_id: params.session_id, order_id: null, status: 'canceled' };
  }
  if (!nonEmpty(order_id)) {
    // A SESSION, NAMED BY ITS SESSION ID ALONE (CHECKOUT_CANCEL_UPSTREAM_ENABLED off, any door but the ACP REST one,
    // which states its own rule above). "canceled" is said only when it is true: this cancellation takes the session's
    // claim (below), or a cancellation already holds it. A session that became an order is refused by that name (with
    // the order's id, when it is this caller's), and a session whose order call has an unknown outcome is refused by
    // that name. Ownership and expiry first, as every other read of a session.
    const op = 'cancel_checkout_session';
    if (!nonEmpty(params.session_id)) throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'missing_session_id' });
    const snapshot = await kernel.quotes.resolveForOrder(params.session_id, ctx);
    // A SESSION WITH NO ORDER IS CANCELED BY TAKING ITS QUOTE'S SINGLE-USE CLAIM, the record an order takes, exactly as
    // the upstream-cancel lane does (cancelSessionUpstream): one atomic write decides a cancellation and a completion
    // of one session, and exactly one of them wins. Once the cancellation holds it, no completion or payment link can
    // create an order from this quote. Nothing exists at the store to cancel; "canceled" is now true here.
    if (await kernel._quoteClaims.putIfAbsent(snapshot.quote_id, { canceled: true })) {
      return { session_id: params.session_id, order_id: null, status: 'canceled' };
    }
    // The claim is held: by a cancellation (canceled again: the same answer), or by an order or an order call.
    const claim = await claimStateOf(kernel, snapshot.quote_id, ctx);
    if (claim && claim.canceled) return { session_id: params.session_id, order_id: null, status: 'canceled' };
    if (claim && claim.order_id) {
      // `upstream_cancel: false`: nothing this door can do cancels that order at the store (the surface says so).
      throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op, reason: 'session_already_ordered', order_id: claim.order_id, upstream_cancel: false });
    }
    // An order was asked for and this gateway holds none for it (still in flight, or its outcome is unknown).
    // An order was asked for and this gateway holds none for it (still in flight, or its outcome is unknown); or the
    // claim went away between the two reads (an order call that was refused by name gave it back): not canceled.
    throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op, reason: claim ? 'session_order_outcome_unknown' : 'session_not_ordered_not_canceled', upstream_cancel: false });
  }
  // AN ORDER, NAMED BY ITS ID (CHECKOUT_CANCEL_UPSTREAM_ENABLED off, every door). No cancellation reaches the store from
  // here, so "canceled" would only mark this gateway's row while the order's payment page stays payable: it is never
  // said. An order this caller owns is refused by name (`order_cancel_not_available`, `upstream_cancel: false`; a paid
  // or charging one keeps its own refusal); an id the kernel never held, and another caller's order, are not found,
  // the same answer for both (requireOwnedOrder), so nobody learns that someone else's order exists. Nothing is written.
  const op = 'cancel_checkout_session';
  const o = await requireOwnedOrder(kernel, order_id, ctx);
  const acpDoor = Boolean(ctx && ctx.protocol === ADDRESS_MARKET_PROTOCOL);
  if (o.status === 'paid' || o.status === 'charge_pending') {
    throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', {
      reason: 'cannot_cancel_paid_or_pending', order_id,
      // The ACP REST door says what happened in its own words; every other door's answer is as it was.
      ...(acpDoor ? {
        // A refund is the merchant's only for money that moved: said outright for a paid order, and only as "if it is
        // charged" for a payment still under way, whose outcome is not known yet.
        acp_message: o.status === 'paid'
          ? `This checkout session's order was paid, so it was not canceled. Do not tell the buyer it was canceled; read the session with ${ACP_SESSION_READ}; a refund is the merchant's to make.`
          : `This checkout session's order has a payment under way, so it was not canceled, and the payment's outcome is not known yet. Do not tell the buyer it was canceled; read the session with ${ACP_SESSION_READ}; if it is charged, a refund is the merchant's to make.`,
        acp_detail: { reason: 'cannot_cancel_paid_or_pending', canceled: false, order_status: o.status },
      } : {}),
    });
  }
  // The words depend on the order's status (`order_status`, the kernel's own, beside the id): an order still unpaid may
  // have an open payment page; one whose payment failed is not said to have one; one that already reads canceled here
  // is said to, and pointed to get_order. The ACP REST door answers in its own words (it has no get_order tool).
  const status = typeof o.status === 'string' && /^[a-z][a-z_]{0,31}$/.test(o.status) ? o.status : null;
  const words = acpDoor ? acpOrderCancelWords(status) : null;
  throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', {
    op, reason: 'order_cancel_not_available', order_id, upstream_cancel: false, order_status: status,
    // `canceled: false` is this call's own result (it canceled nothing); a row that already reads canceled says so beside
    // it (`already_canceled`), so the two are never read as a contradiction.
    ...(words ? { acp_message: words, acp_detail: { reason: 'order_cancel_not_available', canceled: false, ...(status === 'canceled' ? { already_canceled: true } : {}), order_status: status } } : {}),
  });
}

// The ACP REST door's words for a flag-off cancel of a session that became an order, by the order's status.
const ACP_SESSION_READ = 'GET /checkout_sessions/{checkout_session_id}';
function acpOrderCancelWords(status) {
  if (status === 'canceled') {
    return `This checkout session's order already reads canceled here. This request did not cancel anything and sent nothing to the store. Read the session with ${ACP_SESSION_READ} before telling the buyer anything.`;
  }
  if (status === 'failed') {
    return `This checkout session became an order, and the order cannot be canceled from here: no cancellation reaches the store. Its payment did not go through. Do not tell the buyer it was canceled; read the session with ${ACP_SESSION_READ}, and if the buyer no longer wants it, the buyer should ask the merchant to cancel it.`;
  }
  return `This checkout session became an order, and the order cannot be canceled from here: no cancellation reaches the store, so any payment page opened for it stays open until it expires. Do not tell the buyer it was canceled; read the session with ${ACP_SESSION_READ}, and if the buyer no longer wants it, the buyer should not pay, or should ask the merchant to cancel it.`;
}

/** Does this read come from the ACP REST door, asking only what holds the session's claim (get_checkout_session)? */
function sessionClaimOnly(params, ctx) {
  return Boolean(ctx && ctx.protocol === ADDRESS_MARKET_PROTOCOL && params && params.session_claim_only === true);
}

/**
 * Does this cancellation come from the door that records a cancelled session and never pays one? The ACP REST door
 * says so on the call (`params.cancel_claims_session`), read only on a call that door built. Every other door's
 * cancellation of a session with no order is exactly what it was.
 */
function cancelClaimsSession(params, ctx) {
  return Boolean(ctx && ctx.protocol === ADDRESS_MARKET_PROTOCOL && params && params.cancel_claims_session === true);
}

// An order this caller does not own is NOT FOUND: the same answer as an id the kernel never tracked. The
// STATE_LINKAGE_MISMATCH `_requireOrder` raises for another user, session or agent would confirm to that caller
// that the id exists. Store errors and every other refusal propagate unchanged.
async function requireOwnedOrder(kernel, order_id, ctx) {
  try {
    return await kernel._requireOrder(order_id, ctx);
  } catch (err) {
    if (err instanceof PivotaCommerceError && err.code === 'STATE_LINKAGE_MISMATCH') {
      throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'order_not_found', order_id });
    }
    throw err;
  }
}

// FIX_PLAN C-11, behind CHECKOUT_CANCEL_UPSTREAM_ENABLED. The answer is the BACKEND's: it closes the hosted
// payment page at the PSP and cancels the order only while it is unpaid. "canceled" is said only when the backend
// said so; a paid order is refused with that reason (a refund is the merchant's, D-03), and an outcome the backend
// could not confirm is retriable and never reads as canceled.
async function cancelSessionUpstream({ kernel, cancelUpstreamOrder }, params, ctx) {
  const op = 'cancel_checkout_session';
  if (!nonEmpty(params.order_id)) {
    // A session (quote) that never became an order: nothing is payable upstream yet. Claim the quote so it can
    // never become one; the claim is the same single-use record createOrder takes, so a later
    // complete/create_payment_link on this session is refused QUOTE_ALREADY_USED. Ownership + expiry first.
    if (!nonEmpty(params.session_id)) throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'missing_session_id' });
    const snapshot = await kernel.quotes.resolveForOrder(params.session_id, ctx);
    const claimed = await kernel._quoteClaims.putIfAbsent(snapshot.quote_id, { canceled: true });
    if (!claimed) {
      // The session already became an order, whose id this call did not name: cancelling the session alone
      // would leave that order payable, so say so instead of answering "canceled".
      throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op, reason: 'session_already_ordered' });
    }
    return { session_id: params.session_id, order_id: null, status: 'canceled' };
  }

  const order_id = params.order_id;
  const record = await requireOwnedOrder(kernel, order_id, ctx);
  const outcome = await cancelUpstreamOrder(order_id, ctx);
  switch (outcome?.kind) {
    case 'canceled':
    case 'already_canceled':
      await kernel._orderStore.set(order_id, { ...record, status: 'canceled' });
      return { session_id: params.session_id ?? null, order_id, status: 'canceled' };
    case 'paid':
      throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op, reason: 'order_paid_not_canceled', order_id });
    case 'processing':
      throw new PivotaCommerceError('OPERATION_NOT_ALLOWED', { op, reason: 'payment_processing_not_canceled', order_id });
    case 'not_found':
      throw new PivotaCommerceError('QUOTE_NOT_FOUND', { reason: 'order_not_found', order_id });
    case 'not_confirmed': // the backend said 503 CANCEL_NOT_CONFIRMED: the same answer as no usable one
    default:
      throw new PivotaCommerceError('MERCHANT_UNAVAILABLE', { op, reason: 'cancel_not_confirmed', order_id });
  }
}

// Map a kernel quote snapshot → the canonical "checkout session" shape adapters return.
/** Best-effort on purpose: a mint failure must not take checkout availability down — its only
 * consequence is that AP2 (one payment method among several) fails closed at verification. The
 * hook logs its own failures; the session result stays authoritative either way. */
async function attachAp2CheckoutJwt(session, mint, ctx) {
  if (typeof mint !== 'function') return session;
  try {
    // BIND TO THE ID THE DOOR WILL VERIFY AGAINST, which is not always the kernel quote id.
    //
    // complete_checkout_session verifies against `authorization_checkout_session_id ?? session_id`,
    // and the ACP REST adapter is the ONLY caller that sets authorization_checkout_session_id
    // (= its acp_session_id). An ACP wallet never learns the kernel quote id, so a JWT minted over
    // session_id matched nothing it could assert: every ACP AP2 completion failed session_mismatch.
    //
    // Gate on ctx.protocol, NOT on the mere presence of ctx.acp_session_id. That field is on EVERY
    // door — the executor requires it for any op with requiresUserRef (see the linkage check
    // above), where it is the per-connection session the kernel binds quote<->order to. On the
    // native/MCP door nothing forwards it as authorization_checkout_session_id, so binding to it
    // there would break the door that currently works. Same discriminator the delegated-token lane
    // uses at DELEGATED_LANE_PROTOCOL.
    const bindsToDoorSession = ctx?.protocol === DELEGATED_LANE_PROTOCOL && nonEmpty(ctx?.acp_session_id);
    const jwt = await mint({
      checkout_session_id: bindsToDoorSession ? ctx.acp_session_id : session.session_id,
      expires_at: session.expires_at,
    });
    if (typeof jwt === 'string' && jwt !== '') session.ap2_checkout_jwt = jwt;
  } catch {
    /* field absent -> AP2 verification fails closed; nothing else is affected */
  }
  return session;
}

// What holds a session's claim, as this caller may be told it (kernel.quoteClaimState); null on a kernel without it.
async function claimStateOf(kernel, quoteId, ctx) {
  return typeof kernel.quoteClaimState === 'function' ? kernel.quoteClaimState(quoteId, ctx) : null;
}

/**
 * A session's status, by what holds its single-use claim:
 *   none                      `ready_for_payment` (it can still become an order);
 *   a cancellation            `canceled`;
 *   this caller's own order   `completed`, with `order_id` and the kernel's `order_status` of it (an unpaid order, or
 *                             one whose payment step is unknown, is `completed` as a session and not paid); an order
 *                             in a status this read does not know is `order_status_unknown` instead (never `completed`);
 *   an order not known here   `order_outcome_unknown` (an order call was made for it whose order this gateway does not
 *                             hold: still in flight, or its outcome is unknown). Never payable again either way.
 */
// The kernel order statuses a read knows (kernel.js writes these, and nothing else today). An order the kernel holds in
// any other status (one a later build writes, a record with none) is never read as plain `completed`: it reads
// `order_status_unknown`, with its id and that status when it is a plain word (else null).
export const KERNEL_ORDER_STATUSES = Object.freeze(['created', 'charge_pending', 'paid', 'failed', 'canceled']);
const KNOWN_ORDER_STATUS = new Set(KERNEL_ORDER_STATUSES);
function sessionClaimStatus(claim) {
  if (!claim) return { status: 'ready_for_payment', order_id: null };
  if (claim.canceled) return { status: 'canceled', order_id: null };
  if (!claim.order_id) return { status: 'order_outcome_unknown', order_id: null };
  if (KNOWN_ORDER_STATUS.has(claim.order_status)) return { status: 'completed', order_id: claim.order_id, order_status: claim.order_status };
  const raw = typeof claim.order_status === 'string' && /^[a-z][a-z_]{0,31}$/.test(claim.order_status) ? claim.order_status : null;
  return { status: 'order_status_unknown', order_id: claim.order_id, order_status: raw };
}
function withClaimStatus(session, claim) {
  if (!claim) return session;
  return { ...session, ...sessionClaimStatus(claim) };
}
// The session an update was sent, when it is this buyer's and is not open any more: `{ session_id, status, order_id }`.
// Best effort: a read that fails leaves the update's answer as it was.
async function previousSessionNote(kernel, sessionId, ctx) {
  if (!nonEmpty(sessionId)) return null;
  try {
    const owned = kernel.quotes && typeof kernel.quotes.ownedSnapshot === 'function'
      ? await kernel.quotes.ownedSnapshot(sessionId, ctx)
      : null;
    if (!owned) return null;
    const claim = await claimStateOf(kernel, owned.quote_id, ctx);
    if (!claim) return null;
    return { session_id: owned.quote_id, ...sessionClaimStatus(claim) };
  } catch {
    return null;
  }
}

function toSession(q) {
  return {
    session_id: q.quote_id,
    status: 'ready_for_payment',
    currency: q.currency,
    merchant_of_record: q.merchant_of_record,
    totals: q.locked_totals,
    line_items: q.line_items,
    expires_at: q.expires_at,
    acp_state: q.acp_state,
  };
}
