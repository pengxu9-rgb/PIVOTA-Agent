import { parseUcpItemId } from "./ucpVariantIds.js";
import moneyContract from '../../src/services/reapExpectedMoney.js';
import selectionContract from '../../src/services/reapSelectionWitness.js';
// The UCP↔canonical ARGUMENT adapter — step 3 of UCP transact.
//
// WHAT WAS STILL BROKEN AFTER #1962. Steps 1-2 taught the contract the UCP spec's flat tool NAMES
// (create_checkout, update_checkout, …) and gave the commerce surface a `ucp` dialect that routes those names
// to the same canonical operation, the same executor and the same kernel. But `ucpCommerceToolDefinitions`
// still published Pivota-NATIVE input schemas: `create_checkout` advertised `required:
// ["idempotency_key","quote"]`. A real platform sends UCP's wire shape — `{ meta, checkout: { line_items } }`
// — which carries none of those fields, so the call is rejected before it ever reaches the executor. The
// "advertised but not executable" defect simply moved from the tool NAME into its ARGUMENTS.
//
// This module is the translation, and it is a translation ONLY: UCP wire args -> the Pivota-native TOOL ARGS
// that commerceToolSurface's existing `toParams` allowlist + `applyBuyerIntake` already consume. Nothing here
// prices, resolves a variant, decides buyer identity or builds a quote. That is deliberate — the canonical
// quote builder, the attested-wins precedence, the variant resolution and the address completeness rule all
// live in safety-kernel/src/protocol/buyerIntake.js and are shared with the ACP REST door. A second quote
// builder here would recreate the twin-drift class this repo keeps paying for.
//
// SCHEMA AND MAPPER COME FROM ONE TABLE. Every entry below owns BOTH its `inputSchema` and its `map()`, so a
// field cannot be advertised without being read (or explicitly declared unread), and cannot be read without
// being advertised. mcp-server/test/ucpArgumentAdapter.test.js drives that equivalence rather than trusting it.
//
// ---- THE WIRE SHAPES, AND WHERE THEY COME FROM ---------------------------------------------------------
//
// LIVE-VERIFIED (cosrx UCP endpoint, 2026-07-13) via src/services/ucpBuyerAgentClient.js — the shapes Pivota
// itself sends when it acts as a BUYER against another merchant's UCP endpoint. Read `buildCheckoutArgs` and
// `addressToContextHints` there; they are the source, not this comment:
//   - create_checkout : { meta, checkout: { line_items?, cart_id?, buyer?, context?, attribution? } }
//   - update_checkout : the same PLUS a TOP-LEVEL `id` (NOT nested inside `checkout`)
//   - line_items      : [{ item: { id }, quantity }] — the id is NESTED under `item`, never a flat variant_id
//   - context         : DESTINATION HINTS ONLY — { address_country, address_region, postal_code }. There is
//                       no shipping_address on create_checkout at all.
//   - meta            : required at params.arguments.meta on both tools/list and tools/call; it carries
//                       `ucp-agent.profile` and, on state-changing calls, `idempotency-key`.
//
// ALSO LIVE-VERIFIED (same merchant, `tools/list`, 2026-08-13) — this pass exists because the two shapes
// below had NEVER been fetched, and one of them was wrong:
//   - get_checkout      : required ["meta","id"]. The extrapolation was correct.
//   - complete_checkout : required ["meta","id","checkout"], with `checkout.required = ["payment"]`. The
//                         extrapolation put `payment` at the TOP LEVEL and was WRONG. Published that way,
//                         this door would have refused every conforming platform ON THE CHARGE — the exact
//                         "advertised but not executable" defect the module exists to end, on the one
//                         operation where it costs a sale. An unverified shape is a guess; a guess on the
//                         money path is not a small one.
//
//     …AND THE SAME DEFECT SURVIVED ONE LEVEL DEEPER, in the envelope itself. Getting `payment`'s LOCATION
//     right is not the same as getting its CONTENTS right: #1966 then published the merchant's own
//     `payment.instruments[]` and forwarded it opaquely, and the kernel's verifier refused it for carrying no
//     method discriminator. Advertised, and still not executable, on the same operation. What closed it was
//     not re-reading the merchant's schema but driving the ADAPTER'S OUTPUT THROUGH THE REAL VERIFIER
//     (test/ucpPaymentAuthorizationContract.test.js) — the mutation-checked argument suite could not see the
//     gap, because no test crossed that seam. See PAYMENT_SCHEMA for the contract and the measurements.
//   - the live schemas also permit `checkout.buyer.phone_number` and an optional flat `id` on a line item.
//     Both are now accepted-and-unread: a door STRICTER than the spec turns conforming callers away, which
//     fails in the same direction as advertising the wrong shape.
//   - `checkout.payment` is additionally permitted on create/update by the live schema. Pivota REFUSES it
//     there anyway — a create/update never authorizes a charge here, and silently dropping an instrument the
//     caller believes authorized one is worse than an actionable refusal. That is a DELIBERATE narrowing,
//     recorded rather than accidental, and the only one in this file.
//
//   - get_product : required ["meta","catalog"], with `catalog.required = ["id"]`. The id is NESTED under
//                   `catalog`; there is no flat `id` and no `sku`. This file first published the buyer
//                   client's flat `{query,id,sku}` (`catalogSearch`), which is wrong against the live schema
//                   — that client has the same bug and is flagged separately.
//   - search_catalog : required ["meta","catalog"], and `catalog` declares NO required member — a query-less
//                   call is legal on the wire. It is a DIFFERENT tool from `get_product`, and the two are the
//                   reason a UCP catalog has two capability ids. FULL `catalog` shape, LIVE-VERIFIED
//                   (cosrx un-negotiated `tools/list`, 2026-08-18 — the first pass had only the member names):
//                     query      : string
//                     pagination : { cursor?: string, limit?: integer (default 10, minimum 1, NO maximum) }
//                     filters    : { categories?: string[] (OR), price?: { min?: integer, max?: integer } in
//                                    MINOR currency units, available?: boolean (default true) }
//                     context    : { address_country, address_region, postal_code, language, currency, intent }
//                     signals    : { "dev.ucp.buyer_ip", "dev.ucp.user_agent" }
//                   Every one of these objects is PERMISSIVE on the live schema (additionalProperties true or
//                   undeclared), so unknown members inside them are accepted; only the top level and
//                   `catalog` itself are strict here, as for get_product. What is READ, and why the rest is
//                   not, is the subject of the SPECS entry — see SEARCH_CATALOG_DESCRIPTION and
//                   UCP_ACCEPTED_BUT_UNMAPPED.search_catalog.
//
// A MEASUREMENT TRAP WORTH REMEMBERING. The first 2026-08-13 listing showed only 9 tools — cart and checkout —
// and this file recorded that a per-merchant endpoint "does not expose get_product at all". That was wrong:
// the merchant NEGOTIATES the tool list against the calling agent's profile, and ours is narrowed to
// cart+checkout. Listing WITHOUT an agent profile returns 13 tools, `get_product` among them. Absence from one
// negotiated listing is not evidence of absence — probe both ways before concluding a capability is missing.
// (Pivota's own profile requests `dev.ucp.shopping.catalog` and still loses it in negotiation; that is a
// separate open question, not something this file can fix.)
//
// ---- WHAT THE CANONICAL SIDE CANNOT ACCEPT, AND WHY IT IS NOT PAPERED OVER -------------------------------
//
//  1. `context` IS NOT FORWARDED. The canonical quote's only destination carrier is `shipping_address`, and
//     safety-kernel `buyerIntake.pickCompleteAddress` requires all five of name/address_line1/city/
//     postal_code/country together — because pivota-backend `_coerce_shipping_address` does. UCP's hints are
//     three fields and none of them is a name or a street, so promoting them into an address would mean
//     FABRICATING the other two. The one adjacent field the upstream body builder does read is
//     `quote.currency` (src/server.js buildInvokeRequestContext), and BOTH existing doors deliberately refuse
//     to copy a caller-set currency into pricing ("a caller-set amount/total/currency never reaches pricing,
//     because nothing here copies one" — acpRestAdapter mapItemsToQuote). Widening that for UCP alone would
//     weaken an invariant the other doors hold. So the hints are accepted on the wire, declared in the schema,
//     and carried nowhere — and the tests pin that a MISSING context fabricates nothing either.
//
//  2. `item.id` BECOMES `product_id`, and the variant is RESOLVED. UCP's line item carries exactly one
//     identity; the canonical item requires `product_id` and treats `variant_id` as optional-and-resolvable.
//     This is the same position the ACP door is already in — Pivota's own ACP feed publishes `sig_*` product
//     ids and NO variant identity, which is precisely why `createDefaultVariantResolver` exists — so the UCP
//     dialect inherits that contract rather than inventing a second one. A product that resolves to more than
//     one real variant is REFUSED, never guessed (buyerIntake rule 3) — unless the caller NAMED the variant:
//     `item.id` may be `<product_id>::v::<variant_id>` as get_product publishes it (ucpVariantIds.js), split
//     here into `product_id` + `variant_id`, and proven to be that product's at the door before any lane runs.
//
//  3. THE ADDRESS ARRIVES AS `fulfillment`, AND IT RIDES ON THE QUOTE. This note twice said the wrong thing,
//     and each wrong version hid the same defect. It first said UCP "carries no shipping_address"; the live
//     create_checkout schema DOES carry a full destination at `checkout.fulfillment.methods[].destinations[]`.
//     It then recorded that as an open blocker: pivota-backend origin/main
//     `routes/agent_v2.py::_coerce_shipping_address` (reached from `POST /agent/v2/orders`) requires a complete
//     address UNCONDITIONALLY, so an address-less UCP completion was refused 400 INVALID_BUYER_CONTEXT AFTER a
//     valid authorization had verified — the lane could not place an order even with a good grant.
//     `mapFulfillment` closes it. What the mapping had to settle, and what decided each one:
//       - WHERE IT RIDES: create/update, never complete. `complete_checkout`'s checkout object accepts only
//         `{payment, attribution}` — there is no fulfillment member to put it in. It still reaches order
//         creation because `kernel.createOrder` prefers the LOCKED quote's `buyer_context.shipping_address`
//         over the payload's, so an address supplied at create survives to the order. Both create and update
//         carry it because an update RE-MINTS the snapshot (QUOTE_INTAKE_OPS), so an omitted address is dropped.
//       - MULTI-DESTINATION: REFUSED, not resolved. The canonical quote holds ONE address, and choosing among
//         several would ship goods to an address the buyer did not pick for those lines. Pivota declares
//         `allows_multi_destination: {shipping: false}` in its own profile and the door enforces exactly that,
//         so `selected_destination_id` has nothing to select and is accepted-and-unread.
//       - AN INCOMPLETE DESTINATION: refused AT THE DOOR, naming UCP's own field spellings — but by the SHARED
//         `pickCompleteAddress`, not a second completeness rule. Only the names are translated.
//     See the `DESTINATION_TO_CANONICAL` note for the per-field mapping and the four-file chain it relies on.
//
//  4. `payment` IS REFUSED, NOT DROPPED — ON BOTH LANES. The buyer client hard-bounds itself against ever
//     emitting one on create/update; the server side must not accept one there either. A caller that sends
//     `payment` on create believes it is authorizing a charge, so it is told plainly that authorization
//     arrives inline on complete_checkout — silently discarding it would leave that caller believing it had
//     paid. The SAME rule is why `payment.instruments` is refused by name on complete_checkout (PAYMENT_SCHEMA
//     and `requirePaymentEnvelope`): Pivota cannot charge a UCP payment-handler instrument, and accepting one
//     into an opaque passthrough would leave that caller believing it had paid too — one refusal later, and
//     several layers further from the field it would have to fix.
//
// IDENTITY IS NEVER READ FROM HERE. `checkout.buyer.email` is mapped to `quote.customer_email`, which is a
// GAP-FILLER by construction: commerceToolSurface's intake runs it through buyerIntake `resolveBuyerEmail`,
// which reads the ATTESTED address from the verified session FIRST and only falls back to a body value when
// the credential carries none. Nothing in this file can override a verified buyer.

import {
  IDEMPOTENCY_KEY_LENGTH_SENTENCE,
  IDEMPOTENCY_KEY_MIN_LENGTH,
  MAX_CART_ITEMS,
  MAX_LINE_QUANTITY,
  DUPLICATE_LINES_SENTENCE,
  intakeRefusal,
  pickCompleteAddress,
  REQUIRED_ADDRESS_FIELDS,
} from "../../safety-kernel/src/protocol/buyerIntake.js";
import { CANONICAL_PAYMENT_METHODS } from "../../safety-kernel/src/protocol/paymentAuthorizationVerifier.js";
import { isoMinorUnitExponent } from "../../safety-kernel/src/money.js";
import { decodeSearchCursor, encodeSearchCursor } from "./ucpResponseShaper.js";
// The ONE offer-code arming rule (the Reap lane AND its cart-link dial). ucpReapAgenticLane.js imports nothing
// from this module, so this cannot cycle.
import { reapAgenticLaneEnabled, reapAgenticCreateEnabled, reapOfferCodesEnabled, REAP_CHECKOUT_ID_MAX_CHARS } from "./ucpReapAgenticLane.js";
import { canonicalReapMerchantDomain } from "./ucpExpectedSeller.js";
import { storefrontDiscountCodesEnabled, checkoutMarketInvalidRefusal } from "./ucpCheckoutEscalation.js";
// The pinned UCP line (CommonJS, so the named exports arrive on the default import).
import ucpSpecVersion from "../../safety-kernel/src/protocol/ucpSpecVersion.cjs";

// The prototype guard used across the doors: admits `Object.prototype` and a null prototype, nothing else.
const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const nonEmpty = (s) => typeof s === "string" && s.trim() !== "";

/** Own-property read that can never resolve through the prototype chain. */
function own(src, key) {
  if (!isPlainObject(src)) return undefined;
  if (key === "__proto__" || key === "constructor" || key === "prototype") return undefined;
  return Object.prototype.hasOwnProperty.call(src, key) ? src[key] : undefined;
}

/**
 * A UCP wire-shape refusal. Built through the SHARED `intakeRefusal` so it arrives at the model through the
 * same curated-message + field-detail opt-in every other intake refusal uses (`surfaceableIntakeRefusal` ->
 * `toToolError`), instead of a generic per-code userMessage that names nothing the caller could fix.
 *
 * Every message names UCP's OWN field spelling. This is not cosmetic: buyerIntake's own note records that a
 * shared message telling MCP callers to supply `buyer.email` — a field that door strips — made models retry
 * the identical call. A refusal that misdirects burns a retry and teaches the wrong contract.
 */
function ucpRefusal(code, reason, message, extra = {}) {
  return intakeRefusal(code, reason, message, { dialect: "ucp", ...extra });
}

// Checkout-lane refusals keep QUOTE_REQUIRED, matching what the ACP and MCP doors already raise for an
// intake problem on these operations, so a client's existing branch on the code keeps working.
const CHECKOUT_REFUSAL_CODE = "QUOTE_REQUIRED";

// cc.pivota.insights wire-shape refusals. NOT UNKNOWN_PRODUCT_ID: that code means "no product matches
// that id" (404 + "search again"), which is the wrong instruction for a caller whose id is valid and
// whose envelope is malformed.
const INSIGHTS_REFUSAL_CODE = "OPERATION_NOT_ALLOWED";
const ALTERNATIVE_RELATIONS = Object.freeze(["competitive_alternative", "niche_specialist", "related_product", "dupe"]);

// ---- shared pieces of the wire shape ---------------------------------------------------------------------

const META_DESCRIPTION = [
  "UCP request meta, required at params.arguments.meta on every tools/list and tools/call.",
  "Carries `ucp-agent.profile` (the calling agent's hosted capability profile) and, on state-changing calls,",
  "`idempotency-key`.",
].join(" ");

const IDEMPOTENCY_KEY_DESCRIPTION = [
  "REQUIRED on this state-changing tool. Client-generated; a replay returns the original result rather than",
  "minting a second quote or a second charge. Pivota does NOT generate one for you — a server-minted key would",
  "make every retry a new request, which is the opposite of what the key is for.",
  IDEMPOTENCY_KEY_LENGTH_SENTENCE,
].join(" ");

function metaSchema({ idempotency }) {
  return {
    type: "object",
    // The meta envelope belongs to UCP, not to Pivota: unknown members are the platform's business and are
    // neither rejected nor read.
    additionalProperties: true,
    ...(idempotency ? { required: ["idempotency-key"] } : {}),
    properties: {
      "ucp-agent": {
        type: "object",
        additionalProperties: true,
        properties: { profile: { type: "string", description: "URL of the calling agent's UCP capability profile." } },
      },
      // `minLength` is the runtime minimum itself (buyerIntake.js), imported so the two cannot drift.
      "idempotency-key": { type: "string", minLength: IDEMPOTENCY_KEY_MIN_LENGTH, description: IDEMPOTENCY_KEY_DESCRIPTION },
    },
    description: META_DESCRIPTION,
  };
}

const LINE_ITEM_ID_DESCRIPTION = [
  "The Pivota `product_id` for this line (the id `get_product` answers about), or — to choose a size, shade or",
  "other option — one of that product's variant ids exactly as `get_product` publishes it in",
  "`product.variants[].id`. With a bare product id Pivota resolves the product's sole variant server-side and",
  "REFUSES rather than guessing when there is more than one; a variant id is never derived from a product id,",
  "and a variant the product does not have is refused.",
].join(" ");

const LINE_ITEMS_SCHEMA = {
  type: "array",
  minItems: 1,
  // The shared per-cart bound, imported rather than restated so the schema cannot drift from the runtime cap.
  maxItems: MAX_CART_ITEMS,
  items: {
    type: "object",
    required: ["item", "quantity"],
    additionalProperties: false,
    properties: {
      item: {
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: { id: { type: "string", description: LINE_ITEM_ID_DESCRIPTION } },
      },
      // The shared per-line ceiling, imported like the cart bound above.
      quantity: { type: "integer", minimum: 1, maximum: MAX_LINE_QUANTITY },
      // LIVE-VERIFIED (cosrx tools/list, 2026-08-13): the line may ALSO carry an optional flat `id` beside
      // `item`. It is accepted and NOT read — `item.id` is the required identity and the only one this door
      // prices from. Declaring it matters: without it a conforming platform that sends the optional field is
      // refused by the strict unknown-field guard for a shape the spec allows.
      id: {
        type: "string",
        description: "Optional line id. Accepted and NOT read — `item.id` is the purchasable identity.",
      },
    },
  },
  // The second sentence is the shared rule about the lines as a set (buyerIntake.js `assertNoDuplicateLines`).
  description: `Required. The lines to price; the id is NESTED under \`item\`, per the UCP wire shape. ${DUPLICATE_LINES_SENTENCE}`,
};

/** The backend column is VARCHAR(32); the schema and the mapper both hold the tag to it. */
const CONSENT_VERSION_MAX_LENGTH = 32;

const BUYER_SCHEMA = {
  type: "object",
  // LIVE-VERIFIED: the merchant declares `buyer` with additionalProperties:true and the members
  // ["email","phone_number"]. Mirrored rather than narrowed — a stricter door than the spec refuses
  // conforming callers, which is the same "not executable" failure as advertising the wrong shape.
  additionalProperties: true,
  properties: {
    email: {
      type: "string",
      description:
        "Buyer email for the order/receipt. Used ONLY when the verified session carries no attested address —"
        + " an attested email always wins and this field is then ignored. Never assert an address on the"
        + " buyer's behalf.",
    },
    phone_number: {
      type: "string",
      description:
        "Not read into Pivota's canonical quote, which carries no buyer phone. When the checkout is fulfilled"
        + " through our payment partner, it is the recipient phone used if the destination carries none, in the same international format.",
    },
    // A PIVOTA EXTENSION member of the permissive `buyer` object — NOT the spec's buyer-consent extension
    // (`dev.ucp.shopping.buyer_consent`, a set of privacy booleans Pivota does not advertise). Read only by the
    // Reap agentic lane (ucpReapAgenticLane.js `reapConsentVersion`), from the raw wire body, and forwarded to
    // the backend as `buyer.consent_version`, which that rail REQUIRES. It is not a pricing input and never
    // reaches the canonical quote, so it is listed in UCP_ACCEPTED_BUT_UNMAPPED below.
    consent_version: {
      type: "string",
      maxLength: CONSENT_VERSION_MAX_LENGTH,
      examples: ["reap-agentic-v1"],
      description:
        "Optional. The version tag of the Pivota terms the buyer accepted for a purchase fulfilled through our"
        + " payment partner (at most 32 characters, e.g. \"reap-agentic-v1\"), forwarded verbatim. Needed"
        + " only for the payment-partner route: without it that route is not offered (the checkout completes on the"
        + " seller's storefront, with an info message `reap.available_with_consent`). Show the buyer the"
        + " terms before sending it.",
    },
  },
};

// The payment envelope. This is the ONE field on this dialect whose contents decide whether money moves, so it
// is published as exactly what the gate downstream can actually verify — no more, and no less.
//
// WHAT THE GATE ACTUALLY REQUIRES (safety-kernel verifyPaymentAuthorization + createSignedGrantVerifier, both
// exercised directly by test/ucpPaymentAuthorizationContract.test.js rather than described):
//   1. a METHOD DISCRIMINATOR — `method` (or `protocol`) drawn from CANONICAL_PAYMENT_METHODS. Absent, the
//      verifier throws CONFIRMATION_INVALID{unknown_authorization_method} and no charge happens.
//   2. a SIGNED ALLOWANCE GRANT at `token` — a compact JWT from a registered issuer (pinned JWKS, asymmetric
//      alg allowlist) whose claims carry max_amount/currency/merchant_id/checkout_session_id and an `exp`.
//      The binding invariant is checked against THOSE claims, never the raw envelope.
//
// WHY THE MERCHANT'S OWN `instruments` SHAPE IS NOT PUBLISHED HERE. The live cosrx schema (2026-08-13) declares
// `payment.instruments[]` as `{id, handler_id, type, credential:{token,type}, billing_address, display}`, where
// `credential.token` is an OPAQUE PSP token (`stripe.token`, `google.pay`) — a payment-handler instrument the
// MERCHANT charges on its own rail. The merchant is the merchant of record; Pivota holds no UCP
// payment-handler integration, so that instrument authorizes nothing here. Measured, not assumed:
//   - the live shape as published by #1966  -> unknown_authorization_method
//   - the same shape + method:'ucp_handler' -> grant_token_missing      (the discriminator ALONE fixes nothing)
//   - the same, credential.token lifted     -> malformed_credential     (a PSP token is not a signed grant)
//   - method:'ucp_handler' + a signed grant -> OK
// So mapping `handler_id` into a discriminator would have swapped one refusal for another one deeper in the
// money path — a fallback that is valid-looking and still cannot charge. The envelope below publishes the one
// shape that completes, and `instruments` is REFUSED BY NAME (see `requirePaymentEnvelope`) rather than
// accepted-and-dropped: a caller that attached an instrument believes it authorized a charge.
//
// The published method is a LITERAL, CHECKED against the kernel's vocabulary — not derived from it. The
// distinction matters and an earlier version of this comment got it wrong: renaming the method in the kernel
// does not silently re-point this door, it makes the check below fail. That is the intended direction (a
// rename is a decision someone must make on both sides), but it is a guard, not a derivation.
//
// Only `ucp_handler` is published: it is the method productionWiring wires for this dialect, and advertising
// `ap2_mandate` (whose carrier is a `mandate`, and which is off unless `enableAp2`) would re-open exactly the
// advertised-but-not-executable gap this module exists to close.
const UCP_PAYMENT_METHOD = "ucp_handler";

/**
 * Fail closed if the published discriminator is not one the kernel's verifier will accept.
 *
 * EXPORTED AND CALLED AT LOAD, deliberately both. Called at load because a door publishing a method the gate
 * refuses is the exact defect this module exists to end, and it should not wait for a charge to surface.
 * Exported because when this lived inline as a bare `if (…) throw`, deleting it left the whole suite green —
 * and by this file's own standard (see the depth-walk test) a guard no test can kill is not a guard.
 */
export function assertPublishedPaymentMethodIsCanonical(method = UCP_PAYMENT_METHOD, canonical = CANONICAL_PAYMENT_METHODS) {
  if (!canonical.includes(method)) {
    throw new Error(
      `ucpArgumentAdapter: "${method}" is not a canonical payment method `
      + `(${canonical.join(", ")}) — the published payment envelope would not verify`,
    );
  }
  return method;
}
assertPublishedPaymentMethodIsCanonical();

const PAYMENT_METHOD_DESCRIPTION = [
  `REQUIRED. The payment-authorization method. Must be \`${UCP_PAYMENT_METHOD}\` on this dialect — it selects`,
  "the server-side verifier that checks the grant against this checkout's locked total.",
].join(" ");

const PAYMENT_TOKEN_DESCRIPTION = [
  "REQUIRED. The signed UCP payment-handler GRANT authorizing this checkout: a compact JWT from an issuer",
  "Pivota has registered, whose claims carry `max_amount`, `currency`, `merchant_id`, `checkout_session_id`",
  "(the id of THIS checkout) and `exp`. It is verified against a pinned key set and bound to the locked total,",
  "the merchant of record, this session and this buyer; the charge is taken from the locked quote, never from",
  "`max_amount`. An opaque PSP/wallet instrument token is NOT a grant and cannot authorize a charge here.",
].join(" ");

const PAYMENT_SCHEMA = {
  type: "object",
  required: ["method", "token"],
  // Strict, and the mapper enforces the SAME strictness. This is deliberately NARROWER than the merchant's own
  // envelope (which is additionalProperties:true around `instruments`): publishing a field this door cannot
  // honour on the money path is the defect, not the strictness.
  additionalProperties: false,
  properties: {
    method: { type: "string", enum: [UCP_PAYMENT_METHOD], description: PAYMENT_METHOD_DESCRIPTION },
    token: { type: "string", description: PAYMENT_TOKEN_DESCRIPTION },
  },
  description:
    "The payment authorization for this checkout. VERIFIED server-side against the locked total, the merchant"
    + " of record, this checkout session and this buyer — never trusted blindly.",
};

const CONTEXT_SCHEMA = {
  type: "object",
  additionalProperties: true,
  properties: {
    address_country: { type: "string" },
    address_region: { type: "string" },
    postal_code: { type: "string" },
  },
  description:
    "Destination HINTS. Accepted and NOT forwarded into pricing: Pivota's quote carries a destination only as a"
    + " COMPLETE address, and these three fields cannot become one without inventing the rest. Nothing here is"
    + " fabricated into an address — send the real destination as"
    + " `checkout.fulfillment.methods[0].destinations[0]`, which IS read.",
};

// ---- fulfillment: the destination, and the ONE table that maps it -----------------------------------------
//
// LIVE-VERIFIED (cosrx `tools/list`, 2026-08-13) at `checkout.fulfillment.methods[].destinations[]`. This is
// the field that makes the UCP lane able to place an order at all: pivota-backend `_coerce_shipping_address`
// requires a complete address UNCONDITIONALLY at `POST /agent/v2/orders`, so before this mapping a UCP
// completion was refused 400 INVALID_BUYER_CONTEXT *after* a valid payment authorization had verified.
//
// WHY IT RIDES ON create/update AND NOT ON complete. Not a preference — the live schemas leave no choice, and
// the kernel makes it work:
//   - `complete_checkout`'s checkout object accepts ONLY `{payment, attribution}` (checkout.required =
//     ["payment"]). There is no fulfillment member, so a door that collected the address there would be
//     advertising a field no conforming platform will ever send — the same defect in the other direction.
//   - It still reaches order creation, because the address is carried by the LOCKED QUOTE, not by the
//     completing call: create/update put it in `quote.shipping_address` -> kernel `buyerContextFromQuotePayload`
//     -> the quote snapshot's `buyer_context.shipping_address` -> and `kernel.createOrder` prefers that LOCKED
//     address over the one on the order payload (`lockedShipping || requestedShipping`). canonicalExecutor's
//     `params.shipping_address ?? {}` at completion is therefore the FALLBACK, not the source.
//   That chain crosses four files, so it is not asserted here — test/ucpFulfillmentAddressContract.test.js
//   drives a real create through the real kernel and reads the address off the `create_order` body the backend
//   would receive. This module's own history is why: a seam no test crosses is where the defect lives.
//
// ONE TABLE, BOTH DIRECTIONS. It builds the canonical address, and it names the missing fields back in UCP's
// own spelling when the destination is incomplete. A refusal that says `address_line1` to a caller whose field
// is called `street_address` names nothing it can fix — the same misdirection buyerIntake already records for
// `buyer.email`, where it made models retry the identical call.
const DESTINATION_TO_CANONICAL = Object.freeze({
  street_address: "address_line1",
  extended_address: "address_line2",
  address_locality: "city",
  address_region: "state",
  postal_code: "postal_code",
  address_country: "country",
  phone_number: "phone",
});

// The reverse direction, as REAL FIELD NAMES rather than a display string — `detail.missing_fields` is a
// structured contract clients branch on, so it must carry names they can look up, not prose. `name` is the one
// canonical field with no single UCP counterpart: it is composed from first_name + last_name, so it maps to
// BOTH.
const CANONICAL_TO_DESTINATION_FIELDS = Object.freeze({
  ...Object.fromEntries(Object.entries(DESTINATION_TO_CANONICAL).map(([ucp, canonical]) => [canonical, [ucp]])),
  name: Object.freeze(["first_name", "last_name"]),
});

// The backend's five required fields, split by the RULE THAT ACTUALLY APPLIES to each. Every one is required,
// but `name` is satisfied by EITHER part — `mapFulfillment` composes it from whichever arrived, so a buyer
// with one name is not an error. Derived from REQUIRED_ADDRESS_FIELDS so a field added to the shared rule
// cannot be missed here.
const REQUIRED_ADDRESS_ANY_OF = CANONICAL_TO_DESTINATION_FIELDS.name;
const REQUIRED_ADDRESS_ALL_OF = Object.freeze(
  REQUIRED_ADDRESS_FIELDS.filter((f) => f !== "name")
    .flatMap((f) => CANONICAL_TO_DESTINATION_FIELDS[f] ?? [f]),
);

const DESTINATION_FIELDS = Object.freeze(["id", "first_name", "last_name", ...Object.keys(DESTINATION_TO_CANONICAL)]);

const DESTINATION_SCHEMA = {
  type: "array",
  // SINGLE destination, declared in the schema and enforced by the mapper. Pivota's canonical quote carries
  // exactly ONE `shipping_address`; splitting a cart across destinations is a fulfillment capability this
  // lane does not have. Choosing one of several would ship goods to an address the buyer did not pick for
  // those lines — a silent, physical wrong answer — so the bound is advertised instead of guessed. It is also
  // what Pivota declares in its own profile (`allows_multi_destination: {shipping: false}`), so the door
  // enforces exactly the bound it publishes.
  minItems: 1,
  maxItems: 1,
  items: {
    type: "object",
    additionalProperties: false,
    properties: {
      id: {
        type: "string",
        description:
          "Accepted and NOT read. With a single destination there is nothing to select between; Pivota refuses"
          + " a multi-destination checkout rather than choosing among them.",
      },
      first_name: { type: "string", description: "Recipient's first name; joined with `last_name`." },
      last_name: { type: "string", description: "Recipient's last name; joined with `first_name`." },
      phone_number: { type: "string", description: "Recipient phone, carried with the address, in international format for every country: '+', the country code, then the number (e.g. '+14155550100', '+6561234567'). Ask the buyer for the country code if it is missing; do not guess it." },
      street_address: { type: "string", description: "Street address (canonical `address_line1`)." },
      extended_address: { type: "string", description: "Apartment/suite (canonical `address_line2`)." },
      address_locality: { type: "string", description: "City (canonical `city`)." },
      address_region: { type: "string", description: "State/region." },
      postal_code: { type: "string", description: "Postal code." },
      address_country: { type: "string", description: "Country (canonical `country`)." },
    },
  },
  description:
    "The destination to ship to — EXACTLY ONE. Required together: `first_name`/`last_name`, `street_address`,"
    + " `address_locality`, `postal_code`, `address_country`; a destination missing any of them is refused"
    + " here, naming the missing fields, rather than failing later at order creation.",
};

/** The methods array. `required` differs between the two live tools, so it is a parameter, not a constant. */
function fulfillmentSchema({ update }) {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      methods: {
        type: "array",
        minItems: 1,
        // ONE method, for the same reason as one destination: Pivota's quote has a single destination and
        // prices one shipment. This matches the `allows_method_combinations: [["shipping"]]` Pivota declares.
        maxItems: 1,
        items: {
          type: "object",
          additionalProperties: false,
          // LIVE-VERIFIED, and the two tools genuinely DIFFER: create_checkout's method requires `type`,
          // update_checkout's requires `line_item_ids` and additionally permits a method `id`. Publishing one
          // shape for both would refuse a conforming caller on whichever tool it got wrong.
          required: update ? ["line_item_ids"] : ["type"],
          properties: {
            ...(update
              ? { id: { type: "string", description: "Accepted and NOT read — the merchant's own method id." } }
              : {}),
            type: {
              type: "string",
              // NOT constrained to an enum. The only evidence for the vocabulary is the live capability config
              // (`allows_method_combinations: [["shipping"]]`); ucp.dev's own fulfillment schema was
              // unreachable from this network when this was written, and inventing an enum from one merchant's
              // config would refuse conforming callers over a token never verified. Ambiguity is refused
              // structurally instead — more than one method, or more than one destination.
              description: "Accepted and NOT read. Pivota ships the cart to the single destination below.",
            },
            line_item_ids: {
              type: "array",
              items: { type: "string" },
              description:
                "Accepted and NOT read. With one destination the whole cart ships to it; Pivota cannot"
                + " fulfil a subset of lines separately.",
            },
            selected_destination_id: {
              type: "string",
              description: "Accepted and NOT read — there is exactly one destination to select.",
            },
            destinations: DESTINATION_SCHEMA,
            groups: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                // LIVE: update_checkout's group requires `id`; create_checkout's declares no required member.
                // The key is OMITTED rather than set to `[]`, which is not a valid JSON Schema `required`.
                ...(update ? { required: ["id"] } : {}),
                properties: {
                  id: { type: "string" },
                  selected_option_id: { type: "string" },
                },
              },
              description:
                "Accepted and NOT read. Pivota prices and selects shipping itself; the locked quote's"
                + " shipping total is authoritative.",
            },
          },
        },
      },
    },
    description:
      "Where to ship. Supply it here (or on `update_checkout`) — `complete_checkout` has no fulfillment member,"
      + " so an address given only at completion cannot exist. The address is held on the LOCKED quote and is"
      + " what the order is created with.",
  };
}

/** The method keys the mapper accepts, kept in lockstep with the schema above. */
function methodFields({ update }) {
  return [
    ...(update ? ["id"] : []),
    "type", "line_item_ids", "selected_destination_id", "destinations", "groups",
  ];
}

/**
 * UCP `checkout.fulfillment` -> the canonical `shipping_address`, or `undefined` when no destination was given
 * (absent is legal — a checkout may be opened without one and the address supplied by `update_checkout`).
 *
 * Nothing here is fabricated: every canonical field comes from a field the caller actually sent, and the
 * COMPLETENESS RULE IS THE SHARED ONE (`pickCompleteAddress`) rather than a second copy — only the refusal's
 * field NAMES are translated back into UCP's spelling.
 */
function mapFulfillment(checkout, { update }) {
  const code = CHECKOUT_REFUSAL_CODE;
  const fulfillment = own(checkout, "fulfillment");
  if (fulfillment === undefined) return undefined;
  if (!isPlainObject(fulfillment)) {
    throw ucpRefusal(code, "ucp_fulfillment_invalid",
      "`checkout.fulfillment` must be an object carrying `methods`.",
      { rejected_field: "checkout.fulfillment" });
  }
  rejectUnknown(fulfillment, ["methods"], "checkout.fulfillment", code);

  const methods = own(fulfillment, "methods");
  if (methods === undefined) return undefined;
  if (!Array.isArray(methods)) {
    throw ucpRefusal(code, "ucp_fulfillment_methods_invalid",
      "`checkout.fulfillment.methods` must be an array.",
      { rejected_field: "checkout.fulfillment.methods" });
  }
  if (methods.length > 1) {
    throw ucpRefusal(code, "ucp_fulfillment_multi_method_unsupported", [
      "`checkout.fulfillment.methods` may name at most ONE method. Pivota prices a single shipment to a",
      "single destination and cannot split a cart across fulfilment methods, so combining them is refused",
      "rather than partially honoured.",
    ].join(" "), { rejected_field: "checkout.fulfillment.methods", max_methods: 1 });
  }
  // EMPTY IS REFUSED, NOT READ AS "NONE". The schema declares `minItems: 1`, and a mapper that quietly
  // treated `[]` as "no fulfillment supplied" would be laxer than the contract it publishes — the drift this
  // module exists to end, on the field that decides whether an order can be created. The cost is not
  // cosmetic: a caller whose destination list came out empty (not yet chosen, or an upstream mapping bug)
  // would be ACCEPTED here, open an address-less checkout, authorize payment, and only then be refused 400
  // INVALID_BUYER_CONTEXT by pivota-backend at order creation — the exact blocker `mapFulfillment` closes,
  // reappearing after a valid grant has verified and naming canonical fields UCP has no word for. Refusing
  // now names the caller's own field while nothing has been priced.
  if (methods.length === 0) {
    throw ucpRefusal(code, "ucp_fulfillment_methods_empty", [
      "`checkout.fulfillment.methods` must name one method if `fulfillment` is present. Send the shipping",
      "destination as `fulfillment.methods[0].destinations[0]`, or omit `checkout.fulfillment` entirely and",
      "supply the address later via `update_checkout` — an empty list is neither, and a checkout with no",
      "address cannot be completed into an order.",
    ].join(" "), { rejected_field: "checkout.fulfillment.methods", min_methods: 1 });
  }

  const method = methods[0];
  if (!isPlainObject(method)) {
    throw ucpRefusal(code, "ucp_fulfillment_method_invalid",
      "`checkout.fulfillment.methods[]` entries must be objects.",
      { rejected_field: "checkout.fulfillment.methods[]" });
  }
  rejectUnknown(method, methodFields({ update }), "checkout.fulfillment.methods[]", code);
  const groups = own(method, "groups");
  if (Array.isArray(groups)) {
    for (const group of groups) {
      rejectUnknown(group, ["id", "selected_option_id"], "checkout.fulfillment.methods[].groups[]", code);
    }
  }

  const destinations = own(method, "destinations");
  if (destinations === undefined) return undefined;
  if (!Array.isArray(destinations)) {
    throw ucpRefusal(code, "ucp_fulfillment_destinations_invalid",
      "`checkout.fulfillment.methods[].destinations` must be an array.",
      { rejected_field: "checkout.fulfillment.methods[].destinations" });
  }
  if (destinations.length > 1) {
    throw ucpRefusal(code, "ucp_fulfillment_multi_destination_unsupported", [
      "`checkout.fulfillment.methods[].destinations` may name EXACTLY ONE destination. Pivota's checkout",
      "carries a single shipping address, and picking one of several would ship to an address the buyer did",
      "not choose for those lines — so this is refused rather than resolved by guessing. Open one checkout",
      "per destination.",
    ].join(" "), {
      rejected_field: "checkout.fulfillment.methods[].destinations",
      max_destinations: 1,
      destination_count: destinations.length,
    });
  }
  // Same rule as the empty `methods` above, and the more likely of the two to arrive from a real platform:
  // `destinations: []` is the shape a caller produces when its own destination lookup returned nothing.
  if (destinations.length === 0) {
    throw ucpRefusal(code, "ucp_fulfillment_destinations_empty", [
      "`checkout.fulfillment.methods[].destinations` must name exactly ONE destination when `fulfillment` is",
      "present. Send the shipping address there, or omit `checkout.fulfillment` entirely and supply it later",
      "via `update_checkout` — an empty list is neither, and a checkout with no address cannot be completed",
      "into an order.",
    ].join(" "), {
      rejected_field: "checkout.fulfillment.methods[].destinations",
      min_destinations: 1,
      max_destinations: 1,
    });
  }

  const destination = destinations[0];
  if (!isPlainObject(destination)) {
    throw ucpRefusal(code, "ucp_fulfillment_destination_invalid",
      "`checkout.fulfillment.methods[].destinations[]` entries must be objects.",
      { rejected_field: "checkout.fulfillment.methods[].destinations[]" });
  }
  rejectUnknown(destination, DESTINATION_FIELDS, "checkout.fulfillment.methods[].destinations[]", code);

  // ABSENT AND UNUSABLE ARE NOT THE SAME MISTAKE, and telling them apart is the difference between a refusal
  // the caller can act on and one that burns a retry. `nonEmpty` requires a non-blank STRING, so a field sent
  // as a JSON number (`postal_code: 90210` — a routine serialization slip for numeric postcodes) or as `""`
  // is skipped here and would otherwise be reported as MISSING, telling the caller to supply a field it
  // demonstrably just sent. `unusable` records those separately so the refusal can name the real problem.
  const address = {};
  const unusable = [];
  for (const [ucpField, canonicalField] of Object.entries(DESTINATION_TO_CANONICAL)) {
    const value = own(destination, ucpField);
    if (nonEmpty(value)) address[canonicalField] = value.trim();
    else if (value !== undefined) unusable.push(ucpField);
  }
  // `name` is COMPOSED, never invented: whichever of the two parts arrived is used, and if neither did the
  // completeness rule below refuses naming both. A missing surname does not block an order.
  const nameParts = ["first_name", "last_name"].map((part) => [part, own(destination, part)]);
  for (const [part, value] of nameParts) {
    if (value !== undefined && !nonEmpty(value)) unusable.push(part);
  }
  const name = nameParts
    .map(([, value]) => value)
    .filter((value) => nonEmpty(value))
    .map((value) => value.trim())
    .join(" ");
  if (name) address.name = name;

  let complete;
  try {
    // THE SHARED RULE, imported. A second completeness check here is exactly the twin-drift class this repo
    // keeps paying for — pivota-backend `_coerce_shipping_address` is the authority and buyerIntake is its one
    // mirror. Only the NAMES in the refusal are UCP's.
    complete = pickCompleteAddress(address, { updateHint: "the `update_checkout` tool" });
  } catch (error) {
    // ONLY the shared completeness refusal is translated. `intakeRefusal` nests its structured extras under
    // `detail.acp_detail` (the door-mapper opt-in), NOT on `detail` itself — reading the wrong level yields
    // `[]` and a refusal that names nothing. Anything else — a future validation with a different detail
    // shape, or a plain programming error inside buyerIntake — is RETHROWN UNCHANGED rather than dressed up
    // as "your destination is incomplete", which would both mislead the caller and bury the real fault.
    const missingCanonical = error?.detail?.acp_detail?.missing_fields;
    if (!Array.isArray(missingCanonical) || missingCanonical.length === 0) throw error;

    // ONE canonical field can map to SEVERAL UCP fields that satisfy it EITHER-OR — `name` is composed, so
    // `first_name` ALONE is enough and a mononymous buyer is not an error. Walking per canonical field keeps
    // that: if any of its UCP parts was sent-but-unusable, THAT part is the fix and none of the others is
    // reported missing; only when nothing arrived for the field at all are its parts listed as absent.
    // (Flattening first and filtering afterwards said `last_name` was missing when un-blanking `first_name`
    // would have satisfied it — the same misdirection this refusal exists to remove.)
    const absent = [];
    const sentButUnusable = [];
    for (const canonicalField of missingCanonical) {
      const fields = CANONICAL_TO_DESTINATION_FIELDS[canonicalField] ?? [canonicalField];
      const sent = fields.filter((f) => unusable.includes(f));
      if (sent.length) sentButUnusable.push(...sent);
      else absent.push(...fields);
    }

    // The address itself is PII and is never echoed — only field names travel.
    throw ucpRefusal(code, "ucp_fulfillment_destination_incomplete", [
      "`checkout.fulfillment.methods[].destinations[]` is incomplete. A destination is OPTIONAL — a checkout",
      "may be opened without one and the address supplied later via `update_checkout` — but one that IS given",
      `must carry ${REQUIRED_ADDRESS_ALL_OF.map((f) => `\`${f}\``).join(", ")}, and at least one of`,
      `${REQUIRED_ADDRESS_ANY_OF.map((f) => `\`${f}\``).join(" or ")},`,
      "because order creation requires a complete address.",
      ...(absent.length ? [`Missing: ${absent.map((f) => `\`${f}\``).join(", ")}.`] : []),
      ...(sentButUnusable.length ? [
        `Sent but unusable: ${sentButUnusable.map((f) => `\`${f}\``).join(", ")} —`,
        "each must be a NON-EMPTY JSON STRING (a number such as `90210` is not, and was ignored).",
      ] : []),
    ].join(" "), {
      missing_fields: absent,
      // Present but not a usable string. Distinct from `missing_fields` on purpose: the two need different
      // fixes, and conflating them is what made the refusal unactionable.
      invalid_fields: sentButUnusable,
      // ALL-OF and ANY-OF are separate keys because they are separate rules. Listing `first_name` and
      // `last_name` side by side in one required list says BOTH are needed, and a caller validating against
      // it would refuse a mononymous buyer's address or invent a surname — fabricating buyer data, which is
      // exactly what this door refuses to do anywhere else.
      required_fields: [...REQUIRED_ADDRESS_ALL_OF],
      required_any_of: [[...REQUIRED_ADDRESS_ANY_OF]],
    });
  }
  return complete;
}

const CART_ID_SCHEMA = {
  type: "string",
  description:
    "Accepted and NOT read. Pivota is quote-first and mints no UCP cart (create_cart/get_cart are deliberately"
    + " absent from this dialect), so a cart id was issued by some other system. `line_items` is what prices —"
    + " which is also what the live create_checkout schema requires even when converting a cart.",
};

/** Reap's `offerCode` bound (2026-09-28 spec): a string of 1..128 characters. */
const OFFER_CODE_MAX_LENGTH = 128;

// UCP's discount extension member (`checkout.discounts.codes`, `dev.ucp.shopping.discount`), create_checkout
// ONLY, ADVERTISED AND ACCEPTED ONLY WHILE `reapOfferCodesEnabled` (the Reap lane AND its cart-link dial are
// on): a code this door would silently discard -- lane off, a native/storefront/declined row -- must not be
// invited. When one is sent and the answer is not a Reap checkout, the UCP view says so with a
// `discount_code_invalid` warning (commerceToolSurface `ucpDialectSurface`). Read by NOTHING but
// the Reap agentic lane (ucpReapAgenticLane.js `reapOfferCode`), from the raw wire body, which forwards it to
// the backend as `offer_code`. It is not a pricing input for the kernel path — the canonical quote has no
// discount member — so it is listed in UCP_ACCEPTED_BUT_UNMAPPED. At most ONE code: Reap's quote takes one.
// The shape is enforced here like every published field; the CONTENT (whitespace-only, control characters)
// is the backend's one offer-code rule to judge (services.reap_agentic_client.validate_offer_code).
const DISCOUNTS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    codes: {
      type: "array",
      maxItems: 1,
      items: { type: "string", minLength: 1, maxLength: OFFER_CODE_MAX_LENGTH },
      description:
        "Optional. ONE offer (coupon) code the buyer entered, forwarded verbatim when the checkout is fulfilled"
        + " through our payment partner -- and ONLY at creation: a code is set on create_checkout and cannot"
        + " be added or changed by update_checkout. If the merchant refuses it, the purchase continues WITHOUT it"
        + " and get_checkout says so with the UCP rejection warning `discount_code_invalid` or"
        + " `discount_code_expired` at `$.discounts.codes[0]`; the total shown is always the partner's own. A code"
        + " sent on a checkout that is not a payment-partner one is not applied (warning `discount_code_invalid`).",
    },
  },
};

// The same member when STOREFRONT checkouts take a code (`storefrontDiscountCodesEnabled`), alone or beside the Reap
// lane's offer codes. Same shape and bounds; only the description changes, because a code on a storefront checkout
// is judged by the seller's own storefront, not by Reap.
const STOREFRONT_CODE_DESCRIPTION =
  "Optional. ONE discount (coupon) code the buyer entered, sent ONLY on create_checkout. On a checkout that completes"
  + " on the seller's own storefront, it rides on the cart Pivota builds there when that storefront advertises UCP"
  + " discount codes: `discounts.applied` lists it when the storefront applied it, and otherwise a warning at"
  + " `$.discounts.codes[0]` says why (`discount_code_*`: the storefront's own refusal such as"
  + " `discount_code_invalid`, or `discount_code_not_evaluated` / `discount_code_not_confirmed`). The total shown is"
  + " always the storefront's own.";
function discountsSchemaDescribed(description) {
  return {
    ...DISCOUNTS_SCHEMA,
    properties: { codes: { ...DISCOUNTS_SCHEMA.properties.codes, description } },
  };
}
const STOREFRONT_DISCOUNTS_SCHEMA = discountsSchemaDescribed(STOREFRONT_CODE_DESCRIPTION);
const BOTH_DISCOUNTS_SCHEMA = discountsSchemaDescribed(
  `${STOREFRONT_CODE_DESCRIPTION} On the payment-partner route instead: ${DISCOUNTS_SCHEMA.properties.codes.description.replace(/^Optional\. /, "")}`,
);

/** The longest host name DNS allows; the lane's own host rule (`canonicalReapMerchantDomain`) bounds it again. */
const EXPECTED_MERCHANT_DOMAIN_MAX_LENGTH = 253;

// `checkout.reap` -- the member Pivota's VENDOR extension `cc.pivota.reap_seller` adds to checkout
// (REAP_SELLER_EXTENSION_SCHEMA below; docs/reap-agentic-lane.md §5.4). create_checkout ONLY, ADVERTISED AND
// ACCEPTED ONLY WHILE THE REAP LANE IS ON (`reapAgenticLaneEnabled`); off, it is refused as an unknown field
// exactly as before it existed. UCP 2026-04-08 has no request member naming the seller of a line (checkout /
// line_item / item carry none; `context` is non-authoritative hints a business MAY ignore, and this is a guard
// it must not), so a vendor extension composes one onto checkout, as the spec's extension model provides. Read
// from the raw body by the DOOR's expected-seller check (ucpReapAgenticLane.js `assertExpectedSeller`, before
// every route) and the Reap lane; never mapped into the canonical quote (UCP_EXPECTED_SELLER_ACCEPTED_BUT_UNMAPPED).
const REAP_EXPECTED_SELLER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    item_source: {
      type: "string", enum: ["reap_variant", "cart_link"],
      description: "Optional explicit primary source. Selected before create and preserved for recovery; a refusal never retries another source.",
    },
    expected_unit_price_minor: {type:"integer",minimum:1,maximum:9007199254740991,description:"Original displayed unit price constraint, paired with expected_currency. Required for new payment-partner creates; preserved or absent exactly for original recovery."},
    expected_currency: {type:"string",pattern:"^[A-Z]{3}$",examples:["USD"],description:"Original displayed currency, paired with expected_unit_price_minor. Never authorizes catalog pricing."},
    selected_variant_id: { type: "string", minLength: 1, maxLength: 200, description: "Buyer-selected variant id from this product read. Resolved to a catalog SKU by the server; never a caller price or URL." },
    selection: { type: "object", additionalProperties: false,
      required: ["product_key", "variant_id", "variant_key", "merchant_domain", "market", "currency", "unit_price_minor", "quantity", "item_source"],
      properties: { product_key:{type:"string",minLength:1,maxLength:1024}, variant_id:{type:"string",pattern:"^[1-9][0-9]{0,24}$",examples:["49819267301653"]}, variant_key:{type:"string",minLength:1,maxLength:1024}, merchant_domain:{type:"string",minLength:1,maxLength:255,examples:["judydoll.com"]}, market:{type:"string",pattern:"^[A-Z]{2}$",examples:["US"]},currency:{type:"string",pattern:"^[A-Z]{3}$",examples:["USD"]},unit_price_minor:{type:"integer",minimum:1},quantity:{type:"integer",minimum:1,maximum:10},item_source:{type:"string",enum:["cart_link"]} },
      description:"Original authoritative catalog selection, obtained read-only before first create. Revalidated before dispatch; recovery preserves it exactly." },
    expected_merchant_domain: {
      type: "string",
      minLength: 1,
      maxLength: EXPECTED_MERCHANT_DOMAIN_MAX_LENGTH,
      examples: ["brand.com"],
      description:
        "Optional. The seller the buyer was shown, as a bare ASCII host name (`brand.com`; `www.` and case do"
        + " not matter). If ANY item resolves to a different seller, or to one Pivota cannot confirm, the create is"
        + " REFUSED (`QUOTE_REQUIRED`, reason `ucp_seller_mismatch`, the served seller in `merchant_domain` /"
        + " `merchant_id` of the error detail): nothing is opened and no other route is offered. A payment-partner checkout"
        + " names its seller in the info messages `reap.merchant_domain` and `reap.merchant_id`.",
    },
  },
};

/** Pivota's vendor capability that adds `checkout.reap`; also its id in `canonicalContract.js`. */
export const REAP_SELLER_CAPABILITY_ID = "cc.pivota.reap_seller";
/** Where the extension schema is to be HOSTED (the namespace authority, pivota.cc) — also its `$id`. */
export const REAP_SELLER_SCHEMA_URL = "https://pivota.cc/ucp/schemas/reap_seller.json";

/**
 * THE SELF-DESCRIBING EXTENSION SCHEMA (UCP overview, "Extension Schema Pattern"): composed with `allOf` onto
 * the checkout it extends, keyed in `$defs` by that parent's full capability name, with `requires`. Generated
 * from the SAME member schema the door advertises, so the two cannot drift; docs/ucp/reap_seller.json is its
 * byte copy for hosting (pinned by mcp-server/test/ucpReapAgenticLane.test.js).
 */
export const REAP_SELLER_EXTENSION_SCHEMA = Object.freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: REAP_SELLER_SCHEMA_URL,
  name: REAP_SELLER_CAPABILITY_ID,
  title: "Pivota Expected Seller",
  description:
    "Extends Checkout with the seller the buyer was shown. A create_checkout whose items do not ALL resolve to that"
    + " seller is refused (QUOTE_REQUIRED, reason ucp_seller_mismatch) before any checkout or purchase is opened."
    + " A checkout fulfilled through Pivota's payment partner names its seller in info messages"
    + " reap.merchant_domain and reap.merchant_id at $.line_items[0].",
  version: ucpSpecVersion.UCP_SPEC_VERSION,
  requires: {
    protocol: { min: ucpSpecVersion.UCP_SPEC_VERSION },
    capabilities: { "dev.ucp.shopping.checkout": { min: ucpSpecVersion.UCP_SPEC_VERSION } },
  },
  $defs: {
    reap_object: { title: "Expected seller", ...REAP_EXPECTED_SELLER_SCHEMA },
    "dev.ucp.shopping.checkout": {
      title: "Checkout with Expected Seller",
      description: "Checkout extended with the expected-seller guard.",
      allOf: [
        { $ref: `${ucpSpecVersion.UCP_SCHEMA_BASE}shopping/checkout.json` },
        {
          type: "object",
          properties: {
            reap: { $ref: "#/$defs/reap_object", ucp_request: { create: "optional", update: "omit", complete: "omit" } },
          },
        },
      ],
    },
  },
});

const ATTRIBUTION_SCHEMA = {
  type: "object",
  additionalProperties: true,
  description: "Accepted and NOT read. Pivota's canonical quote carries no attribution field.",
};

/** The `checkout` object. `update` selects the live per-tool differences inside `fulfillment.methods[]`. */
function checkoutSchema({ update } = {}) {
  return {
    type: "object",
    required: ["line_items"],
    // Strict, and the mapper enforces the SAME strictness (see `rejectUnknown`): a schema that says
    // additionalProperties:false while the mapper silently ignores extras is exactly the drift this module
    // exists to end. `payment` is refused by name, with a message that says where authorization belongs.
    additionalProperties: false,
    properties: {
      line_items: LINE_ITEMS_SCHEMA,
      cart_id: CART_ID_SCHEMA,
      buyer: BUYER_SCHEMA,
      context: CONTEXT_SCHEMA,
      fulfillment: fulfillmentSchema({ update }),
      attribution: ATTRIBUTION_SCHEMA,
      // `discounts` is NOT here: it is advertised (and accepted) ONLY while offer codes are armed -- see
      // `ucpInputSchemasFor` / `requireCheckoutObject`. With the dial off the door is byte-identical to the
      // one before offer codes, where `checkout.discounts` was refused as an unknown field.
    },
  };
}

/** The `checkout` members the mapper accepts, kept in lockstep with `checkoutSchema` above. */
const CHECKOUT_FIELDS = Object.freeze(["line_items", "cart_id", "buyer", "context", "fulfillment", "attribution"]);
/**
 * The leaves the LANE-ON create_checkout schema adds (see `ucpInputSchemasFor`): accepted-but-unmapped, read
 * only by the Reap lane from the raw body. The anti-drift leaf walk runs over every variant against these.
 */
export const UCP_EXPECTED_SELLER_ACCEPTED_BUT_UNMAPPED = Object.freeze({
  create_checkout_session: Object.freeze(["checkout.reap.expected_merchant_domain", "checkout.reap.item_source", "checkout.reap.selected_variant_id", "checkout.reap.expected_unit_price_minor", "checkout.reap.expected_currency", ...selectionContract.FIELDS.map(field => `checkout.reap.selection.${field}`)]),
});

// Fields this adapter deliberately ACCEPTS and does not carry into the canonical params. Exported so the
// anti-drift test can assert that every advertised field is either mapped or listed here — i.e. that no field
// is quietly ignored without a decision having been recorded.
//
// LEAF-EXACT, and matched that way by the test. An earlier version named ancestors (`checkout.context`) and
// let the test treat an entry as covering everything beneath it. That was a blanket permit, not a shorthand:
// a newly advertised `checkout.context.shipping_address` would have been accepted-and-unread with nothing
// objecting — on the one lane whose live blocker is a missing address. `.*` denotes the members of a
// free-form (additionalProperties:true) object, and `[]` an array element.
/**
 * The leaves the ARMED create/update_checkout schemas add (see `ucpInputSchemasFor`), all accepted-but-unmapped:
 * read only by the Reap lane / the UCP view from the raw body. The anti-drift leaf walk runs over the armed
 * schemas too, against `UCP_ACCEPTED_BUT_UNMAPPED` plus these.
 */
export const UCP_OFFER_CODE_ACCEPTED_BUT_UNMAPPED = Object.freeze({
  create_checkout_session: Object.freeze(["checkout.discounts.codes[]"]),
  update_checkout_session: Object.freeze(["checkout.discounts.codes[]"]),
});

export const UCP_ACCEPTED_BUT_UNMAPPED = Object.freeze({
  // The fulfillment entries are the shape of a lane that ships ONE cart to ONE destination: the routing
  // members (`type`, `line_item_ids`, `selected_destination_id`, `groups`) all describe choices Pivota does
  // not have to make, because the door refuses more than one method and more than one destination outright.
  // Everything inside `destinations[]` EXCEPT its `id` is read — that is the whole point of this mapping.
  create_checkout_session: Object.freeze([
    "checkout.cart_id", "checkout.attribution.*",
    "checkout.context.address_country", "checkout.context.address_region", "checkout.context.postal_code",
    "checkout.buyer.phone_number", "checkout.line_items[].id",
    // Read by the Reap agentic lane from the RAW body, never mapped into the canonical quote (see BUYER_SCHEMA).
    "checkout.buyer.consent_version",
    "checkout.fulfillment.methods[].type",
    "checkout.fulfillment.methods[].line_item_ids[]",
    "checkout.fulfillment.methods[].selected_destination_id",
    "checkout.fulfillment.methods[].groups[].id",
    "checkout.fulfillment.methods[].groups[].selected_option_id",
    "checkout.fulfillment.methods[].destinations[].id",
  ]),
  update_checkout_session: Object.freeze([
    "checkout.cart_id", "checkout.attribution.*",
    "checkout.context.address_country", "checkout.context.address_region", "checkout.context.postal_code",
    "checkout.buyer.phone_number", "checkout.line_items[].id",
    // Shared BUYER_SCHEMA; an update never reaches the Reap lane (a `reap_` checkout refuses update_checkout).
    "checkout.buyer.consent_version",
    "checkout.fulfillment.methods[].id",
    "checkout.fulfillment.methods[].type",
    "checkout.fulfillment.methods[].line_item_ids[]",
    "checkout.fulfillment.methods[].selected_destination_id",
    "checkout.fulfillment.methods[].groups[].id",
    "checkout.fulfillment.methods[].groups[].selected_option_id",
    "checkout.fulfillment.methods[].destinations[].id",
  ]),
  get_checkout_session: Object.freeze([]),
  complete_checkout_session: Object.freeze(["checkout.attribution.*"]),
  get_product: Object.freeze([
    "catalog.selected[].*", "catalog.preferences[].*", "catalog.context.*", "catalog.signals.*",
    "catalog.filters.*",
  ]),
  // Leaf-exact, per the live 2026-08-18 shape. READ: pagination.limit, pagination.cursor (-> native page),
  // filters.price.min/max, filters.available, context.currency. NOT read, each for a stated reason
  // (SEARCH_CATALOG_DESCRIPTION): categories (vocabulary mismatch + OR-of-many has no native field — the
  // response SAYS so in `messages`), the other context members (nothing on the native search reads them),
  // and signals (caller-identifying — this read is caller-independent by construction and shared through
  // one cache).
  // cc.pivota.insights: every advertised leaf is read into the native args (id, relation, include_dupes,
  // market, max_price_ratio, limit / currency). Nothing is accepted-and-unread.
  get_alternatives: Object.freeze([]),
  get_offers: Object.freeze([]),
  get_intel: Object.freeze([]),
  search_catalog: Object.freeze([
    "catalog.filters.categories[]",
    "catalog.context.address_region", "catalog.context.postal_code",
    "catalog.context.language", "catalog.context.intent",
    "catalog.signals.dev.ucp.buyer_ip", "catalog.signals.dev.ucp.user_agent",
  ]),
});

// ---- shared readers --------------------------------------------------------------------------------------

function requireArgsObject(args, code) {
  if (!isPlainObject(args)) {
    throw ucpRefusal(code, "ucp_arguments_object_required", "UCP tool arguments must be a JSON object.", {
      required_fields: ["meta"],
    });
  }
  return args;
}

/**
 * `meta` is required on EVERY UCP call — that is the live schema's rule for tools/list and tools/call alike,
 * and it is how the merchant reaches the calling agent's capability profile. Only its PRESENCE is required
 * here; its members are the platform's business, except for the idempotency key below.
 */
function requireMeta(args, code) {
  const meta = own(args, "meta");
  if (!isPlainObject(meta)) {
    throw ucpRefusal(code, "ucp_meta_required", [
      "Every UCP call must carry `meta` at params.arguments.meta — it is where the calling agent's",
      "`ucp-agent.profile` pointer lives (and, on state-changing calls, `idempotency-key`).",
    ].join(" "), { required_fields: ["meta"] });
  }
  return meta;
}

/** `meta["idempotency-key"]` exactly as the platform sent it: read, never altered. */
const idempotencyKeyAsSent = (meta) => own(meta, "idempotency-key");

/**
 * THE KEY AS SENT, for the door's shared key rule (commerceToolSurface.js step 3-0). The rule judges THIS value on
 * a state-changing call, not the one `requireIdempotencyKey` returns, so that this door and the native door refuse
 * exactly the same keys: a key with anything but printable ASCII in it, around it included (a no-break space, a
 * tab, a trailing newline), is refused here as it is there. `undefined` when the arguments carry no `meta` or no
 * key; a missing key is `requireIdempotencyKey`'s to refuse.
 */
export function ucpIdempotencyKeyAsSent(args) {
  return idempotencyKeyAsSent(own(args, "meta"));
}

/**
 * The idempotency key for a state-changing call, read from `meta["idempotency-key"]` — UCP's carrier for it.
 *
 * REFUSED WHEN ABSENT, never minted. A server-generated key makes every retry a distinct request, which on
 * this lane means a second quote or a second charge; the whole point of the key is that the CLIENT can repeat
 * itself safely.
 *
 * WHAT IS RETURNED IS THE KEY THIS DOOR USES, with the spaces around it removed, as this door has always stored
 * and forwarded it: ` K` and `K` are one key here. WHETHER THE KEY IS ACCEPTABLE IS NOT DECIDED ON THAT VALUE. The
 * door judges the key as sent (`ucpIdempotencyKeyAsSent`), so by the time a create, an update or a complete uses
 * what this returns, the only characters removed were ASCII spaces (U+0020): every other character `trim()`
 * removes is one the rule refuses. The two vendor tools that continue an EARLIER create (recover, resume) are not
 * judged by that rule; for them this removes what it always removed, so they still find the key that create stored.
 */
function requireIdempotencyKey(meta, code) {
  const key = idempotencyKeyAsSent(meta);
  if (!nonEmpty(key)) {
    throw ucpRefusal(code, "ucp_idempotency_key_required", [
      "This tool changes state, so `meta[\"idempotency-key\"]` is required: it is what makes a retry return the",
      "original result instead of minting a second quote or a second charge. Pivota will not generate one on",
      "your behalf.",
    ].join(" "), { required_fields: ['meta["idempotency-key"]'] });
  }
  return key.trim();
}

/** The top-level `id` — NOT `checkout.id`. update/get/complete_checkout all carry it at the top level. */
function requireTopLevelId(args, code, tool) {
  const id = own(args, "id");
  if (!nonEmpty(id)) {
    throw ucpRefusal(code, "ucp_checkout_id_required", [
      `\`${tool}\` requires the checkout id as a TOP-LEVEL \`id\` argument (a sibling of \`meta\`), not nested`,
      "inside `checkout`.",
    ].join(" "), { required_fields: ["id"] });
  }
  return id.trim();
}

/**
 * Enforce the schema's `additionalProperties:false` in the MAPPER too. Without this the door would accept what
 * it advertises it rejects, which is the same drift in the other direction.
 */
function rejectUnknown(obj, allowed, where, code) {
  for (const key of Object.keys(isPlainObject(obj) ? obj : {})) {
    if (allowed.includes(key)) continue;
    throw ucpRefusal(code, "ucp_unknown_field", [
      `\`${where}.${key}\` is not part of this tool's UCP input schema, which declares`,
      "additionalProperties:false. Send only the documented fields.",
    ].join(" "), { rejected_field: `${where}.${key}`, accepted_fields: [...allowed] });
  }
}

/**
 * The `checkout` object, with `payment` refused BY NAME before the generic unknown-field refusal — a caller
 * that attached a payment instrument to create/update believes it has authorized a charge, and deserves to be
 * told where authorization actually goes rather than a shrug about an unknown field.
 */
function requireCheckoutObject(args, tool, env = process.env, { recovery = false } = {}) {
  const code = CHECKOUT_REFUSAL_CODE;
  const checkout = own(args, "checkout");
  if (!isPlainObject(checkout)) {
    throw ucpRefusal(code, "ucp_checkout_required", [
      `\`${tool}\` requires a \`checkout\` object carrying \`line_items\`.`,
    ].join(" "), { required_fields: ["checkout", "checkout.line_items"] });
  }
  if (own(checkout, "payment") !== undefined) {
    throw ucpRefusal(code, "ucp_payment_not_accepted", [
      "`checkout.payment` is not accepted here and was not forwarded. Creating or re-pricing a checkout never",
      "authorizes a charge on this door; payment authorization is presented inline on `complete_checkout`,",
      "against the locked total this call returns.",
    ].join(" "), { rejected_field: "checkout.payment", authorization_tool: "complete_checkout" });
  }
  // ACCEPTED on create AND update while armed (review of #2323, S2): the discount capability is advertised,
  // so a platform may send `discounts` on either. It is only ever APPLIED at creation -- an update answers a
  // `discount_code_invalid` warning (not a Reap checkout) or the Reap update refusal naming the create-only rule.
  // Storefront checkouts take ONE code too while that lane's switches are on (`storefrontDiscountCodesEnabled`):
  // the seller's own storefront judges it when it prices the cart (ucpMerchantDoorPricing.js).
  const offerCodes = (tool === "create_checkout" || tool === "update_checkout")
    && (recovery || reapOfferCodesEnabled(env) || storefrontDiscountCodesEnabled(env));
  // The expected seller: create only, and only while the Reap lane is on (the one reader).
  const expectedSeller = tool === "create_checkout" && (recovery || reapAgenticLaneEnabled(env));
  const allowed = [...CHECKOUT_FIELDS, ...(offerCodes ? ["discounts"] : []), ...(expectedSeller ? ["reap"] : [])];
  rejectUnknown(checkout, allowed, "checkout", code);
  if (offerCodes) requireDiscountsShape(checkout, code);
  if (expectedSeller) requireExpectedSellerShape(checkout, code);
  return checkout;
}

/**
 * `checkout.reap`, when present, is `{ expected_merchant_domain?: <a bare host name> }`. The host is judged by the
 * LANE's own comparison rule (`canonicalReapMerchantDomain`) — one rule, one function — so a value that could
 * never match any seller (a URL, a port, a path, a single label) is refused here, loudly, instead of silently
 * costing the buyer the Reap route.
 */
function requireExpectedSellerShape(checkout, code) {
  const reap = own(checkout, "reap");
  if (reap === undefined) return;
  const refuse = () => {
    throw ucpRefusal(code, "ucp_expected_merchant_domain_invalid", [
      "`checkout.reap` must be `{ expected_merchant_domain: host }` where host is a bare ASCII host name such as",
      "`brand.com` (no scheme, port, path, userinfo or non-ASCII character; `www.` and case do not matter), at most",
      `${EXPECTED_MERCHANT_DOMAIN_MAX_LENGTH} characters.`,
    ].join(" "), { rejected_field: "checkout.reap.expected_merchant_domain", max_length: EXPECTED_MERCHANT_DOMAIN_MAX_LENGTH });
  };
  if (!isPlainObject(reap)) refuse();
  rejectUnknown(reap, ["expected_merchant_domain", "item_source", "selected_variant_id", "selection", "expected_unit_price_minor", "expected_currency"], "checkout.reap", code);
  if (own(reap, "item_source") !== undefined && !["reap_variant", "cart_link"].includes(own(reap, "item_source"))) {
    throw ucpRefusal(code, "ucp_reap_item_source_invalid", "item_source must select reap_variant or cart_link before creating a checkout.", { rejected_field: "checkout.reap.item_source" });
  }
  if (moneyContract.readExpectedMoney(reap) === null) {
    throw ucpRefusal(code, "ucp_reap_price_not_created", "Expected unit price and currency must be supplied together in their original strict types.");
  }
  const variant = own(reap, "selected_variant_id");
  if (variant !== undefined && (typeof variant !== "string" || !variant.trim() || variant.length > 200 || /[\x00-\x1f\x7f]/.test(variant))) {
    throw ucpRefusal(code, "ucp_reap_variant_not_created", "Invalid selected variant id.");
  }
  if (own(reap,"selection") !== undefined && !selectionContract.readSelectionWitness(own(reap,"selection"))) {
    throw ucpRefusal(code,"ucp_reap_variant_not_created","Invalid original variant selection.");
  }
  const domain = own(reap, "expected_merchant_domain");
  if (domain === undefined) return;
  if (typeof domain !== "string" || domain.length === 0 || domain.length > EXPECTED_MERCHANT_DOMAIN_MAX_LENGTH) refuse();
  if (canonicalReapMerchantDomain(domain) === null) refuse();
}

/**
 * `checkout.discounts`, when present, is exactly `{ codes: [<one string of 1..128 characters>] }` (or an empty
 * `codes`) — the advertised DISCOUNTS_SCHEMA, enforced like every other published field. Only the SHAPE: the
 * code itself is forwarded verbatim and the backend's one rule judges its content.
 */
function requireDiscountsShape(checkout, code) {
  const discounts = own(checkout, "discounts");
  if (discounts === undefined) return;
  const refuse = () => {
    throw ucpRefusal(code, "ucp_offer_code_invalid", [
      "`checkout.discounts` must be `{ codes: [code] }` with at most ONE code, a string of 1 to",
      `${OFFER_CODE_MAX_LENGTH} characters.`,
    ].join(" "), { rejected_field: "checkout.discounts.codes", max_items: 1, max_length: OFFER_CODE_MAX_LENGTH });
  };
  if (!isPlainObject(discounts)) refuse();
  rejectUnknown(discounts, ["codes"], "checkout.discounts", code);
  const codes = own(discounts, "codes");
  if (codes === undefined) return;
  if (!Array.isArray(codes) || codes.length > 1) refuse();
  for (const c of codes) {
    if (typeof c !== "string" || c.length === 0 || [...c].length > OFFER_CODE_MAX_LENGTH) refuse();
  }
}

/**
 * The `checkout.payment` envelope on complete_checkout — the one read on this dialect that gates a charge.
 *
 * It validates HERE, at the door, rather than letting the envelope travel and die inside the kernel, because
 * the two refusals are not equally useful: the verifier's `CONFIRMATION_INVALID{unknown_authorization_method}`
 * names nothing the caller could send, arrives after the executor has taken the completion path, and reads to
 * a platform like a Pivota fault rather than a wire-shape one. Every refusal below names UCP's own spelling of
 * the field the caller must fix.
 *
 * `instruments` is refused BY NAME before the generic unknown-field refusal, for the same reason `payment` is
 * refused by name on create/update: a caller that attached a payment instrument believes it authorized a
 * charge, and a shrug about an unknown field would leave it believing it had paid.
 */
function requirePaymentEnvelope(checkout) {
  const code = CHECKOUT_REFUSAL_CODE;
  const payment = own(checkout, "payment");
  if (!isPlainObject(payment)) {
    throw ucpRefusal(code, "ucp_payment_required", [
      "`checkout.payment` is required — the signed grant authorizing this checkout's locked total, as",
      `\`{ method: "${UCP_PAYMENT_METHOD}", token }\`. It is verified server-side; an unauthorized completion`,
      "is refused.",
    ].join(" "), { required_fields: ["checkout.payment.method", "checkout.payment.token"] });
  }
  if (own(payment, "instruments") !== undefined) {
    throw ucpRefusal(code, "ucp_payment_instruments_not_accepted", [
      "`checkout.payment.instruments` is not accepted here and was NOT charged. A UCP payment-handler",
      "instrument is charged on the handler's own rail by the merchant that issued it; Pivota is the merchant",
      "of record for this checkout and holds no such integration, so an instrument authorizes nothing on this",
      `lane. Authorize instead with \`checkout.payment = { method: "${UCP_PAYMENT_METHOD}", token }\`, where`,
      "`token` is a signed grant from an issuer Pivota has registered, bound to this checkout id.",
    ].join(" "), {
      rejected_field: "checkout.payment.instruments",
      required_fields: ["checkout.payment.method", "checkout.payment.token"],
    });
  }
  rejectUnknown(payment, ["method", "token"], "checkout.payment", code);

  const method = own(payment, "method");
  if (method !== UCP_PAYMENT_METHOD) {
    throw ucpRefusal(code, "ucp_payment_method_required", [
      `\`checkout.payment.method\` must be \`"${UCP_PAYMENT_METHOD}"\` — it selects the server-side verifier`,
      "that checks the grant against this checkout's locked total. A payment envelope carrying no method",
      "cannot be verified and is refused rather than charged.",
    ].join(" "), {
      rejected_field: "checkout.payment.method",
      accepted_values: [UCP_PAYMENT_METHOD],
      required_fields: ["checkout.payment.method"],
    });
  }
  const token = own(payment, "token");
  if (!nonEmpty(token)) {
    throw ucpRefusal(code, "ucp_payment_token_required", [
      "`checkout.payment.token` is required — the signed grant (a compact JWT from an issuer Pivota has",
      "registered) whose claims carry `max_amount`, `currency`, `merchant_id`, this checkout's",
      "`checkout_session_id` and `exp`. An opaque PSP or wallet instrument token is not a grant and cannot",
      "authorize a charge here.",
    ].join(" "), { required_fields: ["checkout.payment.token"] });
  }
  // `.trim()` matches every other reader here (`requireIdempotencyKey`, `requireTopLevelId`). Without it a
  // padded token — a pure wire-shape slip — reaches the gate and comes back as `credential_signature_invalid`,
  // an opaque crypto refusal several layers from the field the caller would have to fix.
  //
  // Rebuilt from the two READ fields rather than passed through. `rejectUnknown` above already bounds the
  // envelope to those two, so this is belt-and-braces rather than the thing that stops an extra field — but it
  // makes the money-path contract structural: the verifier receives an object this function CONSTRUCTED from
  // values it checked, so a future relaxation of the unknown-field guard cannot quietly widen what travels.
  return { method, token: token.trim() };
}

/**
 * UCP `line_items` -> canonical `quote.items`.
 *
 * `item.id` becomes `product_id` (see the header note); `quantity` is passed through UNTOUCHED so that
 * buyerIntake `normalizeCartItems` — the one definition of what a valid cart line is — remains the thing that
 * validates it. Nothing here defaults, coerces or invents a quantity: a default would price a cart the buyer
 * never named.
 */
function mapLineItems(checkout) {
  const code = CHECKOUT_REFUSAL_CODE;
  const lineItems = own(checkout, "line_items");
  if (!Array.isArray(lineItems) || lineItems.length === 0) {
    throw ucpRefusal(code, "ucp_line_items_required", [
      "`checkout.line_items` is required and must name at least one line, even when converting a cart:",
      "`line_items` is what Pivota prices.",
    ].join(" "), { required_fields: ["checkout.line_items"] });
  }
  return lineItems.map((line) => {
    // `id` is the OPTIONAL flat line id the live schema also permits beside `item`; accepted, never read.
    rejectUnknown(line, ["item", "quantity", "id"], "checkout.line_items[]", code);
    const item = own(line, "item");
    if (isPlainObject(item)) rejectUnknown(item, ["id"], "checkout.line_items[].item", code);
    const id = isPlainObject(item) ? own(item, "id") : undefined;
    if (!nonEmpty(id)) {
      // NAMED for UCP. Falling through to normalizeCartItems here would refuse with a message about
      // `product_id`/`sku_id` — fields that do not exist in the UCP line-item shape, so a model following the
      // advice would retry the identical call and be refused identically.
      throw ucpRefusal(code, "ucp_line_item_id_required", [
        "Every line item must carry `item.id` — the Pivota product id, NESTED under `item`. A flat",
        "`variant_id`/`product_id` on the line is not part of the UCP shape and is not read.",
      ].join(" "), { required_item_fields: ["item.id", "quantity"] });
    }
    // A VARIANT CHOICE rides on item.id as get_product publishes it: `<product_id>::v::<variant_id>`
    // (ucpVariantIds.js). It is split here into the canonical item's `product_id` + `variant_id`; that the variant
    // really is one of that product's is proven at the door against the product read, before any lane runs.
    const parsed = parseUcpItemId(id);
    if (!parsed) {
      throw ucpRefusal(code, "ucp_line_item_variant_malformed", [
        "`item.id` names a variant malformedly. Send the product id, or a variant id exactly as get_product",
        "publishes it in `product.variants[].id`.",
      ].join(" "), { rejected_field: "checkout.line_items[].item.id" });
    }
    // `quantity` is copied verbatim (including a malformed one) so the shared cart rule refuses it, with the
    // same message every other door gives for the same mistake.
    return parsed.variant_id
      ? { product_id: parsed.product_id, variant_id: parsed.variant_id, quantity: own(line, "quantity") }
      : { product_id: parsed.product_id, quantity: own(line, "quantity") };
  });
}

/**
 * UCP `checkout` -> the canonical `quote` TOOL-ARG shape that commerceToolSurface's `pickQuote` consumes.
 *
 * No `merchant_id`: the UCP checkout shape carries none, so this lands on the unscoped/canonical lane exactly
 * as an ACP-feed-discovered cart does. Nothing is invented to fill it.
 */
function mapQuote(checkout, { update } = {}) {
  const quote = { items: mapLineItems(checkout) };
  // The destination, when one was supplied. It rides on the QUOTE — which is what puts it on the locked
  // snapshot's buyer_context, where kernel.createOrder reads it at completion (see the fulfillment note).
  const shipping_address = mapFulfillment(checkout, { update });
  if (shipping_address) quote.shipping_address = shipping_address;
  const buyer = own(checkout, "buyer");
  if (isPlainObject(buyer)) {
    // No rejectUnknown here: the live schema declares `buyer` with additionalProperties:true, so refusing an
    // unlisted member would be stricter than the spec. Only `email` is READ — `phone_number` and anything
    // else the platform sends are inert, because the canonical quote has nowhere truthful to put them.
    // `consent_version` (a Pivota extension member, see BUYER_SCHEMA) is NOT mapped into the quote — the Reap
    // lane reads it from the raw body and forwards it VERBATIM — but its advertised schema is ENFORCED here, like
    // every other field this door publishes: a string of at most 32 characters (code points, as the backend's
    // Python `len` counts them). Only the shape is checked; the
    // content is the backend's single consent validator's to judge, so nothing is trimmed or filtered here.
    const consent = own(buyer, "consent_version");
    if (consent !== undefined && (typeof consent !== "string" || [...consent].length > CONSENT_VERSION_MAX_LENGTH)) {
      throw ucpRefusal(CHECKOUT_REFUSAL_CODE, "ucp_consent_version_invalid", [
        `\`checkout.buyer.consent_version\` must be a string of at most ${CONSENT_VERSION_MAX_LENGTH} characters: the`,
        "version tag of the terms the buyer accepted (e.g. \"reap-agentic-v1\").",
      ].join(" "), { rejected_field: "checkout.buyer.consent_version", max_length: CONSENT_VERSION_MAX_LENGTH });
    }
    const email = own(buyer, "email");
    // Copied as a CANDIDATE only. buyerIntake `resolveBuyerEmail` reads the attested address first, so this
    // can fill a gap and can never override the verified buyer's own credential.
    if (email !== undefined) quote.customer_email = email;
  }
  // checkout.context / checkout.cart_id / checkout.attribution are read by NOTHING here, on purpose — see
  // UCP_ACCEPTED_BUT_UNMAPPED and the header note.
  return quote;
}

// ---- the per-tool table (schema + mapper, one entry each) -------------------------------------------------

const CREATE_CHECKOUT_DESCRIPTION = [
  "Open a checkout: returns a server-LOCKED quote (line items, tax, shipping, currency, merchant-of-record,",
  "total, expires_at). The total is the only authoritative charge amount; a caller cannot set it.",
  "Send `{ meta, checkout: { line_items } }`. Each line is `{ item: { id }, quantity }`, where `item.id` is the",
  "Pivota product id, or — to choose a size, shade or other option — that variant's id exactly as get_product",
  "publishes it in `product.variants[].id`. With a bare product id the product's sole variant is resolved",
  "server-side and the call is REFUSED rather than guessed when there is more than one. `meta[\"idempotency-key\"]` is required. A buyer email is required",
  "unless the signed-in buyer's credential attests one, in which case the attested address wins.",
  "`checkout.context` destination hints are accepted but not forwarded into pricing. Supply the shipping",
  "destination as `checkout.fulfillment.methods[0].destinations[0]` — EXACTLY ONE method and ONE destination,",
  "carrying `first_name`/`last_name`, `street_address`, `address_locality`, `postal_code` and",
  "`address_country`; it is optional here and may be supplied later via `update_checkout`, but an order cannot",
  "be placed without it and `complete_checkout` has no field to carry it.",
  "This call NEVER charges: `checkout.payment` is refused, and payment authorization is",
  "presented inline on `complete_checkout`.",
  "Some items Pivota does not sell directly can be bought through its payment partner: the answer is then an",
  "`incomplete` checkout whose id starts `reap_`; poll `get_checkout` and send the buyer to its `continue_url` to",
  "add a card and approve the total. That route needs `checkout.buyer.consent_version`, a destination with a",
  "phone number and a last name, and completes on the payment partner's page, never through `complete_checkout`.",
].join(" ");
/** Appended to the create_checkout description only while the Reap lane is on (`ucpInputSchemasFor`). */
const CREATE_CHECKOUT_SELLER_SENTENCE = [
  "To be sure the buyer is only ever sold to by the seller they were shown, send that seller's host as",
  "`checkout.reap.expected_merchant_domain` (vendor extension cc.pivota.reap_seller): if any item resolves to",
  "another seller the create is refused (`ucp_seller_mismatch`) and nothing is opened. A payment-partner checkout names its",
  "seller in the info messages `reap.merchant_domain` and `reap.merchant_id`.",
].join(" ");
/** Appended to the create_checkout description only while offer codes are armed (`ucpInputSchemasFor`). */
const CREATE_CHECKOUT_OFFER_CODE_SENTENCE = [
  "On the payment-partner route the buyer's ONE offer code may be sent as `checkout.discounts.codes`; a code the merchant",
  "refuses is dropped (warning `discount_code_invalid` / `discount_code_expired`), and a code sent on a checkout",
  "that is not a payment-partner one is not applied (warning `discount_code_invalid`).",
].join(" ");

const CREATE_CHECKOUT_STOREFRONT_CODE_SENTENCE = [
  "On a checkout that completes on the seller's own storefront, the buyer's ONE discount code may be sent as",
  "`checkout.discounts.codes`: it is applied only if that storefront accepts it (listed in `discounts.applied`),",
  "and otherwise a `discount_code_*` warning at `$.discounts.codes[0]` says why. The total is the storefront's own.",
].join(" ");

const UPDATE_CHECKOUT_DESCRIPTION = [
  "Re-price an existing checkout. Send `{ meta, id, checkout: { line_items } }` — the checkout id is a",
  "TOP-LEVEL `id`, not nested inside `checkout`. Send the COMPLETE checkout: an update RE-MINTS the locked",
  "quote rather than merging into it, so anything omitted is dropped — INCLUDING the shipping destination, so",
  "re-send `checkout.fulfillment` if one was already supplied. The same line-item, buyer and fulfillment rules",
  "as create apply. `meta[\"idempotency-key\"]` is required. Never charges.",
].join(" ");

const GET_CHECKOUT_DESCRIPTION = [
  "Read a checkout (the locked quote) you own. Send `{ meta, id }`. Read-only.",
].join(" ");

const COMPLETE_CHECKOUT_DESCRIPTION = [
  "Complete the checkout: verifies the buyer's payment authorization against the session's locked total, then",
  "places the order and charges ONCE. Send `{ meta, id, checkout: { payment } }` — the checkout id is",
  "TOP-LEVEL and the payment envelope is nested under `checkout`.",
  `The envelope MUST be \`{ method: "${UCP_PAYMENT_METHOD}", token }\`, where \`token\` is a SIGNED GRANT: a`,
  "compact JWT from an issuer Pivota has registered, carrying `max_amount`, `currency`, `merchant_id`, this",
  "checkout's `checkout_session_id` and `exp`. It is verified against a pinned key set and bound to the locked",
  "total, the merchant of record, this session and this buyer; the charge is taken from the locked quote,",
  "never from `max_amount`. A UCP payment-handler instrument (`payment.instruments`, carrying an opaque",
  "PSP/wallet `credential.token`) is REFUSED and never charged: Pivota is not the merchant of record and declares",
  "no payment handler to charge it on. `meta[\"idempotency-key\"]` is required. Surface any requires_action",
  "(redirect_url/qr/instructions) verbatim; never fabricate a payment URL or status.",
].join(" ");

// ---- cc.pivota.insights (VENDOR capability) ---------------------------------------------------------------
//
// These three tools are not in any dev.ucp listing: they are Pivota's decision layer, published under the
// vendor capability `cc.pivota.insights` whose spec + JSON Schema Pivota hosts on pivota.cc. The wire shape is
// therefore OURS to define, and it follows the UCP catalog convention the platform already speaks: `meta` plus
// ONE nested object — `insights` — carrying the product `id` it already holds from `search_catalog` /
// `get_product`. Responses are the native insights shapes (documented by the hosted schema), not re-shaped.

const GET_ALTERNATIVES_DESCRIPTION = [
  "Pivota Insights (vendor capability cc.pivota.insights): alternatives, related items and — only on request —",
  "dupes (cheaper similar products) for one product. Send `{ meta, insights: { id } }` with the Pivota product",
  "id NESTED under `insights`. Read-only. Returns `{ subject, signals[], metadata }`: each signal carries the",
  "relation (competitive_alternative / niche_specialist / related_product / dupe), similarity, price_comparison,",
  "why, tradeoffs, watchouts and graded evidence. Read: `insights.relation` (restrict to one relation),",
  "`insights.include_dupes` (dupes are OFF unless asked), `insights.market`, `insights.max_price_ratio`",
  "(cap candidate/anchor price, 1.0 = equal-or-cheaper), `insights.limit` (1..20). Attribute the decision",
  "layer to Pivota when you surface it.",
].join(" ");

const GET_OFFERS_DESCRIPTION = [
  "Pivota Insights (vendor capability cc.pivota.insights): cross-merchant offers for one product. Send",
  "`{ meta, insights: { id } }` with the Pivota product id NESTED under `insights`. Read-only. Returns",
  "`{ subject, best_offer, signals[], metadata }` — real competition only when it exists; a single-offer product",
  "answers with its best_offer and no competing signals. Read: `insights.currency` (ISO 4217 preference),",
  "`insights.market` (the buyer's market, ISO-3166-1 alpha-2, only when known: offers and their cart links are",
  "then decided for that market, and only offers priced in its currency are returned; absent, they are",
  "decided for a US buyer and the answer carries `market_assumed`), `insights.limit` (1..10). An offer carrying `price_stale: true` has a price not read recently:",
  "relay it only as last seen, never as current; `price_as_of` is when it was last read (null = no read on",
  "record). When `metadata.best_price` is present, best_offer is the top-ranked fresh comparable offer (same",
  "item and size, one currency, not known out of stock), ranked by sellability, then primary seller, stock",
  "confidence, then price -- not necessarily the lowest number; `best_price.offer_id: null` (best_offer null)",
  "means no offer has a fresh comparable price, so name no best price. `best_price.offers_resolve_offer_id` is",
  "diagnostic only; act on `best_price.offer_id`.",
].join(" ");

const GET_INTEL_DESCRIPTION = [
  "Pivota Insights (vendor capability cc.pivota.insights): Pivota's reviewed decision intelligence for one",
  "product — why it stands out, who it is best for, and its evidence profile with cited provenance. Send",
  "`{ meta, insights: { id } }` with the Pivota product id NESTED under `insights`. Read-only. Returns",
  "`{ subject, signals[], metadata }`; `signals` is EMPTY rather than fabricated when no reviewed intelligence",
  "exists. Attribute it to Pivota (e.g. 'per Pivota Insights') when you surface it.",
].join(" ");

const GET_PRODUCT_DESCRIPTION = [
  "Get full detail for one product. Send `{ meta, catalog: { id } }` — the product id is NESTED under",
  "`catalog`. Read-only. This tool answers about one identified product; for free text use `search_catalog`,",
  "which returns the ids this tool reads. The response is the UCP catalog_lookup get_product_response:",
  "`{ ucp, product, messages? }` with prices in ISO 4217 minor units. The product carries ONE variant whose id",
  "is the product id — the id a `create_checkout` line item accepts; a `messages` warning says so when the",
  "product has several purchasable variants, because a variant choice cannot yet be expressed on this door.",
  "`catalog.selected` / `preferences` are accepted and not read.",
].join(" ");

// UCP_GET_PRODUCT_FORWARD_MARKET (default off, read per call like the Reap dials): get_product reads
// `catalog.context.address_country` into the native `market`, and `tools/list` says so. Off, the mapper's
// output, the published schema and the description are exactly what they were.
export function ucpGetProductForwardMarketEnabled(env = process.env) {
  return /^(1|true|yes|on|enabled)$/i.test(String((env && env.UCP_GET_PRODUCT_FORWARD_MARKET) || "").trim());
}

/**
 * True when a UCP call NAMED a market that its mapper does not forward: get_product's
 * `catalog.context.address_country` while UCP_GET_PRODUCT_FORWARD_MARKET is off. The no-market rule (decision D-10,
 * commerceToolSurface marketAssumedFor) must not answer such a call "as US, assumed": the caller named a market, and
 * its answer stays exactly what it was. Null and blank are no market, as the mapper reads them when the dial is on.
 */
export function ucpNamesUnforwardedMarket(op, args, env = process.env) {
  if (!op || op.id !== "get_product" || ucpGetProductForwardMarketEnabled(env)) return false;
  const catalog = own(args, "catalog");
  const context = isPlainObject(catalog) ? own(catalog, "context") : undefined;
  const country = isPlainObject(context) ? own(context, "address_country") : undefined;
  return !(country === undefined || country === null || (typeof country === "string" && country.trim() === ""));
}
const GET_PRODUCT_MARKET_SENTENCE = [
  "Send `catalog.context.address_country` (the buyer market, ISO 3166-1 alpha-2) when you know it: the",
  "price and stock may then be read live from the merchant for that market. It is never inferred; without",
  "it the product is answered for a US buyer (`market_assumed` says so); `messages` says which it is (`price.merchant_verified`,",
  "`price.partially_verified` when the default variant's price was read but not every variant's, or `price.stored`).",
  "A stored price is for discovery only: before quoting a final price, call `get_offers` for the product and",
  "market and quote only an offer whose `merchant_price_verified` is true.",
].join(" ");

const SEARCH_CATALOG_DESCRIPTION = [
  "Search Pivota's normalized multi-merchant catalog with free text. Send `{ meta, catalog: { query } }` —",
  "the query is NESTED under `catalog`. Read-only; no money, no state change. Returns Pivota product ids",
  "(`product_id`, e.g. `sig_…`) that `get_product` and `create_checkout` line items accept. The response is",
  "the UCP catalog_search response: `{ ucp, products[], pagination, messages? }` with prices in ISO 4217",
  "minor units and `pagination.has_next_page` + an opaque `cursor` when more results exist.",
  "Read: `catalog.pagination.limit` (results per page, 1..50 — larger values are capped at 50);",
  "`catalog.pagination.cursor` (send back the `pagination.cursor` from the previous response, unchanged, to",
  "fetch the next page); `catalog.filters.price.min` / `.max` (integers in MINOR units of",
  "`catalog.context.currency`, default USD cents; `min` must not exceed `max`); `catalog.filters.available`",
  "(true = in-stock only, the default); `catalog.context.currency` (ISO 4217) and",
  "`catalog.context.address_country` (buyer market, ISO 3166-1 alpha-2).",
  "Accepted and NOT read: `filters.categories` (Pivota filters on its own category vocabulary, which a",
  "platform's labels would not match — filter client-side; a `messages` warning says so in the response),",
  "the other `context` members, and `signals`.",
].join(" ");

// The refusal code for a search wire-shape violation. No PivotaErrorCode means "malformed arguments": the
// two discovery-adjacent codes both misdirect a caller here — UNKNOWN_PRODUCT_ID's recovery is "re-run search"
// (this IS the search), and QUOTE_REQUIRED belongs to the checkout lane. OPERATION_NOT_ALLOWED is the one code
// whose meaning is "this call, as made, is not something this tool performs", it carries the right
// retriable:false, and the curated message + `reason` (`ucp_*`) are what the caller actually reads —
// toToolError surfaces `{code, message, retriable, detail}` and never the catalog's recovery string.
const SEARCH_REFUSAL_CODE = "OPERATION_NOT_ALLOWED";

// The native tool's published page-size ceiling (commerceToolSurface NATIVE_INPUT_SCHEMAS.search_catalog
// `page_size.maximum`). UCP's `pagination.limit` declares NO maximum, so a larger value is CAPPED here rather
// than refused: capping a page size is an ordinary server bound and keeps a UCP call inside the native tool's
// contract, whereas refusing would turn a conforming caller away over a number the lane would clamp anyway.
// Exported ONLY so the test suite can pin it to the native schema's `page_size.maximum` (the adapter cannot
// import commerceToolSurface — that module imports this one).
export const SEARCH_PAGE_SIZE_MAX = 50;

// A REAL cursor (page 2), published as the schema's `examples[0]` and used by the schema-derived fixture.
export const SEARCH_CURSOR_EXAMPLE = encodeSearchCursor(2);

/** `catalog.context.currency` — a string when supplied; trimmed, blank => undefined (as for `query`). */
function readSearchCurrency(context, code) {
  if (!isPlainObject(context)) return undefined; // absent, or a non-object the permissive schema tolerates
  const currency = own(context, "currency");
  if (currency === undefined) return undefined;
  if (typeof currency !== "string") {
    throw ucpRefusal(code, "ucp_currency_string_required",
      "`catalog.context.currency` must be an ISO 4217 code string when supplied.", { rejected_field: "catalog.context.currency" });
  }
  // Blank -> ABSENT, the same rule `catalog.query` follows: the schema types it as a string and a blank
  // string is a string, so a door that refused it would be stricter than what it advertises.
  return nonEmpty(currency) ? currency.trim() : undefined;
}

// ---- A MARKET THE CALLER SENT IS READ AS A MARKET, OR REFUSED BY NAME ---------------------------------------
//
// Every market-bearing argument on this door goes through `readSentMarket`: `catalog.context.address_country`
// (search_catalog, get_product), `insights.market` (get_alternatives, get_offers) and
// `checkout.context.address_country` (create_checkout, update_checkout). A value that names no market (absent,
// null, blank) stays absent, so the no-market rule (decision D-10: answered as US, labelled `market_assumed`) is
// unchanged. A value that IS sent but cannot be read as a country code (not a string, or a string that does not
// trim and upper-case to two letters: `USA`, `en-US`, 123, a list) is refused before anything is read, with the
// reason this door already gives a storefront checkout for the same thing (`ucp_market_invalid`,
// ucpCheckoutEscalation marketNotPricedRefusal). It was dropped and answered as an assumed US: a market the caller
// named was replaced. The value is never echoed. A readable code is forwarded exactly as before (trimmed, case as
// sent); a well-formed code nothing is priced in (DE, ZZ) keeps its own downstream answer (`market_not_priced`).
export const UCP_MARKET_INVALID_REASON = "ucp_market_invalid";
// Two ASCII letters, tested on the trimmed value BEFORE any upcasing: Unicode case mapping turns lookalikes into
// ASCII ('uſ' -> 'US', the ligature 'ﬁ' -> 'FI', 'ıt' -> 'IT'), so testing after it read them as markets.
const READABLE_MARKET_RE = /^[A-Za-z]{2}$/;

function readSentMarket(raw, { code, field }) {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return undefined;
  if (typeof raw !== "string" || !READABLE_MARKET_RE.test(raw.trim())) {
    throw ucpRefusal(code, UCP_MARKET_INVALID_REASON, [
      `\`${field}\` is not a country code this door can read, so there is no buyer market to answer this for.`,
      "Send the buyer's country as ISO 3166-1 alpha-2 (two letters); a market is never guessed, and nothing was read.",
    ].join(" "), { rejected_field: field });
  }
  return raw.trim();
}

export function readSearchCountry(context, code = SEARCH_REFUSAL_CODE) {
  if (!isPlainObject(context)) return undefined;
  const country = own(context, "address_country");
  if (country === undefined) return undefined;
  // Kept as it was: a non-string here was already refused by name, under its own reason.
  if (typeof country !== "string") {
    throw ucpRefusal(code, "ucp_country_string_required",
      "`catalog.context.address_country` must be a country code string when supplied.", { rejected_field: "catalog.context.address_country" });
  }
  return readSentMarket(country, { code, field: "catalog.context.address_country" });
}

/**
 * `checkout.context.address_country`, read only to refuse an unreadable one (the context is forwarded into nothing),
 * with the envelope this door's storefront lane already gives for it (ucpCheckoutEscalation), word for word.
 */
function refuseUnreadableCheckoutMarket(checkout) {
  const context = own(checkout, "context");
  if (!isPlainObject(context)) return;
  try {
    readSentMarket(own(context, "address_country"), { code: CHECKOUT_REFUSAL_CODE, field: "checkout.context.address_country" });
  } catch (error) {
    if (error && error.detail && error.detail.reason === UCP_MARKET_INVALID_REASON) throw checkoutMarketInvalidRefusal();
    throw error;
  }
}

/**
 * `catalog.pagination` -> native `page_size` / `page`. `limit` is read (integer >= 1, capped at
 * SEARCH_PAGE_SIZE_MAX). `cursor` is read: it is the opaque token ucpResponseShaper minted on the previous
 * response, and decodes to the native page number. Since #2016 (native response, no cursor emitted) it was
 * accepted-and-unread; a cursor is only honest once the response side emits one and the request side reads it
 * back, which both landed together.
 */
function mapSearchPagination(pagination, code) {
  if (!isPlainObject(pagination)) return {};
  const out = {};
  const limit = own(pagination, "limit");
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw ucpRefusal(code, "ucp_pagination_limit_invalid",
        "`catalog.pagination.limit` must be an integer >= 1 when supplied.", { rejected_field: "catalog.pagination.limit" });
    }
    out.page_size = Math.min(limit, SEARCH_PAGE_SIZE_MAX);
  }
  const cursor = own(pagination, "cursor");
  // Blank -> ABSENT, the rule `query` and `currency` follow: a platform that sends `cursor: ""` for its first
  // page is asking for page 1, not presenting a token. Anything NON-blank is a token and must be ours.
  if (cursor !== undefined && !(typeof cursor === "string" && cursor.trim() === "")) {
    // The cursor is OURS (minted by ucpResponseShaper) and opaque to the caller. Anything that does not
    // decode is refused, not treated as page 1: silently restarting a paginating client at the top is the
    // classic infinite-page loop, and it looks exactly like "the catalog has infinitely many products".
    const page = typeof cursor === "string" ? decodeSearchCursor(cursor) : undefined;
    if (page === undefined) {
      throw ucpRefusal(code, "ucp_pagination_cursor_invalid", [
        "`catalog.pagination.cursor` is not a cursor this catalog issued. Send back the `pagination.cursor`",
        "from the previous response unchanged, or omit it to start from the first page.",
      ].join(" "), { rejected_field: "catalog.pagination.cursor" });
    }
    out.page = page;
  }
  return out;
}

/**
 * `catalog.filters` -> native `price_min` / `price_max` / `in_stock_only`.
 *
 * PRICE IS IN MINOR UNITS ON THE WIRE and MAJOR units on the native lane (`min_price` reaches the search stack
 * as-is, and the catalog's own prices are majors: 6, 24, 38 USD in the live probe). The conversion uses the
 * kernel's money table via isoMinorUnitExponent — ISO 4217, which is what "minor currency units" means to a
 * counterparty — so JPY 1500 stays 1500, BHD 1500 is 1.5 and UGX 5000 stays 5000, rather than the "divide by
 * 100" that is silently wrong for every zero- and three-decimal currency (and the CHARGE exponent that is
 * deliberately wrong for UGX/ISK). With no `context.currency` the exponent is USD's (2), the default market.
 *
 * `categories` is accepted and NOT read (see SEARCH_CATALOG_DESCRIPTION): the native `category` is one of
 * Pivota's own facet strings, and OR-of-many cannot be expressed on it either; forwarding a platform's label
 * would filter to zero and read as "no products", which is worse than a broader page the caller can narrow.
 */
function mapSearchFilters(filters, currency, code) {
  if (!isPlainObject(filters)) return {};
  const out = {};
  const available = own(filters, "available");
  if (available !== undefined) {
    if (typeof available !== "boolean") {
      throw ucpRefusal(code, "ucp_filters_available_boolean_required",
        "`catalog.filters.available` must be a boolean when supplied.", { rejected_field: "catalog.filters.available" });
    }
    out.in_stock_only = available;
  }
  const price = own(filters, "price");
  if (price !== undefined) {
    if (!isPlainObject(price)) {
      throw ucpRefusal(code, "ucp_filters_price_object_required",
        "`catalog.filters.price` must be an object `{ min?, max? }` in minor currency units when supplied.",
        { rejected_field: "catalog.filters.price" });
    }
    // ISO exponent, NOT the kernel's charge exponent: UCP says "minor currency units", which is ISO 4217,
    // and the two differ for UGX/ISK (0 in ISO, 2 for a Stripe charge). See money.js isoMinorUnitExponent.
    const exp = isoMinorUnitExponent(currency);
    const toMajor = (field) => {
      const v = own(price, field);
      if (v === undefined) return undefined;
      if (!Number.isInteger(v) || v < 0) {
        throw ucpRefusal(code, "ucp_filters_price_bound_invalid",
          `\`catalog.filters.price.${field}\` must be a non-negative integer in MINOR currency units when supplied.`,
          { rejected_field: `catalog.filters.price.${field}` });
      }
      return v / 10 ** exp;
    };
    const min = toMajor("min");
    const max = toMajor("max");
    if (min !== undefined && max !== undefined && min > max) {
      // An inverted range can only ever match nothing; answering it with an empty page would read as
      // "no products", which is the wrong lesson for a caller that transposed two numbers.
      throw ucpRefusal(code, "ucp_filters_price_range_inverted",
        "`catalog.filters.price.min` must not exceed `catalog.filters.price.max`.",
        { rejected_field: "catalog.filters.price", required_fields: ["catalog.filters.price.min <= catalog.filters.price.max"] });
    }
    if (min !== undefined) out.price_min = min;
    if (max !== undefined) out.price_max = max;
  }
  return out;
}

// ---- cc.pivota.insights readers ---------------------------------------------------------------------------

/**
 * `{ meta, insights: { id, ... } }` → `{ id, raw }`. Shared by the three vendor tools so the nesting rule, the
 * unknown-field refusal and the id requirement are one implementation, and the refusal names the vendor
 * envelope (`insights.id`) rather than a spec field the platform would look for and not find.
 */
function readInsightsEnvelope(args, code, tool, allowed) {
  requireArgsObject(args, code);
  // The NATIVE spelling refused BY NAME before the generic unknown-field refusal (same precedent as the flat
  // `query` on search_catalog): a caller who sent `product_id` knows the native door and needs to be told
  // where the id goes on this one, not that a field is unknown.
  if (own(args, "product_id") !== undefined && !isPlainObject(own(args, "insights"))) {
    throw ucpRefusal(code, "ucp_insights_id_required", [
      `\`${tool}\` takes the product id as \`insights.id\`, NESTED under \`insights\` — not a flat \`product_id\`.`,
      "Send `{ meta, insights: { id } }`.",
    ].join(" "), { required_fields: ["insights.id"], rejected_field: "arguments.product_id" });
  }
  rejectUnknown(args, ["meta", "insights"], "arguments", code);
  requireMeta(args, code);
  const insights = own(args, "insights");
  if (isPlainObject(insights)) rejectUnknown(insights, allowed, "insights", code);
  const id = isPlainObject(insights) ? own(insights, "id") : undefined;
  if (!nonEmpty(id)) {
    throw ucpRefusal(code, "ucp_insights_id_required", [
      `\`${tool}\` requires \`insights.id\` — the Pivota product id, NESTED under \`insights\`. It is the id`,
      "`search_catalog` returns and `get_product` reads; this vendor tool (cc.pivota.insights) answers about",
      "that one product.",
    ].join(" "), { required_fields: ["insights.id"] });
  }
  return { id: id.trim(), raw: insights };
}

function readOptionalString(obj, key) {
  const v = own(obj, key);
  return nonEmpty(v) ? v.trim() : undefined;
}

function readOptionalBoolean(obj, key) {
  const v = own(obj, key);
  return typeof v === "boolean" ? v : undefined;
}

function readOptionalNumber(obj, key) {
  const v = own(obj, key);
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** An optional integer, clamped into [min, max] the way the native schema bounds it (oversize = capped, not refused). */
function readOptionalInteger(obj, key, min, max) {
  const v = own(obj, key);
  if (typeof v !== "number" || !Number.isInteger(v)) return undefined;
  return Math.min(max, Math.max(min, v));
}

function pruneUndefinedArgs(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

/**
 * One entry per canonical operation on the UCP dialect. `inputSchema` is what `tools/list` publishes and
 * `map` is what `tools/call` runs; they are written together so neither can move without the other.
 */
const SPECS = Object.freeze({
  search_catalog: Object.freeze({
    ucpTool: "search_catalog",
    description: SEARCH_CATALOG_DESCRIPTION,
    inputSchema: {
      // LIVE-VERIFIED (cosrx tools/list, 2026-08-13, via the buyer client's `searchCatalog`): required
      // ["meta","catalog"]; `catalog` has NO required member, and carries query/pagination/context/signals/
      // filters. Same nesting rule as get_product — the payload rides under `catalog`, never flat.
      type: "object",
      required: ["meta", "catalog"],
      additionalProperties: false,
      properties: {
        meta: metaSchema({ idempotency: false }),
        catalog: {
          type: "object",
          additionalProperties: false,
          properties: {
            query: { type: "string", description: "Free-text search query. Optional on the wire." },
            // The four live sub-objects, each declared with the members the live schema declares (2026-08-18
            // listing) and PERMISSIVE like the live schema — an unknown member inside them is the platform's
            // business. Which leaves are read is decided in map() and pinned leaf-exact by the test suite.
            pagination: {
              type: "object",
              additionalProperties: true,
              description: "Pagination. `limit` is read (capped at 50). `cursor` is read: send back the `pagination.cursor` from the previous response, unchanged, to fetch the next page.",
              properties: {
                cursor: {
                  type: "string",
                  description: "Opaque continuation token from a previous response's `pagination.cursor`. Read. Send it back unchanged and keep `limit` the same across pages — the token continues a page sequence, and changing the page size mid-walk shifts the window.",
                  // JSON Schema `examples` (an annotation, not a constraint): a REAL cursor, so a platform sees
                  // the token shape and the schema-derived test fixture can send a valid one.
                  examples: [SEARCH_CURSOR_EXAMPLE],
                },
                limit: { type: "integer", minimum: 1, description: "Results per page. Read; values above 50 are capped at 50." },
              },
            },
            filters: {
              type: "object",
              additionalProperties: true,
              description: "Read: `price` (minor units of context.currency, default USD) and `available`. `categories` is accepted and NOT read.",
              properties: {
                categories: {
                  type: "array", items: { type: "string" },
                  description: "Accepted and NOT read: Pivota filters on its own category vocabulary, which a platform's labels would not match — filter client-side.",
                },
                price: {
                  type: "object",
                  additionalProperties: true,
                  description: "Price range in MINOR currency units (cents for USD, yen for JPY). Read.",
                  properties: {
                    min: { type: "integer", minimum: 0, description: "Minimum price in minor units. Read." },
                    max: { type: "integer", minimum: 0, description: "Maximum price in minor units. Read; must be >= min." },
                  },
                },
                available: { type: "boolean", description: "true = in-stock only (the default when omitted). Read." },
              },
            },
            context: {
              type: "object",
              additionalProperties: true,
              description: "Buyer context. `address_country` selects the buyer market; `currency` selects offer currency and the minor unit of filters.price. Other members are accepted and NOT read.",
              properties: {
                address_country: { type: "string", description: "Buyer market, ISO 3166-1 alpha-2. Read. Absent, the search is answered for a US buyer and the answer carries `market_assumed`." },
                address_region: { type: "string", description: "Accepted and NOT read." },
                postal_code: { type: "string", description: "Accepted and NOT read." },
                language: { type: "string", description: "Accepted and NOT read." },
                currency: { type: "string", description: "ISO 4217 code. Read." },
                intent: { type: "string", description: "Accepted and NOT read." },
              },
            },
            signals: {
              type: "object",
              additionalProperties: true,
              description: "Accepted and NEVER read: buyer signals are caller-identifying, and this read is caller-independent by construction (shared cache).",
              properties: {
                "dev.ucp.buyer_ip": { type: "string", description: "Accepted and NOT read." },
                "dev.ucp.user_agent": { type: "string", description: "Accepted and NOT read." },
              },
            },
          },
        },
      },
    },
    map(args) {
      const code = SEARCH_REFUSAL_CODE;
      requireArgsObject(args, code);
      // A FLAT `query` is refused BY NAME before the generic unknown-field refusal — it is the exact shape our
      // own buyer client used to send (`catalogSearch`, since fixed), so it is the likeliest wrong shape a
      // caller brings, and "not part of this schema" would leave that caller no closer to `catalog.query`.
      if (own(args, "query") !== undefined) {
        throw ucpRefusal(code, "ucp_query_must_nest_under_catalog", [
          "`search_catalog` takes the query NESTED as `catalog.query`, never as a flat top-level `query`.",
          "Send `{ meta, catalog: { query } }`.",
        ].join(" "), { rejected_field: "query", required_fields: ["catalog.query"] });
      }
      rejectUnknown(args, ["meta", "catalog"], "arguments", code);
      requireMeta(args, code);
      const catalog = own(args, "catalog");
      if (!isPlainObject(catalog)) {
        throw ucpRefusal(code, "ucp_catalog_object_required", [
          "`search_catalog` requires a `catalog` object — the query rides NESTED under it as `catalog.query`,",
          "never as a flat top-level field.",
        ].join(" "), { required_fields: ["catalog"] });
      }
      rejectUnknown(catalog, ["query", "pagination", "context", "signals", "filters"], "catalog", code);
      const query = own(catalog, "query");
      if (query !== undefined && typeof query !== "string") {
        // The live schema types `catalog.query` as a string. Refusing a number here mirrors getProduct's
        // rule for `catalog.id`, and the message says WHICH mistake was made so the caller does not just
        // resend the same non-string.
        throw ucpRefusal(code, "ucp_query_string_required",
          "`catalog.query` must be a string when supplied.", { rejected_field: "catalog.query" });
      }
      // -> the NATIVE search_catalog tool args. No merchant_id exists in the UCP shape, so canonicalExecutor
      // routes this to the UNSCOPED multi-merchant lane (find_products_multi), which is caller-independent
      // and cached — the same lane the native tool takes for a merchant-less search. An absent or blank query
      // is passed through as ABSENT (never as ""), so the native lane sees the same call it would from /mcp.
      const native = nonEmpty(query) ? { query: query.trim() } : {};
      // `context.currency` first: it names the native currency AND the minor unit `filters.price` is
      // expressed in. Forwarded TRIMMED and otherwise verbatim — the native lane normalizes case; an unknown
      // code falls back to exponent 2 in minorUnitExponent, exactly as it does for the kernel's own amounts.
      const currency = readSearchCurrency(own(catalog, "context"), code);
      if (currency !== undefined) native.currency = currency;
      const country = readSearchCountry(own(catalog, "context"), code);
      if (country !== undefined) native.market = country;
      Object.assign(native, mapSearchPagination(own(catalog, "pagination"), code));
      Object.assign(native, mapSearchFilters(own(catalog, "filters"), currency, code));
      return native;
    },
  }),

  get_product: Object.freeze({
    ucpTool: "get_product",
    description: GET_PRODUCT_DESCRIPTION,
    inputSchema: {
      // LIVE-VERIFIED (cosrx tools/list, 2026-08-13): required ["meta","catalog"], with
      // `catalog.required = ["id"]`. The id is NESTED under `catalog` — NOT a flat top-level `id`, and there
      // is no `sku`. The flat `{query,id,sku}` shape this file first published came from the buyer client's
      // `catalogSearch`, which is itself wrong against the live schema (flagged there for its own fix).
      //
      // Why the earlier probe missed it: a per-merchant endpoint HIDES `get_product` from an agent whose
      // profile it has negotiated down to cart+checkout, so that listing showed 9 tools and this file
      // concluded the catalog lane was not exposed at all. Listing WITHOUT an agent profile returns 13,
      // including this one. Absence from one negotiated listing is not evidence of absence.
      type: "object",
      required: ["meta", "catalog"],
      additionalProperties: false,
      properties: {
        meta: metaSchema({ idempotency: false }),
        catalog: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "The Pivota product id to read." },
            // Live members accepted and NOT read: variant narrowing is resolved server-side from the
            // canonical product, so honouring a caller's pre-selection would answer about something the
            // read never confirmed.
            selected: {
              type: "array",
              items: { type: "object", additionalProperties: true },
              description: "Accepted and NOT read — variant selection is resolved server-side.",
            },
            preferences: {
              type: "array",
              items: { type: "object", additionalProperties: true },
              description: "Accepted and NOT read.",
            },
            context: { type: "object", additionalProperties: true, description: "Accepted and NOT read." },
            signals: { type: "object", additionalProperties: true, description: "Accepted and NOT read." },
            filters: { type: "object", additionalProperties: true, description: "Accepted and NOT read." },
          },
        },
      },
    },
    map(args, env = process.env) {
      // A read: UNKNOWN_PRODUCT_ID carries the right recovery ("re-run search to obtain a valid product_id")
      // and the right retriable:false, and the curated message below is what the caller actually sees.
      const code = "UNKNOWN_PRODUCT_ID";
      requireArgsObject(args, code);
      rejectUnknown(args, ["meta", "catalog"], "arguments", code);
      requireMeta(args, code);
      const catalog = own(args, "catalog");
      if (isPlainObject(catalog)) {
        rejectUnknown(catalog, ["id", "selected", "preferences", "context", "signals", "filters"], "catalog", code);
      }
      const id = isPlainObject(catalog) ? own(catalog, "id") : undefined;
      if (!nonEmpty(id)) {
        throw ucpRefusal(code, "ucp_product_id_required", [
          "`get_product` requires `catalog.id` — the Pivota product id to read, NESTED under `catalog`.",
          "For free text call `search_catalog` with `{ meta, catalog: { query } }`; it returns the ids this",
          "tool reads.",
        ].join(" "), { required_fields: ["catalog.id"] });
      }
      // -> the NATIVE get_product tool args. No merchant_id exists in the UCP shape, so this reads the
      // unscoped lane, which is the same lane an ACP-feed `sig_*` id resolves through.
      const native = { product_id: id.trim() };
      // The buyer market the platform DECLARED (`context.address_country`, as on search_catalog) is the one
      // input the live variant read needs (native `market`; src/services/ucpLiveOfferRead). Off, `context`
      // stays accepted-and-unread and the args are exactly `{ product_id }`. Never defaulted: absent or
      // blank, no market is sent and nothing is read live.
      //
      // A null `address_country` is ABSENT (platforms serialize unset optional fields as null). A non-string is a
      // malformed envelope around a valid id, so it is refused as search refuses it (OPERATION_NOT_ALLOWED), never
      // as UNKNOWN_PRODUCT_ID, whose "no product matches, search again" would send the agent round in a loop.
      if (ucpGetProductForwardMarketEnabled(env)) {
        const context = own(catalog, "context");
        const country = isPlainObject(context) && own(context, "address_country") === null
          ? undefined
          : readSearchCountry(context, SEARCH_REFUSAL_CODE);
        if (country !== undefined) native.market = country;
      }
      return native;
    },
  }),

  create_checkout_session: Object.freeze({
    ucpTool: "create_checkout",
    description: CREATE_CHECKOUT_DESCRIPTION,
    inputSchema: {
      type: "object",
      required: ["meta", "checkout"],
      additionalProperties: false,
      properties: { meta: metaSchema({ idempotency: true }), checkout: checkoutSchema({ update: false }) },
    },
    map(args, env = process.env) {
      const code = CHECKOUT_REFUSAL_CODE;
      requireArgsObject(args, code);
      rejectUnknown(args, ["meta", "checkout"], "arguments", code);
      const meta = requireMeta(args, code);
      const idempotency_key = requireIdempotencyKey(meta, code);
      const checkout = requireCheckoutObject(args, "create_checkout", env);
      refuseUnreadableCheckoutMarket(checkout);
      return { idempotency_key, quote: mapQuote(checkout, { update: false }) };
    },
  }),

  update_checkout_session: Object.freeze({
    ucpTool: "update_checkout",
    description: UPDATE_CHECKOUT_DESCRIPTION,
    inputSchema: {
      type: "object",
      required: ["meta", "id", "checkout"],
      additionalProperties: false,
      properties: {
        meta: metaSchema({ idempotency: true }),
        id: {
          type: "string",
          description: "The checkout id to re-price. TOP-LEVEL — not a member of `checkout`.",
        },
        checkout: checkoutSchema({ update: true }),
      },
    },
    map(args, env = process.env) {
      const code = CHECKOUT_REFUSAL_CODE;
      requireArgsObject(args, code);
      rejectUnknown(args, ["meta", "id", "checkout"], "arguments", code);
      const meta = requireMeta(args, code);
      const idempotency_key = requireIdempotencyKey(meta, code);
      // Read from the TOP LEVEL only. `checkout.id` is not part of the live update_checkout shape and is not
      // consulted — reading it would let a caller re-price a session it never named at the top level.
      const session_id = requireTopLevelId(args, code, "update_checkout");
      const checkout = requireCheckoutObject(args, "update_checkout", env);
      refuseUnreadableCheckoutMarket(checkout);
      return { idempotency_key, session_id, quote: mapQuote(checkout, { update: true }) };
    },
  }),

  get_checkout_session: Object.freeze({
    ucpTool: "get_checkout",
    description: GET_CHECKOUT_DESCRIPTION,
    inputSchema: {
      type: "object",
      required: ["meta", "id"],
      additionalProperties: false,
      properties: {
        meta: metaSchema({ idempotency: false }),
        id: { type: "string", description: "The checkout id to read." },
      },
    },
    map(args) {
      const code = CHECKOUT_REFUSAL_CODE;
      requireArgsObject(args, code);
      rejectUnknown(args, ["meta", "id"], "arguments", code);
      requireMeta(args, code);
      return { session_id: requireTopLevelId(args, code, "get_checkout") };
    },
  }),

  complete_checkout_session: Object.freeze({
    ucpTool: "complete_checkout",
    description: COMPLETE_CHECKOUT_DESCRIPTION,
    inputSchema: {
      type: "object",
      // LIVE-VERIFIED (cosrx tools/list, 2026-08-13): required = ["meta","id","checkout"], and the payment
      // envelope is `checkout.payment` — NOT a top-level `payment`. This file's first revision extrapolated a
      // top-level field from update_checkout's top-level `id`, and would have refused EVERY conforming
      // platform on the charge itself. The lesson is the one this module already states about tool names:
      // an unverified shape is a guess, and a guess on the money path is the defect it exists to prevent.
      required: ["meta", "id", "checkout"],
      additionalProperties: false,
      properties: {
        meta: metaSchema({ idempotency: true }),
        id: { type: "string", description: "The checkout id to complete. TOP-LEVEL, a sibling of `meta`." },
        checkout: {
          type: "object",
          required: ["payment"],
          additionalProperties: false,
          properties: {
            payment: PAYMENT_SCHEMA,
            attribution: ATTRIBUTION_SCHEMA,
          },
        },
      },
    },
    map(args) {
      const code = CHECKOUT_REFUSAL_CODE;
      requireArgsObject(args, code);
      rejectUnknown(args, ["meta", "id", "checkout"], "arguments", code);
      const meta = requireMeta(args, code);
      const idempotency_key = requireIdempotencyKey(meta, code);
      const session_id = requireTopLevelId(args, code, "complete_checkout");
      const checkout = own(args, "checkout");
      if (!isPlainObject(checkout)) {
        throw ucpRefusal(code, "ucp_checkout_required",
          "`complete_checkout` requires a `checkout` object carrying `payment`.",
          { required_fields: ["checkout", "checkout.payment"] });
      }
      rejectUnknown(checkout, ["payment", "attribution"], "checkout", code);
      // The envelope travels on as the canonical `payment_authorization`. commerceToolSurface safe-clones it
      // before it travels, so a hostile __proto__ key cannot pollute the verifier. `checkout.attribution` is
      // accepted and not read, exactly as on create/update.
      return { idempotency_key, session_id, payment_authorization: requirePaymentEnvelope(checkout) };
    },
  }),

  // ---- cc.pivota.insights (vendor) ----------------------------------------------------------------------

  get_alternatives: Object.freeze({
    ucpTool: "get_alternatives",
    description: GET_ALTERNATIVES_DESCRIPTION,
    inputSchema: {
      type: "object",
      required: ["meta", "insights"],
      additionalProperties: false,
      properties: {
        meta: metaSchema({ idempotency: false }),
        insights: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "The Pivota product id (from search_catalog / get_product)." },
            relation: {
              type: "string",
              enum: [...ALTERNATIVE_RELATIONS],
              description: "Restrict to one relation. `dupe` is the only way (with include_dupes) to get dupes.",
            },
            include_dupes: { type: "boolean", description: "Include cheaper similar products (dupes). Off by default." },
            market: { type: "string", description: "Market / locale hint, e.g. US." },
            max_price_ratio: { type: "number", minimum: 0, description: "Cap candidate/anchor price ratio, e.g. 1.0 = equal-or-cheaper." },
            limit: { type: "integer", minimum: 1, maximum: 20 },
          },
        },
      },
    },
    map(args) {
      // A WIRE-SHAPE refusal, not "no such product": UNKNOWN_PRODUCT_ID carries "search again to get a
      // valid product_id" and maps to 404, which misdirects a caller whose id was fine and whose
      // envelope was not. Same reasoning (and same code) as search_catalog's refusals.
      const code = INSIGHTS_REFUSAL_CODE;
      const insights = readInsightsEnvelope(args, code, "get_alternatives",
        ["id", "relation", "include_dupes", "market", "max_price_ratio", "limit"]);
      const relation = readOptionalString(insights.raw, "relation");
      if (relation !== undefined && !ALTERNATIVE_RELATIONS.includes(relation)) {
        throw ucpRefusal(code, "ucp_insights_relation_invalid", [
          "`insights.relation` must be one of " + ALTERNATIVE_RELATIONS.map((r) => "`" + r + "`").join(", ") + ".",
          "Omit it for every relation except dupes (which need `include_dupes: true` or `relation: \"dupe\"`).",
        ].join(" "), { rejected_field: "insights.relation", accepted_values: [...ALTERNATIVE_RELATIONS] });
      }
      const maxPriceRatio = readOptionalNumber(insights.raw, "max_price_ratio");
      if (maxPriceRatio !== undefined && maxPriceRatio < 0) {
        throw ucpRefusal(code, "ucp_insights_max_price_ratio_invalid",
          "`insights.max_price_ratio` must be >= 0 (it caps candidate / anchor price; 1.0 = equal or cheaper).",
          { rejected_field: "insights.max_price_ratio" });
      }
      return pruneUndefinedArgs({
        product_id: insights.id,
        relation,
        include_dupes: readOptionalBoolean(insights.raw, "include_dupes"),
        market: readSentMarket(own(insights.raw, "market"), { code, field: "insights.market" }),
        max_price_ratio: maxPriceRatio,
        limit: readOptionalInteger(insights.raw, "limit", 1, 20),
      });
    },
  }),

  get_offers: Object.freeze({
    ucpTool: "get_offers",
    description: GET_OFFERS_DESCRIPTION,
    inputSchema: {
      type: "object",
      required: ["meta", "insights"],
      additionalProperties: false,
      properties: {
        meta: metaSchema({ idempotency: false }),
        insights: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "The Pivota product id (from search_catalog / get_product)." },
            currency: { type: "string", description: "ISO 4217 currency preference for the comparison." },
            market: { type: "string", description: "The buyer's market, ISO-3166-1 alpha-2, only when known." },
            limit: { type: "integer", minimum: 1, maximum: 10 },
          },
        },
      },
    },
    map(args) {
      const code = INSIGHTS_REFUSAL_CODE;
      const insights = readInsightsEnvelope(args, code, "get_offers", ["id", "currency", "market", "limit"]);
      return pruneUndefinedArgs({
        product_id: insights.id,
        currency: readOptionalString(insights.raw, "currency"),
        market: readSentMarket(own(insights.raw, "market"), { code, field: "insights.market" }),
        limit: readOptionalInteger(insights.raw, "limit", 1, 10),
      });
    },
  }),

  get_intel: Object.freeze({
    ucpTool: "get_intel",
    description: GET_INTEL_DESCRIPTION,
    inputSchema: {
      type: "object",
      required: ["meta", "insights"],
      additionalProperties: false,
      properties: {
        meta: metaSchema({ idempotency: false }),
        insights: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "The Pivota product id (from search_catalog / get_product)." },
          },
        },
      },
    },
    map(args) {
      const code = INSIGHTS_REFUSAL_CODE;
      const insights = readInsightsEnvelope(args, code, "get_intel", ["id"]);
      return { product_id: insights.id };
    },
  }),
});

/** canonical op id -> the UCP `tools/list` inputSchema. */
export const UCP_INPUT_SCHEMAS = Object.freeze(
  Object.fromEntries(Object.entries(SPECS).map(([id, spec]) => [id, Object.freeze(spec.inputSchema)])),
);

/**
 * The UCP `tools/list` inputSchemas for THIS request's env — THREE memoized variants, read per call like the
 * lane's own dials:
 *   - Reap lane OFF: exactly `UCP_INPUT_SCHEMAS` (the same object).
 *   - lane ON: create_checkout's `checkout` also advertises `reap` (the expected seller).
 *   - offer codes ARMED (`reapOfferCodesEnabled`, which implies the lane): also `discounts` on create/update.
 */
function variantInputSchemas({ seller, codes, discounts = DISCOUNTS_SCHEMA }) {
  return Object.fromEntries(Object.entries(SPECS).map(([id, spec]) => {
    const extra = {};
    if (codes && (id === "create_checkout_session" || id === "update_checkout_session")) extra.discounts = discounts;
    if (seller && id === "create_checkout_session") extra.reap = REAP_EXPECTED_SELLER_SCHEMA;
    if (Object.keys(extra).length === 0) return [id, Object.freeze(spec.inputSchema)];
    const base = spec.inputSchema;
    return [id, Object.freeze({
      ...base,
      properties: {
        ...base.properties,
        checkout: {
          ...base.properties.checkout,
          properties: { ...base.properties.checkout.properties, ...extra },
        },
      },
    })];
  }));
}
const LANE_INPUT_SCHEMAS = Object.freeze(variantInputSchemas({ seller: true, codes: false }));
const ARMED_INPUT_SCHEMAS = Object.freeze(variantInputSchemas({ seller: true, codes: true }));
function variantDescriptions(sentences) {
  return Object.freeze(Object.fromEntries(Object.entries(SPECS).map(([id, spec]) => [
    id, id === "create_checkout_session" ? [spec.description, ...sentences].join(" ") : spec.description,
  ])));
}
const LANE_DESCRIPTIONS = variantDescriptions([CREATE_CHECKOUT_SELLER_SENTENCE]);
const ARMED_DESCRIPTIONS = variantDescriptions([CREATE_CHECKOUT_SELLER_SENTENCE, CREATE_CHECKOUT_OFFER_CODE_SENTENCE]);

// Storefront codes on (`storefrontDiscountCodesEnabled`): `discounts` is declared with the storefront description,
// beside whatever the Reap dials add. Three more memoized variants; with storefront codes off nothing below changes.
const STOREFRONT_CODES_INPUT_SCHEMAS = Object.freeze(variantInputSchemas({ seller: false, codes: true, discounts: STOREFRONT_DISCOUNTS_SCHEMA }));
const LANE_STOREFRONT_CODES_INPUT_SCHEMAS = Object.freeze(variantInputSchemas({ seller: true, codes: true, discounts: STOREFRONT_DISCOUNTS_SCHEMA }));
const ARMED_STOREFRONT_CODES_INPUT_SCHEMAS = Object.freeze(variantInputSchemas({ seller: true, codes: true, discounts: BOTH_DISCOUNTS_SCHEMA }));
const STOREFRONT_CODES_DESCRIPTIONS = variantDescriptions([CREATE_CHECKOUT_STOREFRONT_CODE_SENTENCE]);
const LANE_STOREFRONT_CODES_DESCRIPTIONS = variantDescriptions([CREATE_CHECKOUT_SELLER_SENTENCE, CREATE_CHECKOUT_STOREFRONT_CODE_SENTENCE]);
const ARMED_STOREFRONT_CODES_DESCRIPTIONS = variantDescriptions([CREATE_CHECKOUT_SELLER_SENTENCE, CREATE_CHECKOUT_OFFER_CODE_SENTENCE, CREATE_CHECKOUT_STOREFRONT_CODE_SENTENCE]);

export function ucpInputSchemasFor(env = process.env) {
  if (storefrontDiscountCodesEnabled(env)) {
    if (reapOfferCodesEnabled(env)) return ARMED_STOREFRONT_CODES_INPUT_SCHEMAS;
    return reapAgenticCreateEnabled(env) ? LANE_STOREFRONT_CODES_INPUT_SCHEMAS : STOREFRONT_CODES_INPUT_SCHEMAS;
  }
  if (reapOfferCodesEnabled(env)) return ARMED_INPUT_SCHEMAS;
  return reapAgenticCreateEnabled(env) ? LANE_INPUT_SCHEMAS : UCP_INPUT_SCHEMAS;
}
export function ucpToolDescriptionsFor(env = process.env) {
  if (storefrontDiscountCodesEnabled(env)) {
    if (reapOfferCodesEnabled(env)) return ARMED_STOREFRONT_CODES_DESCRIPTIONS;
    return reapAgenticCreateEnabled(env) ? LANE_STOREFRONT_CODES_DESCRIPTIONS : STOREFRONT_CODES_DESCRIPTIONS;
  }
  if (reapOfferCodesEnabled(env)) return ARMED_DESCRIPTIONS;
  return reapAgenticCreateEnabled(env) ? LANE_DESCRIPTIONS : UCP_TOOL_DESCRIPTIONS;
}

// get_product as `tools/list` publishes it under UCP_GET_PRODUCT_FORWARD_MARKET (the Reap dials never touch it,
// so one variant serves every one of theirs): `catalog.context` declares the member the mapper reads.
const GET_PRODUCT_BASE_CATALOG = SPECS.get_product.inputSchema.properties.catalog;
export const UCP_GET_PRODUCT_MARKET_INPUT_SCHEMA = Object.freeze({
  ...SPECS.get_product.inputSchema,
  properties: {
    ...SPECS.get_product.inputSchema.properties,
    catalog: {
      ...GET_PRODUCT_BASE_CATALOG,
      properties: {
        ...GET_PRODUCT_BASE_CATALOG.properties,
        context: {
          type: "object",
          additionalProperties: true,
          description: "Buyer context. `address_country` selects the buyer market the price and stock may be read live for. Other members are accepted and NOT read.",
          properties: {
            address_country: { type: "string", description: "Buyer market, ISO 3166-1 alpha-2. Read; never inferred." },
          },
        },
      },
    },
  },
});
export const UCP_GET_PRODUCT_MARKET_DESCRIPTION = [GET_PRODUCT_DESCRIPTION, GET_PRODUCT_MARKET_SENTENCE].join(" ");

/** canonical op id -> the UCP-dialect tool description (the NATIVE one names fields UCP does not have). */
export const UCP_TOOL_DESCRIPTIONS = Object.freeze(
  Object.fromEntries(Object.entries(SPECS).map(([id, spec]) => [id, spec.description])),
);

/** The canonical op ids this adapter can translate — exported so the surface can fail loudly on a gap. */
export const UCP_MAPPED_OPERATION_IDS = Object.freeze(Object.keys(SPECS));

/**
 * Translate UCP wire arguments into the Pivota-NATIVE tool arguments for a canonical operation.
 *
 * @param {{id:string, ucpTool?:string}} op  the canonical operation (from canonicalContract)
 * @param {object} ucpArgs                   `params.arguments` exactly as the platform sent them
 * @returns {object}                         native tool args for commerceToolSurface's `toParams`
 * @throws {PivotaCommerceError}             a curated, field-naming refusal on any wire-shape violation
 */
export function ucpToNativeToolArgs(op, ucpArgs, env = process.env) {
  const spec = op && SPECS[op.id];
  if (!spec) {
    // A UCP-dialect operation with no argument mapping would otherwise be published with a native schema and
    // fail at the executor — the exact defect this module closes. Fail loudly at the door instead.
    throw new Error(`ucpArgumentAdapter: no UCP argument mapping for canonical operation "${op?.id}"`);
  }
  return spec.map(ucpArgs, env);
}


// Pivota vendor recovery tool: accepts the ORIGINAL create fields while their
// purchase features are paused. This validator never changes any live flag.
export const UCP_REAP_RECOVER_INPUT_SCHEMA = ARMED_INPUT_SCHEMAS.create_checkout_session;
export function ucpRecoverToNativeToolArgs(args, env = process.env) {
  const code = CHECKOUT_REFUSAL_CODE;
  requireArgsObject(args, code);
  rejectUnknown(args, ["meta", "checkout"], "arguments", code);
  const meta = requireMeta(args, code);
  const idempotency_key = requireIdempotencyKey(meta, code);
  const checkout = requireCheckoutObject(args, "create_checkout", env, { recovery: true });
  return { idempotency_key, quote: mapQuote(checkout, { update: false }) };
}


// A vendor continuation, not a replacement create. The nested create envelope
// and original key are validated unchanged, including while offer flags pause.
export const UCP_REAP_RESUME_INPUT_SCHEMA = Object.freeze({
  ...UCP_REAP_RECOVER_INPUT_SCHEMA,
  properties: {
    ...UCP_REAP_RECOVER_INPUT_SCHEMA.properties,
    checkout_id: { type: "string", minLength: 1, maxLength: REAP_CHECKOUT_ID_MAX_CHARS, description: "The exact opaque payment-partner checkout ID returned for this original create attempt." },
  },
  required: [...UCP_REAP_RECOVER_INPUT_SCHEMA.required, "checkout_id"],
});
export function ucpResumeToNativeToolArgs(args, env = process.env) {
  const code = CHECKOUT_REFUSAL_CODE;
  requireArgsObject(args, code);
  rejectUnknown(args, ["meta", "checkout", "checkout_id"], "arguments", code);
  if (typeof args.checkout_id !== "string" || !args.checkout_id.length || args.checkout_id.length > REAP_CHECKOUT_ID_MAX_CHARS) {
    throw new PivotaCommerceError(code, { reason: "ucp_reap_resume_checkout_id_invalid" });
  }
  return ucpRecoverToNativeToolArgs({ meta: args.meta, checkout: args.checkout }, env);
}
