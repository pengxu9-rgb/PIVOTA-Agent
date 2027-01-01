import retailPrivacy from "../../src/services/retailInputPrivacy.js";
// The MCP commerce tool surface — the UCP-aligned set of tools (capabilities ↔ MCP tools 1:1) that an
// agent (Gemini/UCP, or Claude over MCP) calls to discover, quote, and CHECKOUT against Pivota. Every tool
// routes through the ONE canonical executor → kernel, so the safety invariants (quote-first, amount-from-
// quote, host-minted confirmation, idempotency, single-use, charge-once, ownership/T7, cross-user isolation)
// are enforced once and never re-implemented at the adapter.
//
// SECURITY MODEL (the adapter boundary's job):
//   - Identity (user_ref / acp_session_id / agent_id) is taken from the SERVER-VERIFIED session context
//     ONLY, never from the model's tool arguments. An identity field a model puts in the args is REFUSED by
//     the declared-schema guard wherever the schema is strict (no schema declares one), and in the few
//     free-form envelopes (constraints, payment_authorization) it is still never copied into params.
//   - A user-scoped tool with no verified buyer is refused (USER_AUTH_REQUIRED) before the executor runs.
//   - payment_authorization IS a tool argument (the delegated token / mandate the agent obtained), but it is
//     VERIFIED inside the executor (verifyPaymentAuthorization) — never trusted blindly.
//   - Results are sanitized: tokens / ap2_state / client secrets / PANs are scrubbed, while the data the
//     agent legitimately needs (status, requires_action redirect/qr/instructions, ids, amounts) is preserved.

import {
  guestBrowserGatewayOn, linkRail, PREPARE_PURCHASE, prepareTool, linkProblems, marketProblemsDetail, preparePurchase, usesProductLink,
  withHostedShipping, withProductLinks,
} from "./purchaseLink.js";
import { recentOrdersTool, listRecentOrders } from "./recentOrdersTool.js";
import { readEnabled, readTool, READ_PRODUCT, readStorefrontProduct } from "./storefrontRead.js";
import { ToolValidationError, marketNotSupportedError, marketNotSupportedWire, purchaseRefusalWire } from "./toolValidationError.js";
import externalSeedLane from "../../src/services/externalSeedLane.js";
import literalBeautyEvidence from "../../src/services/literalBeautyEvidence.js";
import { carryPrimaryDecision } from "./catalogPrimaryDecision.js";
import discovery from "../../src/services/catalogDiscovery.js";
import { CANONICAL_OPERATIONS, canonicalOp, UCP_DIALECT_OPERATIONS } from "../../safety-kernel/src/protocol/canonicalContract.js";
import { PivotaCommerceError, IDEMPOTENCY_CONFLICT_ANSWERS, KERNEL_ANSWERED_REFUSALS, KERNEL_ANSWERED_AFTER_ORDER, KERNEL_NO_ANSWER_AFTER_ORDER, kernelOutcomeUnknownOf } from "../../safety-kernel/src/errors.js";
import { sanitizeResult } from "../../safety-kernel/src/protocol/resultSanitizer.js";
import afterSalesAnswer from "../../safety-kernel/src/protocol/afterSalesAnswer.cjs";
import agenpasView from "../../src/agenpas/view.js";
import mcpPlatformPolicy from "../../src/services/mcpPlatformPolicy.js";
import agenpasCards from "../../src/agenpas/cards.js";
// The SHARED buyer/address/item intake — the SAME module the ACP REST door uses. See the BUYER INTAKE note
// below the params mapping for what it fixes here and why it is imported rather than reimplemented.
// (buyerIntake.js is jose-free by construction, so this import keeps mcp-server jose-free too.)
import {
  assertIdempotencyKeyAcceptable,
  assertLineQuantitiesWithinMaximum,
  assertNoDuplicateLines,
  attestedBuyerFromClaims,
  createDefaultVariantResolver,
  IDEMPOTENCY_KEY_LENGTH_SENTENCE,
  IDEMPOTENCY_KEY_MIN_LENGTH,
  MAX_LINE_QUANTITY,
  DUPLICATE_LINES_SENTENCE,
  normalizeCartItems,
  pickCompleteAddress,
  resolveBuyerEmail,
  resolveBuyerName,
  surfaceableIntakeRefusal,
} from "../../safety-kernel/src/protocol/buyerIntake.js";
import orderTracking from "../../src/services/orderTracking.js";
import { deriveUserRef } from "../auth/userRef.js";
import {
  CREATE_PRODUCT_SELECTION, OPEN_IN_BROWSER_SENTENCE, PRODUCT_SELECTION_TOOL, createProductSelection, productSelectionTool, productSelectionToolEnabled, withBuyerUrl,
} from "./productSelectionTool.js";
import { ADD_DELIVERY_DETAILS, ADD_DELIVERY_DETAILS_TOOL, addDeliveryDetails, checkedDeliveryDetails, deliveryDetailsRefusalWire } from "./deliveryDetailsTool.js";
import { BASKET_TOOL, CREATE_BASKET, basketToolEnabled, createBasket, withBasketUrl } from "./basketTool.js";
import { createPublicReadCache, stableStringify } from "./publicReadCache.js";
// The UCP wire-shape translation (step 3). It owns the UCP `tools/list` schemas AND the `tools/call` argument
// mapping in one table, so what the dialect advertises is what it accepts.
import { shapeUcpResult, shapeUcpProduct } from "./ucpResponseShaper.js";
import { merchantCheckoutQuoteDoorOpen } from "./merchantCheckoutQuote.js";
import { createMerchantQuoteTool, MERCHANT_QUOTE_TOOL, merchantQuoteToolDefinition } from "./merchantCheckoutQuoteTool.js";
import { MERCHANT_QUOTE_RATE_LIMITED } from "./merchantCheckoutQuoteRateLimit.js";
import { recordKey, openCheckoutId, partnerPrincipalOf } from "./storefrontCartIdempotency.js";
import { storeCartIdempotencyKey, tryEscalateUcpCheckout, refuseUnservedStorefrontCheckout, assertChosenVariantsBelong, storefrontDiscountCodesEnabled } from "./ucpCheckoutEscalation.js";
// The native door's route to the same storefront path (AGENT_CHECKOUT_MCP_STOREFRONT_ESCALATION_ENABLED, default off).
import { kernelQuoteMarketParams, storefrontCartInputSchema, storefrontMarketProblem, tryNativeStorefrontCart } from "./mcpStorefrontCart.js";
import {
  assertExpectedSeller,
  partnerFacingCode,
  prepareReapCheckout,
  DISCOUNT_CODE_PATH,
  REAP_CHECKOUT_ID_PREFIX,
  reapAgenticCreateEnabled,
  reapAgenticLaneEnabled,
  reapOfferCode,
  reapOfferCodesEnabled,
  tryReapAgenticCheckout,
} from "./ucpReapAgenticLane.js";
import {
  UCP_INPUT_SCHEMAS,
  UCP_TOOL_DESCRIPTIONS,
  ucpInputSchemasFor,
  ucpToolDescriptionsFor,
  ucpToNativeToolArgs,
  ucpIdempotencyKeyAsSent,
  ucpRecoverToNativeToolArgs,
  ucpResumeToNativeToolArgs,
  UCP_REAP_RECOVER_INPUT_SCHEMA,
  UCP_REAP_RESUME_INPUT_SCHEMA,
  UCP_GET_PRODUCT_MARKET_INPUT_SCHEMA,
  UCP_GET_PRODUCT_MARKET_DESCRIPTION,
  ucpGetProductForwardMarketEnabled,
  ucpNamesUnforwardedMarket,
} from "./ucpArgumentAdapter.js";
import { findUndeclaredArguments, declaredPropertyPathsByName } from "./inputSchemaGuard.js";
import {
  AGENT_PURCHASE_ORDER_READ_FLAG,
  START_PURCHASE_TOOL,
  orchestratedPurchaseToolEnabled,
  AGENT_PURCHASE_LINK_HOSTED_SHIPPING_FLAG,
  productLinkPurchaseEnabled,
  purchaseFlagOn,
  startOrchestratedPurchase,
  listedArguments,
  startPurchaseArgumentProblems,
  withoutUnusedContact,
  startPurchaseToolDefinition,
  withUnlistedArguments,
  receivedArguments,
} from "./orchestratedPurchaseTool.js";
import queryLengthLimit from "../../src/findProductsMulti/queryLengthLimit.js";
import { cacheHitField, describeUpstreamEnvelope, noteToolCall } from "./toolCallOutcome.js";
import priceVerificationFacts from "../../src/observability/priceVerificationFacts.js";
// THE NO-MARKET RULE (decision D-10): one shared helper, CommonJS so the gateway's own routes read the same one.
import requestMarket from "../../src/services/requestMarket.js";
import listPriceTiers from "../../src/services/listPriceTiers.js";
import recallProjection from "../../src/services/recallProjection.js";
import recommendIngredientExclusionFlag from "../../src/agentSignals/recommendIngredientExclusionFlag.js";
// P5: get_offers names a product by gtin / product_url / product while GET_OFFERS_PARTNER_INPUT=on (read per call).
import offersPartnerAccess from "../../src/services/offersPartnerAccess.js";
import getOffersPartnerInput from "../../src/agentSignals/getOffersPartnerInput.js";

// THE LIST PRICE TIERS AT THIS DOOR (src/services/listPriceTiers.js; LIST_ROW_PRICE_AS_OF / PRICE_STALENESS_DEMOTE,
// both default off: a value with no tier token and no label passes through as the same object).
//   - A REPLAY IS NEVER LIVE. The read cache below replays a whole search answer for up to its stale window;
//     a row the answer called `live` that was read before this call started is served as `cache`, its
//     price_as_of (the original read time) kept. A fresh answer's live rows were read during this call.
//   - THE DEMOTE RUNS WHERE THE LABEL IS SERVED. The gateway labels the rows of a search this door asked for
//     but does not reorder them (`price_staleness.reordered: false`): the answer is shared with /ucp/mcp, whose
//     shaper drops the label. The native /mcp dialect serves the label, so it reorders its own answer here.
function doorListPriceTiers(opId, value, dialect, callStartedAtMs) {
  // Both list flags off: nothing here runs, whatever an upstream answer carries.
  if (!listPriceTiers.listPriceTiersActive()) return value;
  if (opId !== "search_catalog" || !isPlainObject(value) || !Array.isArray(value.products)) return value;
  let products = listPriceTiers.relabelReplayedRows(value.products, { liveFromMs: callStartedAtMs - listPriceTiers.LIVE_SLACK_MS });
  let metadata = value.metadata;
  const ps = isPlainObject(metadata) && isPlainObject(metadata.price_staleness) ? metadata.price_staleness : null;
  if (dialect === TOOL_DIALECTS.mcp && ps && ps.mode === "on" && ps.reordered === false) {
    products = listPriceTiers.orderByStalenessLabel(products, { answerGuard: ps.answer_guard === true });
    metadata = { ...metadata, price_staleness: { ...ps, reordered: true } };
  }
  if (products === value.products && metadata === value.metadata) return value;
  return {
    ...value,
    products,
    ...(Array.isArray(value.results) && value.results === value.products ? { results: products } : {}),
    metadata,
  };
}

// THE PRICE FACTS OF WHAT THIS DOOR SERVES (gateway price_verification_served line; null unless
// PRICE_VERIFICATION_LOG). /mcp serves the native value, so every native row counts. The UCP dialect publishes a
// search row only when shapeUcpProduct keeps it (an id, an ISO-currency price, no live quote required), so only
// those rows count there; a get_product it cannot publish is a tool error and writes no line. Reads `value` and
// never writes it: the same object is shaped and returned (or is a cache entry). Never throws.
function servedPriceFacts(toolId, value, dialect) {
  try {
    if (!priceVerificationFacts.priceVerificationLogEnabled()) return null;
    if (dialect === TOOL_DIALECTS.ucp && toolId === "search_catalog" && isPlainObject(value)) {
      const rows = (Array.isArray(value.products) ? value.products : []).filter((row) => shapeUcpProduct(row).product);
      return priceVerificationFacts.priceFactsOf(toolId, { ...value, products: rows });
    }
    return priceVerificationFacts.priceFactsOf(toolId, value);
  } catch {
    return null;
  }
}

export class UnknownToolError extends Error {
  constructor(name) {
    super(`Unknown Pivota commerce tool "${name}".`);
    this.name = "UnknownToolError";
    this.code = "UNKNOWN_TOOL";
  }
}

export class IdentityRequiredError extends Error {
  constructor(message = "A verified buyer (sign-in) is required for this operation.") {
    super(message);
    this.name = "IdentityRequiredError";
    this.code = "USER_AUTH_REQUIRED";
  }
}

// The gateway sets identity_source after verifying OAuth. Buyer sign-in alone cannot
// supply a missing purchase partner. Keep the same refusal code and all three gates.
function requireLinkPurchaseIdentity(ctx, sessionContext) {
  if (!ctx.agent_id && sessionContext?.identity_source === "mcp_oauth") {
    throw new IdentityRequiredError(
      "This OAuth connection has no verified purchase partner. Ask the connector operator to configure purchase access. Never send credentials in chat.",
    );
  }
  if (!ctx.user_ref || !ctx.acp_session_id || !ctx.agent_id) throw new IdentityRequiredError();
}

// The argument refusal lives in its own module so the purchase tools can raise it too (toolValidationError.js).
export { ToolValidationError };

/**
 * A purchase tool's argument problems as ONE refusal. When EVERY problem is a well-formed country, market or
 * currency the purchase lane does not serve (purchaseLink.js `linkProblems`), MARKET_NOT_SUPPORTED with its data;
 * when any problem is missing or malformed, INVALID_ARGUMENTS listing them all, as before: a missing or badly
 * formed field never changes the code.
 */
function argumentProblemsError(tool, problems, hosted = false) {
  const listed = `${tool}: ${problems.map(({ field, message }) => `${field} ${message}`).join("; ")}.`;
  const market = marketNotSupportedError(marketProblemsDetail(problems, hosted));
  return market || new ToolValidationError(listed);
}

// Only kernel-backed operations belong on this surface. The 'external' ops (start_identity_linking,
// exchange_payment_token) are edge concerns: identity linking is the OAuth flow (auth/), and the payment
// token/mandate is verified at complete time — neither is routed through the executor's kernel path.
const COMMERCE_OPERATIONS = CANONICAL_OPERATIONS.filter((op) => op.kernel !== "external");
const OP_BY_MCP = Object.freeze(Object.fromEntries(COMMERCE_OPERATIONS.map((op) => [op.mcp, op])));

// --- protocol dialects -------------------------------------------------------------------------------------
//
// The SAME tool surface, addressed by two vocabularies. A UCP platform sends the spec's flat tool names
// (`create_checkout`), Pivota's own MCP clients send ours (`create_checkout_session`); both resolve to the
// same canonical operation and therefore the same executor, kernel and money path. This is a NAMING layer on
// purpose — a second door with its own handlers is exactly the per-ecosystem fork the canonical contract
// exists to prevent (and would fork the safety invariants with it).
//
// The UCP dialect exposes only operations with an EVIDENCED spec name (canonicalContract UCP_TOOL_EVIDENCE);
// everything else is absent from that dialect rather than guessed at.
export const TOOL_DIALECTS = Object.freeze({ mcp: "mcp", ucp: "ucp" });

const UCP_COMMERCE_OPERATIONS = UCP_DIALECT_OPERATIONS.filter((op) => op.kernel !== "external");
const OP_BY_UCP_TOOL = Object.freeze(Object.fromEntries(UCP_COMMERCE_OPERATIONS.map((op) => [op.ucpTool, op])));

// A typo'd dialect must NOT quietly resolve to the MCP vocabulary: that would make a "UCP" door accept
// Pivota-native names (review finding on #1962).
function normalizeDialect(dialect) {
  if (dialect === undefined || dialect === null || dialect === TOOL_DIALECTS.mcp) return TOOL_DIALECTS.mcp;
  if (dialect === TOOL_DIALECTS.ucp) return TOOL_DIALECTS.ucp;
  throw new Error(`unknown tool dialect: ${String(dialect)}`);
}

function opIndexFor(dialect) {
  return normalizeDialect(dialect) === TOOL_DIALECTS.ucp ? OP_BY_UCP_TOOL : OP_BY_MCP;
}

// Which body field each dialect accepts a buyer email in. Threaded into the shared intake so its refusal names
// a field the CALLER can actually send: buyerIntake's own note records that a message naming a field the door
// strips makes a model retry the identical call and be refused identically.
const EMAIL_BODY_FIELDS = Object.freeze({
  [TOOL_DIALECTS.mcp]: Object.freeze(["quote.customer_email"]),
  [TOOL_DIALECTS.ucp]: Object.freeze(["checkout.buyer.email"]),
});

// --- result cache (search_catalog ONLY) -------------------------------------------------------------------
//
// Cold search costs seconds and the commerce lane had no cache at all, so a repeated identical query paid
// full price every time (measured on prod 2026-08-05: an identical repeat still cost 21.2s).
//
// SHARING RESULTS ACROSS CALLERS IS ONLY SAFE BECAUSE search_catalog IS CALLER-INDEPENDENT END TO END.
// Each leg was verified in the code, not assumed:
//   1. params are built by ALLOWLIST (toParams) from tool args alone — no identity field can enter;
//   2. canonicalExecutor's `search_catalog` case calls read(), and read() is `upstream(op, payload)` — the
//      ctx carrying user_ref / acp_session_id / agent_id is DROPPED, never forwarded;
//   3. the upstream request forces the INTERNAL api key (forceInternalFallback, forwardAgentUserJwt:false),
//      AND suppresses X-Buyer-Ref on exactly these cached read lanes (forwardBuyerRef, keyed on
//      COMMERCE_CACHED_READ_OPS in src/server.js). That header is attached to every other upstream call and
//      is the one caller-derived byte that would otherwise leave the process — including on the
//      merchant-scoped find_products lane, which reaches the Python backend where we cannot audit what it
//      does with it. Suppressed, "the upstream sees one identity" is true BY CONSTRUCTION, not by trusting
//      a backend we cannot read;
//   4. the response carries no user, buyer, session or account field.
// THEREFORE each search configuration shares entries by ALLOWLISTED params alone (see the note at the
// getOrCompute call for why). Adding user_ref/agent_id would shred the hit rate for zero
// safety gain. If any of the four legs ever changes — most plausibly (2), by threading ctx through read() —
// this cache MUST be re-scoped or removed.
//
// The guard is a test, not this comment: commerceReadCache asserts that two different verified sessions
// produce byte-identical upstream invocations, recording EVERY argument the upstream receives. Both parts
// of that sentence were learned the hard way — a draft recorded at a stubbed executor (which stubs out legs
// 2 and 3 entirely), and its replacement recorded only (op, payload), which let a leak through the third
// `headers` argument land green.
//
// DELIBERATELY search_catalog ALONE. get_alternatives / get_offers / get_intel DO receive ctx in the
// executor (localReads take (params, ctx)), so they are not covered by the argument above and are not
// cached until each has its own analysis.
const CACHEABLE_TOOLS = Object.freeze(["search_catalog"]);

// Keep the original key with both switches off. Native and public caches
// must not replay a different routing mode or a listing URL after rollback.
function readCacheKey(opId, params) {
  let prefix = opId;
  if (opId === "search_catalog") {
    if (discovery.generalCatalogEnabled()) prefix += ":general";
    if (discovery.publicSeedLookupEnabled()) prefix += ":lookup";
  }
  return `${prefix}:${stableStringify(params ?? {})}`;
}

function envValue(name) {
  return (typeof process !== "undefined" && process.env && process.env[name]) || "";
}

// get_offers `variant_id` (one seller listing's option -> that variant's own offer and cart) rests on the
// backend stating which variant an offer sells (`source.variant_match`, pivota-backend #2622). Off until that
// backend is live: the argument is then neither declared, described nor forwarded. Read once at load.
const GET_OFFERS_VARIANT_ID = /^(1|true|yes|on|enabled)$/i.test(envValue("GET_OFFERS_VARIANT_ID").trim());

// The UCP live reads (src/services/ucpLiveOfferRead; off | shadow | enforce, as its readMode parses them).
// With a read off, the tool surface is exactly what it was without it. get_product's `market` is
// declared while UCP_LIVE_PRODUCT_READ is on at all (shadow needs a declared market to measure anything,
// ADR-026); get_offers names `live_read` only under UCP_LIVE_OFFER_READ=enforce, the one mode that can
// put it on an offer. Read once at load.
function liveReadMode(name) {
  const v = envValue(name).trim().toLowerCase();
  return v === "shadow" || v === "enforce" ? v : "off";
}
const UCP_LIVE_PRODUCT_READ_ON = liveReadMode("UCP_LIVE_PRODUCT_READ") !== "off";
const UCP_LIVE_OFFER_READ_ENFORCED = liveReadMode("UCP_LIVE_OFFER_READ") === "enforce";
// get_product's description while `market` is declared (verified-price design, section 4: a stored price is
// for discovery; get_offers asks the merchant).
const GET_PRODUCT_MARKET_SENTENCES =
  " Send `market` (the buyer's country, ISO 3166-1 alpha-2) whenever you know it: without it the product is answered for a US buyer, and the answer says so in `market_assumed`." +
  " A stored price is for discovery only: before quoting a final price to a buyer, call get_offers for the product and market and quote only an offer whose `merchant_price_verified` is true.";

function positiveIntEnv(name, fallback) {
  const n = Number(envValue(name));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function commerceCacheEnabled() {
  const raw = String(envValue("COMMERCE_READ_CACHE_ENABLED")).trim().toLowerCase();
  if (raw === "") return true; // default ON, mirroring the public read tier
  return !["0", "false", "off", "no"].includes(raw);
}

// A thrown error is not the only answer worth NOT keeping. The upstream returns its body unthrown whenever
// `ok !== true`, and the search lane can answer HTTP-200 with a degraded envelope and an empty list — so
// without this a transient degradation is pinned for the full TTL and replayed to every later caller. A
// legitimately empty result (a real search that matched nothing) is still cached: absence of an error, not
// presence of products, is the test.
function isCacheableSearchResult(value) {
  if (!isPlainObject(value)) return false;
  if (value.ok === false) return false;
  if (value.success === false || discovery.seedStatus(value.metadata)) return false;
  if (value.error !== undefined && value.error !== null) return false;
  if (typeof value.status === "string" && value.status.toLowerCase() === "error") return false;
  return true;
}

// Cached values are handed to every later caller, so they must not be a shared mutable object: one consumer
// editing a product row in place would serve the edit to everyone else for the rest of the TTL. Nothing
// downstream mutates today — the commerce path stringifies, the public tier rebuilds with spreads — but the
// public tier is exactly where post-processing accretes, and its sourcing filter reads fields the projector
// later strips. Cloning on read costs a few ms against a search measured in seconds.
function cloneCachedValue(value, onCloneFailure) {
  if (value === null || typeof value !== "object") return value;
  try {
    return literalBeautyEvidence.copy(value, structuredClone(value));
  } catch (err) {
    // Non-cloneable values are not something this cache should be holding, but degrade to the shared
    // reference rather than failing a caller's search. Logged because silently degrading here removes the
    // isolation above with no other signal that it is gone.
    if (onCloneFailure) onCloneFailure(err);
    return value;
  }
}

// AgenPas (docs/agenpas.md): appended to these two descriptions ONLY while links are minted. The lifetime is the
// configured one (AGENPAS_LINK_TTL_SECONDS, at most 30 minutes), never a number written here.
const minutesText = (minutes) => {
  const n = Number.isSafeInteger(minutes) && minutes > 0 ? minutes : 30;
  return `${n} minute${n === 1 ? "" : "s"}`;
};
export function agenpasStartPurchaseSentence(minutes) {
  return `When \`agenpas_url\` is present, give it to the buyer verbatim: it is their own page to add a card, approve and follow this purchase, and it works for ${minutesText(minutes)}. ${OPEN_IN_BROWSER_SENTENCE}`;
}
export function agenpasGetOrderSentence(minutes) {
  return `For a purchase on Pivota's payment partner the answer may carry a fresh \`agenpas_url\` (the buyer's own page for it, valid ${minutesText(minutes)}): give the buyer the newest one if their link has expired.`;
}
// AgenPas consent (docs/agenpas.md, "Terms and privacy consent"): one more sentence on start_purchase and get_order, ONLY
// while AGENPAS_CONSENT_ENABLED is on and links are minted. Off, both descriptions are exactly as above.
export const AGENPAS_CONSENT_SENTENCE = "When `next_action.consent_required` is true, the buyer first reads and accepts Pivota's Terms of Service and Privacy Policy on their AgenPaz page, which then opens the payment partner's page: give them `agenpas_url` (it is also `next_action.action_url`); there is no other link to that page. If the answer carries neither, the step is not available yet: poll again.";

// The delivery details from the chat (deliveryDetailsTool.js): one more sentence on start_purchase and get_order, ONLY while
// add_delivery_details is listed. Off, both descriptions are exactly as above.
export const AGENPAS_CHAT_DELIVERY_SENTENCE = mcpPlatformPolicy.CHAT_DELIVERY_SENTENCE;

// Native reads wrap the Reap detail and expose next_action. UCP consent reads carry the same detail alone.
function reapPreviewQuoteExpiryMs({ detail, next_action: action }) {
  // ONLY THE QUOTE'S OWN EXPIRY ESTABLISHES A LIVE QUOTE. Reap may omit it (its spec does not require `expiresAt`),
  // and then the backend's `approval_deadline`, and every step deadline built from it, is the hosted page's lifetime
  // (pivota-backend routes/agent_commerce_reap.py, approval_deadline): about 15 minutes, against a quote that fails
  // about 5 minutes in. So no quote expiry, no price.
  if (detail.reap_quote_expires_at == null) return NaN;
  const deadlines = [
    detail.reap_quote_expires_at,
    detail.approval_deadline,
    action?.kind === "approval" ? action.expires_at : null,
    detail.buyer_step?.kind === "approval" ? detail.buyer_step.expires_at : null,
    detail.hosted_url_expires_at,
  ].filter((value) => value != null);
  // The earliest wins. An unreadable deadline withholds the price even when another field names a future instant.
  return Math.min(...deadlines.map((value) => typeof value === "string" ? Date.parse(value) : NaN));
}

// Only the owner-scoped purchase read supplies public preview fields. The checkout projector validates the
// seller domain, quantity and currency, and distinguishes a seller quote from Pivota's approval allowance.
function agenpasMintInput(purchaseId, ctx, purchase, hostedStart) {
  const input = { purchaseId, agentId: ctx && ctx.agent_id, userRef: ctx && ctx.user_ref };
  // The preview is optional: a purchase it cannot be built from still gets its buyer link, with no preview.
  try {
    return previewMintInput(input, purchase, hostedStart);
  } catch {
    return input;
  }
}

function previewMintInput(input, purchase, hostedStart) {
  if (!purchase?.detail) return input;
  const view = agenpasView.projectPurchaseView(purchase, { purchaseId: input.purchaseId });
  if (!view.merchant_domain) return input;
  // The chat card's step: the screen this link opens on, as the page will draw it (cards.js).
  const preview = { merchant: view.merchant_domain, step: agenpasCards.cardStepForPurchase(purchase, { purchaseId: input.purchaseId, hostedStart }) };
  if (view.quantity !== null) preview.quantity = view.quantity;
  if (view.currency && view.state === "completed" && view.amounts.final_total_minor !== null) {
    Object.assign(preview, { totalMinor: view.amounts.final_total_minor, currency: view.currency });
  } else if (view.currency && view.state === "awaiting_buyer_authorization" && view.amounts.ceiling === "quote"
      && view.amounts.quoted_total_minor !== null) {
    const quoteExpiresAtMs = reapPreviewQuoteExpiryMs(purchase);
    if (quoteExpiresAtMs > Date.now()) {
      Object.assign(preview, { totalMinor: view.amounts.quoted_total_minor, currency: view.currency, quoteExpiresAtMs });
    }
  }
  return { ...input, preview };
}
// The UCP create_checkout description gains this ONLY while the Reap lane creates AND AgenPas serves the Reap rail
// (AGENPAS_CONSENT_ENABLED + AGENPAS_RAILS with reap + links minted). Off, tools/list is byte-identical.
export const AGENPAS_UCP_REAP_CONSENT_SENTENCE = "On the payment-partner route, while Pivota's consent step is on, a requires_escalation checkout's continue_url is the buyer's own Pivota page (AgenPaz): the buyer reads and accepts Pivota's Terms of Service and Privacy Policy there, and that page opens the payment partner's card or approval page. Send the buyer to continue_url as usual; expires_at is the earlier of the step's deadline and that link's.";

/** A next_action the backend's consent gate holds back: `consent_required: true` and no handoff URL of its own. */
function isConsentGatedAction(action) {
  return Boolean(action && typeof action === "object" && !Array.isArray(action) && action.consent_required === true
    && typeof action.action_url !== "string" && typeof action.url !== "string");
}

/** The steps the buyer takes ON the AgenPas page itself (no handoff URL of their own). */
const AGENPAS_PAGE_ACTION_KINDS = new Set(["card_choice", "wallet_sign_in", "pay_confirm"]);

/**
 * A next_action whose step is ON the AgenPas page itself, with no handoff URL of its own: the A2A rail's card choice
 * (pivota-backend docs/agent_purchases_routes.md, `kind: "card_choice"`): the worker waits for the buyer to confirm (or
 * add) the paying card before any token; and the Shop Pay rail's two steps (ADR-036 D1): `wallet_sign_in` (the buyer
 * signs in to Shop) and `pay_confirm` (the buyer confirms the store's total). The buyer's way there is THEIR AgenPas
 * link, as for a consent-gated step.
 */
function isAgenpasPageAction(action) {
  return Boolean(action && typeof action === "object" && !Array.isArray(action)
    && AGENPAS_PAGE_ACTION_KINDS.has(action.kind)
    && typeof action.action_url !== "string" && typeof action.url !== "string");
}

/** The minter says AGENPAS_CONSENT_ENABLED is on (a minter that cannot say: off). */
function consentOn(link) {
  try {
    return Boolean(link && typeof link.consentEnabled === "function" && link.consentEnabled() === true);
  } catch {
    return false;
  }
}

/** The earlier of an ISO instant and a unix-seconds instant, as ISO; whichever is readable when only one is. */
function earlierInstant(iso, unixSeconds) {
  const a = typeof iso === "string" ? Date.parse(iso) : NaN;
  const b = Number.isSafeInteger(unixSeconds) ? unixSeconds * 1000 : NaN;
  if (Number.isFinite(a) && Number.isFinite(b)) return new Date(Math.min(a, b)).toISOString();
  if (Number.isFinite(a)) return new Date(a).toISOString();
  if (Number.isFinite(b)) return new Date(b).toISOString();
  return iso;
}

/**
 * The door's half of the UCP consent swap (R3-5): the lane's captured AgenPas link goes ONLY onto the answer the lane
 * built for it, a requires_escalation checkout with no continue_url of its own (never onto a degraded or any other
 * answer of the same call). Anything else is returned as it is.
 */
export function withConsentContinueUrl(checkout, url) {
  const swap = typeof url === "string" && url !== "" && isPlainObject(checkout) && checkout.status === "requires_escalation"
    && checkout.continue_url === undefined;
  return swap ? withContinueUrl(checkout, url) : checkout;
}

/** The checkout with `continue_url` in its usual place (right after `status`), every other member as it was. */
function withContinueUrl(checkout, url) {
  if (!isPlainObject(checkout)) return checkout;
  const out = {};
  let placed = false;
  for (const [k, v] of Object.entries(checkout)) {
    if (k === "continue_url") continue;
    out[k] = v;
    if (k === "status") { out.continue_url = url; placed = true; }
  }
  if (!placed) out.continue_url = url;
  return out;
}

// Share the country refusal at the adapter boundary without passing
// private inputs to any search, cart or cache implementation.
export function invalidSearchMarket(market) {
  return new ToolValidationError(`search_catalog: ${storefrontMarketProblem(market)}`);
}

/**
 * Build the MCP commerce tool surface over an already-composed canonical executor.
 * @param {{ execute: (opId:string, params:object, ctx:object)=>Promise<any> }} executor
 * @param {{ log?: object, cache?: boolean, bypassReadCache?: () => boolean }} [opts] pass cache:false when the CALLER already caches this
 *   surface's results (the public read tier does). Two stacked caches would put the public tier's own
 *   documented kill switch behind this one and double the resident payload for no extra hit rate.
 * @returns {{ tools: Array<{name,description,inputSchema}>, callTool: Function, isCommerceTool: Function }}
 */
export function createCommerceToolSurface(executor, { log, cache: cacheOpt = true, bypassReadCache, sourceMerchantVariants, reapAgentic, merchantDoor, orchestratedPurchase, attributeSearchResult, storefrontHandoff, storefrontReferral, storefrontCartIdempotencyStore, storefrontCartPartner, merchantQuote } = {}) {
  if (!executor || typeof executor.execute !== "function") {
    throw new Error("createCommerceToolSurface requires a canonical executor with execute()");
  }

  const tools = listedCommerceToolDefinitions.map((tool) => ({ ...tool }));
  // The same list with recommend_products' ingredient exclusion wording, served only while that dial is on.
  const ingredientExclusionTools = tools.map(withRecommendIngredientExclusion);
  const previewMerchantQuote = createMerchantQuoteTool({ executor, ...merchantQuote });

  // Default-variant resolution over THIS surface's executor — the same canonical `get_product` read the ACP
  // door resolves through, built by the same factory. Nothing about the rule lives here.
  // `sourceMerchantVariants` (optional) lets the seed cohort resolve identity from the MERCHANT's own
  // storefront when our catalog publishes only restatements of the product id. It is threaded, not
  // defaulted: a door that passes nothing keeps today's behaviour exactly.
  const resolveDefaultVariants = createDefaultVariantResolver({ executor, sourceMerchantVariants });

  // Shorter-lived than the public tier's 10min/60min: these results carry prices and availability an agent
  // may act on. Search staleness cannot produce a wrong charge — the money path re-quotes against the
  // backend (preview_quote) rather than trusting a search row — but discovery should still turn over
  // faster here than on the anonymous read tier.
  const logger = log && typeof log.warn === "function" ? log : null;
  const ttlMs = positiveIntEnv("COMMERCE_READ_CACHE_TTL_MS", 5 * 60 * 1000);
  // A staleMs below ttlMs makes the stale-serve and expiry branches unreachable — a silent
  // misconfiguration rather than a loud one, so clamp it.
  const staleMs = Math.max(positiveIntEnv("COMMERCE_READ_CACHE_STALE_MS", 15 * 60 * 1000), ttlMs);
  const cache = cacheOpt !== false && commerceCacheEnabled()
    ? createPublicReadCache({
        ttlMs,
        staleMs,
        // 60, not the public tier's 300: these entries are FAT. The public tier caches slim projected
        // rows (~5KB); a commerce search result is the unprojected product list, measured at ~460KB on
        // prod (68 products, ingredient_intel alone about half of it). 300 of those would be ~150MB
        // resident for a cache, which is how a latency fix turns into an OOM. 60 covers the head of the
        // query distribution for ~28MB — one instance, because the public tier passes cache:false rather
        // than stacking a second copy of the same payloads.
        maxEntries: positiveIntEnv("COMMERCE_READ_CACHE_MAX", 60),
        onRevalidateError: () => {
          if (logger) {
            logger.warn(
              {},
              "commerce read cache revalidation failed (stale kept)",
            );
          }
        },
        // DOOR_CACHE_PRICE_FRESHNESS_CAP=on: an answer serving a merchant's price is kept only until that price is
        // 10 min old (priceVerificationFacts.capCachePolicyAtPriceAge). Off (default): exactly the shouldCache
        // policy this cache always had ({ ttlMs, staleMs } for a cacheable search result, else not stored).
        cachePolicy: (value) => {
          if (!isCacheableSearchResult(value)) return null;
          const base = { ttlMs, staleMs };
          if (!priceVerificationFacts.doorCachePriceFreshnessCapEnabled()) return base;
          // The invoke route's side channel first (the projection stripped the rows' internal price_source), then
          // whatever merchant answer the rows still name.
          const sideChannel = priceVerificationFacts.doorEarliestOf(value);
          return priceVerificationFacts.capCachePolicyAtPriceAge(
            base,
            sideChannel !== null ? sideChannel : priceVerificationFacts.earliestMerchantAnswerMs("search_catalog", value),
          );
        },
      })
    : null;

  /**
   * Execute a commerce tool call.
   * @param {string} toolName       the MCP tool name (== canonical op.mcp)
   * @param {object} toolArgs       model-supplied arguments (identity fields are ignored/stripped)
   * @param {object} sessionContext SERVER-VERIFIED identity context: { user_ref } or { claims }, plus an
   *                                optional verified acp_session_id / agent_id.
   * @returns {Promise<object>}     sanitized result; THROWS PivotaCommerceError / IdentityRequiredError /
   *                                UnknownToolError on failure (the MCP server formats these).
   */
  // A REFUSAL decided for an assumed US says so too (decision D-10): a read that named no market and is refused
  // carries `market_assumed` on its error, which toToolError publishes beside the code. `call.marketAssumed` is set
  // by callToolOnce as soon as it is decided. Errors only, and only the curated classes toToolError trusts.
  async function callTool(toolName, toolArgs = {}, sessionContext = {}, options = {}) {
    const call = { marketAssumed: false };
    try {
      return await callToolOnce(toolName, toolArgs, sessionContext, options, call);
    } catch (err) {
      if (call.marketAssumed && err && typeof err === "object" && SAFE_ERROR_CLASSES.some((C) => err instanceof C)) {
        Object.defineProperty(err, "marketAssumed", { value: true, enumerable: false, configurable: true });
      }
      throw err;
    }
  }

  async function callToolOnce(toolName, toolArgs, sessionContext, options, call) {
    // When this call started: a `live` row read before it is a replay (doorListPriceTiers).
    const callStartedAtMs = Date.now();
    // dialect defaults to MCP, so every existing caller is unchanged.
    const dialect = normalizeDialect(options.dialect);
    if (sessionContext?.url_purchase_pilot && toolName !== "get_order" &&
        (!hostedShippingListed() || !readEnabled(orchestratedPurchase?.createClient))) {
      throw new UnknownToolError(toolName);
    }
    if (toolName === MERCHANT_QUOTE_TOOL && merchantCheckoutQuoteDoorOpen()) {
      const ctx = buildContext(sessionContext);
      if (!ctx.user_ref || !ctx.acp_session_id) throw new IdentityRequiredError();
      return sanitizeResult(await previewMerchantQuote(toolArgs, ctx), { handoffAllowed: false });
    }
    if (toolName === recentOrdersTool.name) {
      if (dialect !== TOOL_DIALECTS.mcp || !recentOrdersEnabled()) throw new UnknownToolError(toolName);
      requireLinkPurchaseIdentity(buildContext(sessionContext), sessionContext);
      const page = await listRecentOrders(toolArgs, orchestratedPurchase.readClient);
      return sanitizeResult(page, { handoffAllowed: false });
    }
    if (dialect === TOOL_DIALECTS.mcp && toolName === READ_PRODUCT && readEnabled(orchestratedPurchase?.createClient)) {
      if (!isPlainObject(toolArgs)) throw new ToolValidationError("Tool arguments must be an object.");
      assertDeclaredArguments({ id: READ_PRODUCT, mcp: READ_PRODUCT }, toolArgs, readTool.inputSchema);
      requireLinkPurchaseIdentity(buildContext(sessionContext), sessionContext);
      return sanitizeResult(await readStorefrontProduct(toolArgs, orchestratedPurchase.createClient), { handoffAllowed: false });
    }
    if (dialect === TOOL_DIALECTS.mcp && toolName === PREPARE_PURCHASE && productLinksEnabled()) {
      if (!isPlainObject(toolArgs)) throw new ToolValidationError("Tool arguments must be an object.");
      const hosted = sessionContext?.hosted_purchase === true;
      assertDeclaredArguments({ id: PREPARE_PURCHASE, mcp: PREPARE_PURCHASE }, toolArgs, prepareTool(process.env, hosted).inputSchema);
      const problems = linkProblems(toolArgs, true, hosted);
      if (problems.length) throw argumentProblemsError(PREPARE_PURCHASE, problems, hosted);
      const ctx = buildContext(sessionContext);
      requireLinkPurchaseIdentity(ctx, sessionContext);
      return sanitizeResult(await preparePurchase(toolArgs, orchestratedPurchase.createClient, hosted), { handoffAllowed: false });
    }
    // `create_product_selection` (native MCP only; dark unless the picker is configured AND the product-link lane is
    // on, read per call). Off, the name is an unknown tool, exactly as before it existed.
    if (dialect === TOOL_DIALECTS.mcp && toolName === CREATE_PRODUCT_SELECTION && productSelectionEnabled()) {
      if (!isPlainObject(toolArgs)) throw new ToolValidationError("Tool arguments must be an object.");
      assertDeclaredArguments(
        { id: CREATE_PRODUCT_SELECTION, mcp: CREATE_PRODUCT_SELECTION }, toolArgs, PRODUCT_SELECTION_TOOL.inputSchema);
      const ctx = buildContext(sessionContext);
      if (!ctx.user_ref || !ctx.acp_session_id || !ctx.agent_id) throw new IdentityRequiredError();
      const out = sanitizeResult(
        await createProductSelection(toolArgs, ctx, orchestratedPurchase && orchestratedPurchase.createClient, {
          storeCheck: orchestratedPurchase && orchestratedPurchase.selectionStoreCheck,
        }), { handoffAllowed: false });
      return withBuyerUrl(out, ctx, { inApp: toolArgs.opens_in_app === true });
    }
    // `create_basket` (native MCP only; dark unless the basket dial is on, the picker configured AND the product-link
    // lane on, read per call). Off, the name is an unknown tool, exactly as before it existed.
    if (dialect === TOOL_DIALECTS.mcp && toolName === CREATE_BASKET && basketEnabled()) {
      if (!isPlainObject(toolArgs)) throw new ToolValidationError("Tool arguments must be an object.");
      assertDeclaredArguments({ id: CREATE_BASKET, mcp: CREATE_BASKET }, toolArgs, BASKET_TOOL.inputSchema);
      const ctx = buildContext(sessionContext);
      if (!ctx.user_ref || !ctx.acp_session_id || !ctx.agent_id) throw new IdentityRequiredError();
      const out = sanitizeResult(
        await createBasket(toolArgs, ctx, orchestratedPurchase && orchestratedPurchase.createClient),
        { handoffAllowed: false });
      return withBasketUrl(out, ctx, { inApp: toolArgs.opens_in_app === true });
    }
    // `start_purchase` (native MCP only; dark unless ORCHESTRATED_PURCHASE_TOOL_ENABLED, read per call). Off, the
    // name falls through to the op lookup below and is an unknown tool, exactly as before it existed.
    if (dialect === TOOL_DIALECTS.mcp && toolName === START_PURCHASE_TOOL && orchestratedPurchaseToolEnabled(process.env)) {
      return callStartPurchase(toolArgs, sessionContext);
    }
    // `add_delivery_details` (native MCP only; dark unless the buyer's page shows and can change them, read per call).
    if (dialect === TOOL_DIALECTS.mcp && toolName === ADD_DELIVERY_DETAILS && chatDeliveryEnabled()) {
      return callAddDeliveryDetails(toolArgs, sessionContext);
    }
    const op = (dialect === TOOL_DIALECTS.ucp ? OP_BY_UCP_TOOL : OP_BY_MCP)[toolName];
    if (!op) throw new UnknownToolError(toolName);

    // A permanently refused operation is answered here, before its arguments, its key and its buyer are looked at: no
    // correction to any of them makes it possible. The refusal is the executor's own.
    if (op.refusalOnly) return executor.execute(op.id);

    // tool args must be a plain object. Omitted (undefined) → empty; anything else non-object (null, string,
    // number, array) is a malformed call, rejected rather than silently treated as empty.
    if (toolArgs === undefined) toolArgs = {};
    if (!isPlainObject(toolArgs)) {
      throw new ToolValidationError("Tool arguments must be an object.");
    }

    if (op.id === "search_catalog" && typeof toolArgs.query === "string" &&
        toolArgs.query.trim().length > queryLengthLimit.resolveSearchQueryMaxChars()) {
      toParams(op, toolArgs); // Preserve the bounded query-length refusal, before privacy processing.
    }
    if (retailPrivacy.privateRetailArgs(op.id, toolArgs)) {
      // Preserve fixed, field-specific country refusals without echoing
      // the supplied value. No cache, executor or supplier work here.
      if (op.id === "search_catalog" && dialect === TOOL_DIALECTS.ucp) {
        ucpToNativeToolArgs(op, {
          meta: toolArgs.meta, catalog: retailPrivacy.projectCatalog(toolArgs.catalog),
        });
      } else if (op.id === "search_catalog" && toolArgs.market != null && typeof toolArgs.market !== "string") {
        throw invalidSearchMarket(toolArgs.market);
      }
      if (op.id === "recommend_products") {
        return { subject: { kind: "need", text: null }, signals: [], metadata: { reason: "private_input" } };
      }
      throw new ToolValidationError("Send only product details. Omit personal and itinerary information.");
    }

    // 0b) ENFORCE THE ADVERTISED SCHEMA — native dialect. Every tool's inputSchema declares
    //     `additionalProperties: false`, and until this line nothing read that declaration: `toParams` below
    //     is a filter, not a validator, so a misplaced argument was silently deleted. Live consequence
    //     (prod, 2026-08-25): `recommend_products {price_max: 40}` — the ceiling belongs INSIDE
    //     `constraints` — was accepted, the constraint vanished, and an over-budget item returned with empty
    //     warnings. A buyer-agent believing an unenforced budget is enforced is exactly the failure this
    //     surface exists to prevent, so an undeclared argument is a LOUD refusal naming the field (and,
    //     when the same name is declared deeper, where it belongs). Before the identity gate on purpose:
    //     a malformed call is malformed regardless of who sent it, and the schemas are public via tools/list
    //     so the refusal teaches nothing an anonymous caller could not already read.
    //     The UCP dialect is validated in its own mapper instead (`rejectUnknown` et al. in
    //     ucpArgumentAdapter.js) against the UCP wire schemas, with UCP-vocabulary refusals — running this
    //     guard on those args would misjudge them against a shape they never claimed to have.
    //     `storefrontCartDoor` is set by the `/mcp` door's own view only (mcpStorefrontCart.js), and only while its
    //     flag is on: a native checkout call may then take the storefront path (step 3a-n), and create's schema
    //     also declares `market`. The UCP projection never forwards the option, so no other door can set it.
    const storefrontCartDoor = dialect === TOOL_DIALECTS.mcp && options.storefrontCartDoor === true && op.capability === "checkout";
    if (dialect === TOOL_DIALECTS.mcp) {
      assertDeclaredArguments(
        op,
        toolArgs,
        storefrontCartDoor
          ? storefrontCartInputSchema(op.id, INPUT_SCHEMAS[op.id])
          : op.id === "get_offers" && getOffersPartnerInputOn()
            ? GET_OFFERS_PARTNER_INPUT_SCHEMA
            : undefined,
      );
      if (storefrontCartDoor && op.id === "create_checkout_session") {
        const problem = storefrontMarketProblem(toolArgs.market);
        if (problem) throw new ToolValidationError(`${op.mcp}: ${problem}`);
      }
      // Every market read's schema declares `market` a string (NON_STRING_MARKET_REFUSED_OPS). A SENT non-string
      // (false, 0, [], {}, true) is refused by name before anything is read, with the refusal this door gives a
      // checkout's unreadable market: a fixed text that never repeats the value. Before, search_catalog answered it
      // with an empty page, and get_product (which dropped it) and get_alternatives (which read it as its default)
      // answered it as an unlabelled US/USD page; get_offers keeps its own `market_invalid`, and /ucp/mcp refuses it
      // as ucp_country_string_required. Absent, null and blank still name no market (requestMarket.marketIsUnnamed):
      // assumed US, labelled. A string is passed on exactly as before.
      if (NON_STRING_MARKET_REFUSED_OPS.includes(op.id) && !requestMarket.marketIsUnnamed(toolArgs.market) && typeof toolArgs.market !== "string") {
        throw new ToolValidationError(`${op.mcp}: ${storefrontMarketProblem(toolArgs.market)}`);
      }
    }

    // 1) trusted identity from the verified session ONLY. Identity-derivation errors are swallowed for
    //    read-only ops (anonymous) and surface as USER_AUTH_REQUIRED for user-scoped ops below.
    const ctx = buildContext(sessionContext);
    // The ATTESTED buyer, read from the same verified claims — kept OUT of ctx on purpose: ctx is what the
    // executor receives, and widening it would change what every op sees for the sake of two.
    const attested = attestedBuyerFromSession(sessionContext);

    // 2) a user-scoped op needs BOTH a verified buyer AND a verified session id (the T7 quote↔order linkage
    //    the kernel binds). Refuse early — clean, non-leaky — rather than fabricating a weak session id.
    if (op.requiresUserRef && (!nonEmpty(ctx.user_ref) || !nonEmpty(ctx.acp_session_id))) {
      throw new IdentityRequiredError();
    }

    // 2b) DIALECT ARGUMENT TRANSLATION. A UCP platform sends the spec's wire shape
    //     (`{ meta, checkout: { line_items: [{ item: { id }, quantity }] } }`), which shares no field name
    //     with Pivota's native tool args. Translating here — before the allowlist — means everything
    //     downstream (allowlist, buyer intake, executor, kernel) is the SAME code the MCP door runs; the
    //     dialect difference ends at this line. See ucpArgumentAdapter.js for what maps and what deliberately
    //     does not.
    const recoverOnly = dialect === TOOL_DIALECTS.ucp && options.reapRecoverOnly === true;
    const prepareOnly = dialect === TOOL_DIALECTS.ucp && options.reapPrepareOnly === true;
    const resumeOnly = dialect === TOOL_DIALECTS.ucp && options.reapResumeOnly === true;
    if ((recoverOnly || resumeOnly) && (!nonEmpty(ctx.user_ref) || !nonEmpty(ctx.acp_session_id))) throw new IdentityRequiredError();
    const nativeArgs = resumeOnly ? ucpResumeToNativeToolArgs(toolArgs)
      : recoverOnly ? ucpRecoverToNativeToolArgs(toolArgs)
      : dialect === TOOL_DIALECTS.ucp ? ucpToNativeToolArgs(op, toolArgs) : toolArgs;

    // 3) build executor params by ALLOWLIST (only the fields this op defines). One move strips identity,
    //    extra money fields (e.g. a model-set refund amount), and prototype-polluting keys.
    //    The market a read is answered for is resolved here too (decision D-10, see marketAssumedFor): a UCP
    //    get_product whose `address_country` the mapper does not forward (UCP_GET_PRODUCT_FORWARD_MARKET off) NAMED
    //    a market, so it is not assumed for.
    const marketAssumed = marketAssumedFor(op, nativeArgs, {
      namedElsewhere: dialect === TOOL_DIALECTS.ucp && ucpNamesUnforwardedMarket(op, toolArgs),
    });
    const params = toParams(op, nativeArgs, { assumeMarket: marketAssumed && MARKET_READ_OPS.includes(op.id) });
    if (op.id === "get_offers" && typeof options.checkSellerOffers === "function") {
      ctx.checkSellerOffers = options.checkSellerOffers;
    }
    if (options.freshMerchantRead === true && (op.id === "get_product" || op.id === "get_offers")) {
      ctx.freshMerchantRead = true;
    }
    // A later page that this process's public door cuts from the top (publicReadToolSurface.js). Not an argument: no caller can send it.
    if (op.id === "search_catalog" && Number.isInteger(options.shownBefore) && options.shownBefore > 0) {
      params.payload.search.shown_before = options.shownBefore;
    }
    if (op.id === "get_order" && options.requireBoundOrder === true) {
      params.require_bound_order = true;
      ctx.allowMerchant = options.allowMerchant;
    }
    call.marketAssumed = marketAssumed;
    // The tools/call completion line records every call answered for an assumed US (`market_assumed: true`), so how
    // many partners rely on the default is measured in production, not only by the synthetic eval.
    const observeEarly = typeof options.observe === "function" ? options.observe : null;
    if (marketAssumed) noteToolCall(observeEarly, { market_assumed: true });
    const label = (value) => withMarketAssumed(value, marketAssumed, dialect);

    // 3-0) THE SHARED BOUNDS, decided on the request alone and so refused HERE: before the variant proof, the
    //     expected-seller check, the purchase lanes, the storefront cart (its product reads, its purchasability
    //     gate, the seller's own door), intake's variant read and the kernel. A PRESENT idempotency key shorter
    //     than the minimum, on every mutating operation; a line above the per-line quantity ceiling, and a cart
    //     that names the same product and variant on more than one line, on the two operations that carry a cart.
    //     An absent key is answered where it always was. The two vendor tools that
    //     continue an EARLIER create (recover, resume) are not judged here: they must present that create's own
    //     key and cart, and they never reach the storefront cart or the kernel. See buyerIntake.js.
    //     THE KEY IS JUDGED AS SENT, ON EVERY DOOR. The native door's `params.idempotency_key` is the argument
    //     untouched. The UCP mapper has already removed the whitespace around `meta["idempotency-key"]` (the key
    //     that door stores and forwards), so on that dialect the rule is asked about the key as it arrived
    //     (`ucpIdempotencyKeyAsSent`) first: a key padded with a no-break space, a tab or a newline is refused
    //     there exactly as it is here, with the same code, reason and detail.
    if (!recoverOnly && !resumeOnly) {
      if (op.mutating && dialect === TOOL_DIALECTS.ucp) assertIdempotencyKeyAcceptable(ucpIdempotencyKeyAsSent(toolArgs));
      if (op.mutating) assertIdempotencyKeyAcceptable(params.idempotency_key);
      if (QUOTE_INTAKE_OPS.includes(op.id)) {
        assertLineQuantitiesWithinMaximum(asObj(params.quote).items);
        // ONE LINE PER PRODUCT AND VARIANT, on the same two operations and for the same reason it is here: it
        // is decided on the lines alone. A line is identified as intake identifies it (the UCP mapper has already
        // split `item.id` into the product and the variant it names).
        assertNoDuplicateLines(asObj(params.quote).items);
      }
    }

    // 3a) UCP CHECKOUT ESCALATION (path 2 — rows Pivota does not transact). On the UCP dialect only, for the
    //     checkout operations, a cart of OBSERVED-seller rows is answered with a spec `requires_escalation`
    //     checkout whose continue_url is the seller's storefront — no intake, no quote, no kernel, no charge:
    //     there is nothing Pivota could honestly price or charge for such a row. Contracted rows return null
    //     here and take the kernel path below unchanged. Kill-switched (AGENT_CHECKOUT_UCP_ESCALATION_ENABLED,
    //     default OFF). Deliberately AFTER the identity check (2) — an escalated checkout is still a buyer's
    //     checkout — and after the allowlist, so it only ever sees fields this op defines. See
    //     ucpCheckoutEscalation.js for the classification rule and the wire shape.
    // 7-early) DIALECT RESULT SHAPING — see step 7 below. Defined here so the Reap lane's answer (3a-i) leaves
    //     through the SAME shaper every other result of this call does.
    const shape = (value) => {
      if (dialect !== TOOL_DIALECTS.ucp) return value;
      const result = shapeUcpResult(op, value, { params, ucpArgs: toolArgs, searchRows: options.searchRows });
      // Keep the public response unchanged for unenrolled partial searches.
      if (op.id === "search_catalog" && options.federatedSearch !== true && discovery.seedStatus(value?.metadata)) return result;
      const status = op.id === "search_catalog" && discovery.seedStatus(value?.metadata);
      const shaped = status ? { ...result, metadata: { external_seed_incomplete: true, external_seed_skip_reason:
        status === "timeout" ? "query_timeout" : status === "overloaded" ? "overloaded" : "source_unavailable" } } : result;
      return op.id === "search_catalog" ? carryPrimaryDecision(value, shaped) : shaped;
    };

    let resolveVariantsForThisCall = resolveDefaultVariants;
    if (dialect === TOOL_DIALECTS.ucp && op.capability === "checkout") {
      // ONE read per product per call: the escalation classifier and the checkout resolver both perform the
      // unscoped `get_product` read; a memoizing view of the executor lets a contracted cart (classified
      // "kernel path" here) be read once and the resolver reuse the same result. Scoped to this call.
      const reads = memoizedProductReads(executor);
      // 3a-0) THE EXPECTED SELLER (docs/reap-agentic-lane.md §5.4), ONCE, BEFORE EVERY ROUTE. A create carrying
      //     `checkout.reap.expected_merchant_domain` whose resolved rows are not ALL that seller is REFUSED here
      //     (`ucp_seller_mismatch`) — before the Reap lane, the storefront escalation and the kernel, because each
      //     of them would sell from, or send the buyer to, the SERVED row's seller. Fails closed on a row it
      //     cannot read or whose merchant it cannot read. A no-op without the member (and the adapter accepts the
      //     member only while the Reap lane is on), so every other create is untouched.
      // 3a-00) A CHOSEN VARIANT IS ONE OF THE PRODUCT'S. A line naming `<product_id>::v::<variant_id>` is proven against
      //     the same memoized read every lane uses, before any of them can cart, price or stamp it.
      if ((op.id === "create_checkout_session" || op.id === "update_checkout_session") && !recoverOnly && !resumeOnly && !prepareOnly) {
        await assertChosenVariantsBelong({ params, ctx, executor: reads });
      }
      if (op.id === "create_checkout_session" && !recoverOnly && !resumeOnly) {
        await assertExpectedSeller({ ucpArgs: toolArgs, params, executor: reads, ctx });
      }
      if (prepareOnly) return sanitizeResult(await prepareReapCheckout({params,ctx,executor:reads,ucpArgs:toolArgs,
        client:reapAgentic?.client}), {handoffAllowed:false});
      // 3a-i) THE REAP AGENTIC LANE (third lane; see ucpReapAgenticLane.js for the order and the status map).
      //     LANE ORDER: native (kernel) -> Reap -> storefront escalation -> a named refusal for a storefront row
      //     neither served (3a-ii); only a cart with no storefront row reaches the kernel. The
      //     native decision is taken INSIDE the lane, on the same typed classification the escalation lane
      //     uses: a row Pivota transacts returns null there before anything else, and so reaches the kernel
      //     below exactly as it did without this lane. Kill-switched (REAP_AGENTIC_LANE_ENABLED, default OFF)
      //     and inert without an injected backend client. Its answer carries no kernel state, so it takes the
      //     result half of this door here — the SAME money filter (step 5) and the SAME dialect shaper (step 7)
      //     as a kernel result — instead of the executor.
      const reapHints = [];
      // AgenPas consent (R3-5): while the gate is on, a pending Reap step whose page the backend withholds until the
      // buyer accepts the terms is answered with the buyer's AgenPas link as continue_url. The lane decides and mints;
      // the link is put in HERE, after the money filter (its fragment is a purchase-scoped grant for the buyer, which
      // a scrub would break). Off: no `agenpasConsent`, and the lane answers exactly as before.
      const agenpasConsent = agenpasReapConsentFor(ctx);
      const consentLink = agenpasConsent ? { url: null } : null;
      const reap = await tryReapAgenticCheckout({
        op, params, ctx, executor: reads, ucpArgs: toolArgs, attested, recoverOnly,
        resumeCheckoutId: resumeOnly ? toolArgs.checkout_id : undefined,
        client: reapAgentic && reapAgentic.client,
        recoveryIdentityReader: reapAgentic && reapAgentic.recoveryIdentityReader, log: logger, hints: reapHints,
        ...(agenpasConsent ? { agenpasConsent: { link: agenpasConsent.link, captured: consentLink } } : {}),
      });
      if (reap) {
        const filtered = sanitizeResult(reap, { handoffAllowed: op.capability === "checkout" });
        return shape(withConsentContinueUrl(filtered, consentLink && consentLink.url));
      }
      if (recoverOnly || resumeOnly || String(params.session_id || "").startsWith("reap_")) {
        throw new PivotaCommerceError("CHECKOUT_OUTCOME_UNKNOWN", { reason: "ucp_reap_primary_route_unavailable" });
      }
      // checkout.reap selects this primary route. A preflight exclusion is a refusal,
      // never permission to create a kernel checkout or offer a storefront handoff.
      if (op.id === "create_checkout_session" && toolArgs.checkout?.reap !== undefined) {
        throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", { reason: "ucp_reap_create_not_available" });
      }
      const escalationDeclines = [];
      // `storefrontHandoff` (FIX_PLAN O-02): the recorder of each hand-off this lane issues, for the partner that asked.
      // Inert unless UCP_STOREFRONT_HANDOFF_RECORD_ENABLED and PARTNER_IDENTITY_FORWARDING_ENABLED (ucpCheckoutEscalation.js).
      // `storefrontReferral`: the minter of a referral for a store cart whose catalog link carries none. Inert unless
      // AGENT_CHECKOUT_UCP_CART_REFERRAL_ENABLED (ucpMerchantDoorPricing.js).
      const escalated = await tryEscalateUcpCheckout({ op, params, ctx, executor: reads, ucpArgs: toolArgs, attested, declines: escalationDeclines, merchantDoor, log: logger, handoffRecorder: storefrontHandoff, referralMinter: storefrontReferral, idempotencyStore: storefrontCartIdempotencyStore, idempotencyDoor: "ucp", idempotencyPartner: storefrontCartPartner });
      if (escalated && isPlainObject(escalated.market_assumed)) noteToolCall(typeof options.observe === "function" ? options.observe : null, { market_assumed: true });
      // A Reap hint (a CONSTANT message: "this may be purchasable through Reap with consent + details") rides on the
      // storefront answer only. With no hint the escalation answer is returned as the very same object.
      if (escalated) {
        return reapHints.length
          ? { ...escalated, messages: [...(Array.isArray(escalated.messages) ? escalated.messages : []), ...reapHints] }
          : escalated;
      }
      // 3a-ii) A STOREFRONT ROW NO LANE SERVED IS REFUSED HERE, by name and terminally — never handed to the
      //     kernel, which cannot price a seller Pivota has no connection to and answered a retriable
      //     MERCHANT_UNAVAILABLE for it. A cart with no storefront row passes through untouched. See
      //     refuseUnservedStorefrontCheckout in ucpCheckoutEscalation.js.
      await refuseUnservedStorefrontCheckout({ op, params, ctx, executor: reads, declined: escalationDeclines.length > 0, declineReasons: escalationDeclines });
      // The UCP checkout door needs the merchant source MORE than the native one, not less: a UCP `item.id`
      // carries a product id only (no variant carrier at all), so this is the door where seed rows are most
      // certain to arrive without variant identity. Threading it here was missed in the first revision, which
      // armed the capability for native `create_checkout_session` alone.
      resolveVariantsForThisCall = createDefaultVariantResolver({ executor: reads, sourceMerchantVariants });
    }

    // 3a-n) THE NATIVE DOOR'S STOREFRONT PATH (mcpStorefrontCart.js; reached only with `storefrontCartDoor`). The
    //     same escalation the UCP branch above calls, for a native checkout of a seller Pivota is not connected
    //     to, answered in the native shape. After the identity check (2) and the allowlist (3), before intake and
    //     the kernel, exactly where the UCP branch sits. `undefined` = not that path: the call continues below
    //     exactly as it does without the option. Only the escalation runs here (none of the UCP branch's other
    //     lanes), and nothing is sent to a store but the cart the escalation itself builds.
    const hostCart = dialect === TOOL_DIALECTS.mcp && options.hostCart;
    if (hostCart && !storefrontCartDoor) throw new PivotaCommerceError("OPERATION_NOT_ALLOWED");
    if (storefrontCartDoor) {
      // BUYER INTAKE FIRST. This path answers a create without the kernel, so it must not answer one the kernel path
      // refuses at intake: the same rules (cart shape, a buyer email, the buyer name) are applied here, to a copy,
      // BEFORE any product read, gate read or store call this path makes. The variant resolver is left out: it is
      // the step that reads products, and it is the storefront path's own to decide. A cart that is not a
      // storefront cart is checked again, unchanged, at step 3b.
      if (op.id === "create_checkout_session") {
        await applyBuyerIntake(op, safeClone(params), attested, async () => {}, ctx, EMAIL_BODY_FIELDS[dialect]);
      }
      const answered = await tryNativeStorefrontCart({
        op, toolArgs, params, ctx, attested, executor: memoizedProductReads(executor), merchantDoor, log: logger,
        referralMinter: storefrontReferral, idempotencyStore: storefrontCartIdempotencyStore, idempotencyPartner: storefrontCartPartner,
        ...(hostCart ? { hostCart, handoffRecorder: storefrontHandoff } : {}),
        // Only a re-read of an id the UCP door minted for an assumed market: a create here names its market or is refused.
        onMarketAssumed: () => noteToolCall(observeEarly, { market_assumed: true }),
      });
      if (answered !== undefined) return answered;
      if (hostCart) throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", { reason: "seller_cart_unavailable" });
    }

    // 3b) BUYER INTAKE — the shared rules, applied before anything is priced. See the note below toParams.
    //     Deliberately AFTER the allowlist (so intake only ever sees fields this op defines) and BEFORE
    //     `executor.execute` (so a refused request performs no pricing call and takes no inventory hold).
    await applyBuyerIntake(op, params, attested, resolveVariantsForThisCall, ctx, EMAIL_BODY_FIELDS[dialect]);

    // 3c) THE MARKET A NATIVE CREATE NAMED GOES WITH ITS QUOTE. `market` is an argument of create only while the
    //     `/mcp` door's storefront path is on (step 0b), and until this line a create that was not a storefront
    //     cart dropped it: the kernel priced the cart in the seller's currency for any market named, one this
    //     gateway prices nothing in included. The executor now receives the market and its currency and holds the
    //     quote to them (canonicalExecutor.js, quoteMarketOf). After intake, so a request intake refuses is refused
    //     as before. A create that names no market adds nothing here and is priced exactly as it was.
    if (storefrontCartDoor && op.id === "create_checkout_session") Object.assign(params, kernelQuoteMarketParams(toolArgs));
    //     AND AN UPDATE IS JUDGED FOR ITS SESSION'S MARKET, on the same condition: `storefrontCartDoor` is set only
    //     while this door's storefront switch and the currency rule are both on, the one state in which a session
    //     can have been created for a market here. The member is this door's own word to the executor (no argument
    //     of the tool reaches `params` but through the allowlist, which has no such key). With either switch off
    //     it is absent: the executor then reads nothing of the session and the update is exactly what it was.
    if (storefrontCartDoor && op.id === "update_checkout_session") params.judge_session_market = true;
    // 3d) A COMPLETION OR A PAYMENT LINK WITH NO ADDRESS TO SHIP TO is refused by name before any order is asked for
    //     (canonicalExecutor.js toolDoorAddressStep). This door's own word to the executor, naming the tool of THIS
    //     dialect that re-prices a session with an address; no argument of the tool reaches `params` but through the
    //     allowlist, which has no such key.
    if (op.id === "complete_checkout_session" || op.id === "create_payment_link") {
      params.fulfillment_address_update_tool = dialect === TOOL_DIALECTS.ucp ? "update_checkout" : "update_checkout_session";
    }

    const execute = async () => {
      // 4) the single execution bridge enforces the contract flags + routes to the kernel.
      let result;
      try {
        result = await executor.execute(op.id, params, ctx);
      } catch (err) {
        // 4a) THE NATIVE DOOR'S STOREFRONT ROWS, named only once the kernel has failed. The kernel cannot price a
        //     seller Pivota is not connected to, and that failure arrives as a RETRIABLE MERCHANT_UNAVAILABLE —
        //     "try again shortly" for a checkout that can never succeed. Asked AFTER the failure, not before, so a
        //     checkout that prices pays no extra read (an explicit variant_id still costs none). The quote always
        //     names a merchant, so each row is read with that merchant scope (for a seed-supply merchant the gateway
        //     dispatcher reroutes the scoped read to the canonical unscoped detail, src/server.js get_product, and
        //     assertProductIdentity is the guard that the row is that product); only a row that read classifies as a
        //     storefront row turns the failure into the terminal `ucp_storefront_checkout_unavailable`. A read that
        //     fails, or a cart of contracted rows, rethrows the kernel's own error unchanged. (The UCP door refuses
        //     such rows BEFORE the kernel, step 3a-ii.)
        //     ⚠️ ONLY FOR A MERCHANT PIVOTA DOES NOT TRANSACT. A row classification alone is NOT enough here: the
        //     backend's merchant-scoped product detail stamps a Pivota `/r` hop as `external_redirect_url` on a
        //     CONNECTED Shopify merchant's products too (`_attach_connected_product_redirects`), so such a row reads
        //     as a storefront row — and MERCHANT_UNAVAILABLE also covers timeouts, 5xx and kernel-internal reasons.
        //     Renaming those would turn a retry that would succeed into "abandon the order". So the quote's merchant
        //     must ALSO be external-seed supply (an observed seller, or the retired shared seed seller — ADR-009's
        //     one id test, `isExternalSeedSupplyMerchantId`): a seller whose checkout no retry can ever price.
        const quote = isPlainObject(params.quote) ? params.quote : {};
        if (dialect === TOOL_DIALECTS.mcp && err?.code === "MERCHANT_UNAVAILABLE"
          && (op.id === "create_checkout_session" || op.id === "update_checkout_session")
          && externalSeedLane.isExternalSeedSupplyMerchantId(quote.merchant_id)) {
          await refuseUnservedStorefrontCheckout({
            op, params, ctx, executor, failOpen: true,
            merchantId: nonEmpty(quote.merchant_id) ? quote.merchant_id.trim() : undefined,
          });
        }
        throw err;
      }
      // 5) sanitize. A payment redirect (requires_action) is only LEGITIMATE for the checkout flow, so
      //    handoff URLs are preserved verbatim ONLY for checkout ops (PayPal `?token=EC-…`, OAuth `?code=…`,
      //    Stripe 3DS `client_secret` must reach the buyer intact). For discovery/order results a
      //    redirect-named field is NOT a payment handoff and is scrubbed aggressively.
      //    A rail purchase read by get_order (marked by the executor's mapper with a registry Symbol, which no
      //    JSON upstream body can carry, from the backend's owner-scoped read) carries the rail's buyer step (`next_action.action_url`,
      //    `detail.hosted_url`), already vetted by the backend against the rail's https host allowlist; it
      //    is the same kind of handoff a checkout op returns, so it is preserved the same way.
      const purchaseHandoff = op.id === "get_order" && isPlainObject(result)
        && result[Symbol.for("pivota.commerce.agentPurchaseResult")] === true;
      let sanitized = sanitizeResult(result, { handoffAllowed: op.capability === "checkout" || purchaseHandoff });
      // AgenPas: a get_order of an A2A-rail purchase carries a FRESHLY minted `agenpas_url` (no link configured =
      // unchanged), so a buyer whose link ran out can be handed a new one. See withAgenpasUrl. Native door only, by
      // construction: the UCP vocabulary has no get_order (UCP_DIALECT_OPERATIONS), so `op.id === "get_order"` is a
      // native call; tests/agenpas_start_purchase.node.test.cjs fails if a UCP get_order ever appears.
      // A receipt URL is issued by our minter for this caller, never copied from the upstream.
      if (purchaseHandoff) delete sanitized.agenpas_url;
      // The URL pilot keeps receipt access after new starts close. A pending
      // provider response must still suppress stale payment actions then.
      if (purchaseHandoff && (sessionContext?.url_purchase_pilot
        ? reconciliationHold(sanitized) : heldForReconciliation(sanitized))) return partnerPurchaseAnswer(sanitized);
      if (purchaseHandoff && isAgenpasServedAnswer(sanitized)) {
        sanitized = withAgenpasUrl(sanitized, orchestratedPurchase && orchestratedPurchase.agenpasLink, ctx);
      }
      // After the link and the hold, which read the rail: the partner's answer names no payment provider.
      if (purchaseHandoff) sanitized = partnerPurchaseAnswer(sanitized, { orderRead: true });
      else if (op.id === "get_order") sanitized = withPlacedOrderAfterSales(sanitized);
      // The door cache's price-freshness side channel survives the sanitizer (which rebuilds the value).
      if (op.id === "search_catalog") literalBeautyEvidence.copy(result, sanitized);
      return priceVerificationFacts.withDoorEarliest(sanitized, priceVerificationFacts.doorEarliestOf(result));
    };

    // 6) cache read-only, caller-independent results. Gated on the op being cacheable — never on anything
    //    about the caller — so a mutating or user-scoped op can never reach this branch. The cached value
    //    is the SANITIZED result, so a cache hit is byte-identical to a miss. Only successes are stored
    //    (getOrCompute lets errors propagate uncached), which keeps a transient MERCHANT_UNAVAILABLE from
    //    being served for the rest of the TTL. See the CACHEABLE_TOOLS note above for why the key omits
    //    identity — that omission is the whole safety argument and is asserted by tests.
    //    The key is the ALLOWLISTED params, never the raw tool args. The declared-schema guard now refuses
    //    undeclared properties on this surface, but the params-derived key stays for the same reason it was
    //    chosen: keyed on raw args, any accepted-but-non-allowlisted spelling (`{query, _cb: <nonce>}`)
    //    would mint unlimited distinct keys for one identical upstream call — a 0% hit rate, and 60 such
    //    requests evict every real entry. Keying on what actually reaches the executor makes that
    //    impossible by construction, whatever the guard's coverage.
    // 7) DIALECT RESULT SHAPING — the outbound twin of step 2b, applied to whatever the steps above produced
    //    (fresh or cached). Deliberately AFTER the cache: the cache stores the NATIVE sanitized value keyed on
    //    dialect-agnostic params, and both dialects read the same entry — shaping before the cache would let
    //    a UCP call poison the entry the next /mcp call reads, and vice versa. The shaper is pure and runs on
    //    the clone `cloneCachedValue` hands out. See mcp-server/src/ucpResponseShaper.js for what maps.
    //    (`shape` itself is defined above step 3a, so the Reap lane's answer uses the same function.)

    //
    // 8) MEASUREMENT (`options.observe`, optional): the cache branch that answered and the search envelope's
    //    lane/degradation markers, read from the NATIVE value before dialect shaping can drop them. Feeds the
    //    gateway's tools/call completion line only; it changes nothing about the value returned.
    const observe = typeof options.observe === "function" ? options.observe : null;
    //    And the price facts of a priced tool's NATIVE answer (the UCP shaper drops price_source / price_as_of /
    //    live_read), for the gateway's price_verification_served line: null unless PRICE_VERIFICATION_LOG.
    //    Computed from the value on every call, a cache hit included, so a replay is counted from the entry it
    //    replays whatever the flag was when that entry was stored.
    //    `bypassReadCache` (optional, read per call): true answers this call uncached, neither reading nor
    //    storing an entry nor starting a revalidation. The gateway passes it for a synthetic call (our own eval
    //    traffic, src/guardrails/syntheticContext.js), so eval measures the uncached path and never fills an
    //    entry a real caller is later served.
    //
    // 9) PER-RESPONSE ATTRIBUTION (`attributeSearchResult`, optional; FIX_PLAN O-04): search_catalog's seed links
    //    are minted for THIS response, after the cache, on this response's own value (a clone on the cached
    //    branch). Returns true when it changed the value, which then takes the same sanitizer pass a fresh
    //    result took. The gateway's hook is a no-op unless PARTNER_IDENTITY_FORWARDING_ENABLED.
    const attributeOwn = async (value) => {
      if (op.id !== "search_catalog" || typeof attributeSearchResult !== "function") return value;
      let changed = false;
      try {
        changed = (await attributeSearchResult(value, params)) === true;
      } catch (err) {
        if (logger) logger.warn({ err: err?.message || String(err), tool: op.id }, "per-response search attribution failed");
      }
      return changed ? literalBeautyEvidence.copy(value, sanitizeResult(value, { handoffAllowed: false })) : value;
    };
    // The listed caller's evidence must never be served to or joined by a second caller.
    const recall = op.id === "search_catalog" && options.searchRows instanceof WeakMap;
    if (recall || !cache || !CACHEABLE_TOOLS.includes(op.id) || (typeof bypassReadCache === "function" && bypassReadCache() === true)) {
      const fresh = await attributeOwn(await (recall ? recallProjection.run(options.searchRows, execute) : execute()));
      if (CACHEABLE_TOOLS.includes(op.id)) noteToolCall(observe, () => describeUpstreamEnvelope(fresh));
      noteToolCall(observe, () => servedPriceFacts(op.id, fresh, dialect));
      return label(shape(doorListPriceTiers(op.id, fresh, dialect, callStartedAtMs)));
    }
    const value = await cache.getOrCompute(readCacheKey(op.id, params), execute, {
      onState: (state) => {
        // Even a fast background refresh is not the answer this buyer sees.
        if (state !== "miss") recallProjection.skipCachedTitle();
        noteToolCall(observe, () => cacheHitField(state));
      },
    });
    noteToolCall(observe, () => describeUpstreamEnvelope(value));
    noteToolCall(observe, () => servedPriceFacts(op.id, value, dialect));
    // The label goes on AFTER the cache, never into it: a no-market call and a declared-US call share one entry
    // (they are the same params), and only the first was assumed for.
    const own = cloneCachedValue(value, (err) => {
      if (logger) {
        logger.warn(
          { err: err?.message || String(err), tool: op.id },
          "commerce read cache: value not cloneable, serving shared reference",
        );
      }
    });
    // A failed clone hands back the SHARED entry: stamping it would write this caller's links into what
    // every later caller is served (O-04 review, P3-G2). Serve it unstamped instead.
    const shared = own === value && value !== null && typeof value === "object";
    return label(shape(doorListPriceTiers(op.id, shared ? own : await attributeOwn(own), dialect, callStartedAtMs)));
  }

  /**
   * `start_purchase`: the same door discipline as every other op, in the same order — the declared schema
   * (undeclared arguments refused by name), the semantic checks, then the VERIFIED buyer (user_ref AND a verified
   * session, as for every user-scoped op), then the purchase. Its answer takes the same money filter as a checkout
   * result, with the buyer handoff (the rail's page) preserved. See orchestratedPurchaseTool.js.
   */
  async function callStartPurchase(toolArgs, sessionContext) {
    if (toolArgs === undefined) toolArgs = {};
    if (!isPlainObject(toolArgs)) throw new ToolValidationError("Tool arguments must be an object.");
    const schema = startPurchaseCallSchema();
    // Before anything is refused: what came through the door, by name only. A log that fails is never the buyer's.
    try {
      if (logger) (logger.info || logger.warn).call(logger, receivedArguments(schema, toolArgs), "start_purchase arguments received");
    } catch { /* measurement only */ }
    const undeclared = findUndeclaredArguments(schema, toolArgs);
    if (undeclared.length > 0) {
      throw new ToolValidationError(
        `${START_PURCHASE_TOOL}: unknown argument${undeclared.length > 1 ? "s" : ""} ` +
          `${undeclared.map(({ path }) => `"${path}"`).join(", ")} — undeclared arguments are refused rather than ` +
          `silently ignored. Accepted top-level arguments: ${listedArguments(schema).join(", ")}.`,
      );
    }
    // The shared minimum for a key that is present (intakeBounds.cjs), with the named refusal every door gives. A
    // missing key is the tool's own argument problem below, as before.
    assertIdempotencyKeyAcceptable(toolArgs.idempotency_key);
    const hosted = sessionContext?.hosted_purchase === true;
    if (hosted) toolArgs = withoutUnusedContact(toolArgs);
    const problems = startPurchaseArgumentProblems(toolArgs, hosted, hostedShippingListed());
    if (problems.length > 0) throw argumentProblemsError(START_PURCHASE_TOOL, problems, hosted);
    const ctx = buildContext(sessionContext);
    if (usesProductLink(toolArgs)) requireLinkPurchaseIdentity(ctx, sessionContext);
    else if (!nonEmpty(ctx.user_ref) || !nonEmpty(ctx.acp_session_id)) throw new IdentityRequiredError();
    const result = await startOrchestratedPurchase({
      args: toolArgs,
      ctx,
      attested: attestedBuyerFromSession(sessionContext),
      executor: memoizedProductReads(executor),
      createClient: orchestratedPurchase?.traceOffer
        ? await orchestratedPurchase.traceOffer(orchestratedPurchase.createClient, toolArgs, ctx)
        : orchestratedPurchase?.createClient,
      readClient: orchestratedPurchase && orchestratedPurchase.readClient,
      doorReader: orchestratedPurchase && orchestratedPurchase.doorReader,
      log: logger,
    });
    const out = sanitizeResult(result, { handoffAllowed: true });
    delete out.agenpas_url;
    if (heldForReconciliation(out)) return partnerPurchaseAnswer(out);
    // Only for a purchase on a rail AgenPas serves (A2A; Reap too while AGENPAS_RAILS names it, which needs consent
    // on), the same rule as get_order; a pending read (`pendingRead`) names its rail too.
    const hostedStart = sessionContext?.hosted_purchase === true && usesProductLink(toolArgs);
    // After the link, which reads the rail: the partner's answer names no payment provider (partnerPurchaseAnswer).
    return partnerPurchaseAnswer(isAgenpasServedAnswer(out) ? withAgenpasUrl(out, orchestratedPurchase?.agenpasLink, ctx, hostedStart) : out);
  }

  /** `add_delivery_details`: start_purchase's door discipline and answer, and `delivery_details` (deliveryDetailsTool.js). */
  async function callAddDeliveryDetails(toolArgs, sessionContext) {
    if (toolArgs === undefined) toolArgs = {};
    if (!isPlainObject(toolArgs)) throw new ToolValidationError("Tool arguments must be an object.");
    assertDeclaredArguments({ id: ADD_DELIVERY_DETAILS, mcp: ADD_DELIVERY_DETAILS }, toolArgs, ADD_DELIVERY_DETAILS_TOOL.inputSchema);
    const args = checkedDeliveryDetails(toolArgs);
    const ctx = buildContext(sessionContext);
    if (!nonEmpty(ctx.user_ref) || !nonEmpty(ctx.acp_session_id)) throw new IdentityRequiredError();
    const { order, deliveryDetails } = await addDeliveryDetails(args, orchestratedPurchase && orchestratedPurchase.createClient);
    let out = sanitizeResult(order, { handoffAllowed: true });
    delete out.agenpas_url;
    if (!heldForReconciliation(out) && isAgenpasServedAnswer(out)) out = withAgenpasUrl(out, orchestratedPurchase?.agenpasLink, ctx);
    return { ...partnerPurchaseAnswer(out), delivery_details: deliveryDetails };
  }

  /**
   * AgenPas (docs/agenpas.md): an ADDITIVE `agenpas_url`, the buyer's own page for this purchase, minted for the
   * VERIFIED caller (ctx.agent_id + ctx.user_ref, never tool arguments). The minter answers null while
   * AGENPAS_ENABLED is off or anything it needs is missing, and the answer is then returned untouched. Added AFTER
   * the money filter on purpose: the link is ours, its token is a purchase-scoped grant meant for the buyer, and a
   * scrub of its query would break the link.
   */
  function withAgenpasUrl(out, agenpasLink, ctx, hostedStart = false) {
    if (!agenpasLink || typeof agenpasLink.mint !== "function" || !isPlainObject(out)) return out;
    const input = agenpasMintInput(out.order_id, ctx, out, hostedStart);
    // CONSENT GATED (AGENPAS_CONSENT_ENABLED on, and the backend withheld the partner's page until the buyer accepts
    // the terms: `next_action.consent_required` and no URL), or a step on the AgenPas page itself (the A2A card choice,
    // `kind: "card_choice"`; isAgenpasPageAction). The buyer's way on is THIS link, so it also goes in the action's
    // handoff member, with the earlier of the step's deadline and the link's. Off, or neither: only the additive
    // `agenpas_url`, exactly as before.
    const pageStep = isConsentGatedAction(out.next_action) || isAgenpasPageAction(out.next_action);
    const gated = pageStep && consentOn(agenpasLink) && typeof agenpasLink.mintLink === "function";
    let url = null;
    let expiresAt = null;
    try {
      if (gated) {
        const link = agenpasLink.mintLink(input);
        if (link && typeof link.url === "string") {
          url = link.url;
          expiresAt = Number.isSafeInteger(link.expiresAt) ? link.expiresAt : null;
        }
      } else {
        url = agenpasLink.mint(input);
      }
    } catch {
      url = null;
    }
    if (typeof url === "string" && url) {
      out.agenpas_url = url;
      if (gated) out.next_action = { ...out.next_action, action_url: url, expires_at: earlierInstant(out.next_action.expires_at, expiresAt) };
    }
    return out;
  }

  /** A purchase answer on the A2A rail: it says so (`rail`), or its rail id / its own id is an `ap_` id. */
  function isA2aPurchaseAnswer(out) {
    if (!isPlainObject(out)) return false;
    const apId = (v) => typeof v === "string" && /^ap_[0-9a-f]{24}$/.test(v);
    return out.rail === "a2a" || apId(out.rail_purchase_id) || apId(out.order_id);
  }

  /** A purchase answer on the Reap rail: it says so, or its rail id / its own id is an `rp_` id. */
  function isReapPurchaseAnswer(out) {
    if (!isPlainObject(out)) return false;
    const rpId = (v) => typeof v === "string" && /^rp_[0-9a-f]{24}$/.test(v);
    return out.rail === "reap" || rpId(out.rail_purchase_id) || rpId(out.order_id);
  }

  /** A purchase answer on the Shop Pay rail (pivota-backend ADR-036): it says so, or its rail id / its own id is `sp_`. */
  function isShopPayPurchaseAnswer(out) {
    if (!isPlainObject(out)) return false;
    const spId = (v) => typeof v === "string" && /^sp_[0-9a-f]{24}$/.test(v);
    return out.rail === "shop_pay" || spId(out.rail_purchase_id) || spId(out.order_id);
  }

  /**
   * A purchase on a rail AgenPas serves (AGENPAS_RAILS, read per call by the minter): A2A by default, exactly as
   * before; Reap only while the minter says so (which needs AGENPAS_CONSENT_ENABLED); Shop Pay only while the minter
   * says so (which needs AGENPAS_SHOP_PAY_ENABLED and the consent flag). A minter that cannot say (no `servesRail`)
   * serves A2A only.
   */
  function isAgenpasServedAnswer(out) {
    const link = orchestratedPurchase && orchestratedPurchase.agenpasLink;
    const serves = (rail) => {
      if (!link || typeof link.servesRail !== "function") return rail === "a2a";
      try {
        return link.servesRail(rail) === true;
      } catch {
        return false;
      }
    };
    // A Reap purchase gets its link ONLY when the page can carry the buyer on: the backend gated the step (consent
    // pending) or says the consent is satisfied. With the backend's gate still off, a Reap answer is today's answer
    // exactly (no link to a page that would say "not available right now"), so turning the gateway on first is safe.
    if (isReapPurchaseAnswer(out)) return serves("reap") && (isConsentGatedAction(out.next_action) || consentSatisfied(out));
    // Every Shop Pay step the buyer takes is ON the AgenPas page (the sign-in, the review and Pay): always its link.
    // A field that says another rail as well: no link (the page would not know which rail it shows).
    if (isShopPayPurchaseAnswer(out)) return !isA2aPurchaseAnswer(out) && serves("shop_pay");
    return isA2aPurchaseAnswer(out) && serves("a2a");
  }

  /**
   * The answer's consent block (top level or in `detail`) says the current step's consent is recorded: `satisfied`
   * must be exactly `true`. Today's public purchase door carries no consent block (only the internal AgenPas read does),
   * so on that contract this never fires and a Reap link comes only from a gated step; it is kept for a door that does.
   */
  function consentSatisfied(out) {
    const block = [out.consent, isPlainObject(out.detail) ? out.detail.consent : undefined].find(isPlainObject);
    return Boolean(block && block.satisfied === true);
  }

  /** True only while a link can be minted (AGENPAS_ENABLED on, secret and base URL set); read per tools/list. */
  function agenpasLinksAvailable() {
    const link = orchestratedPurchase && orchestratedPurchase.agenpasLink;
    try {
      return Boolean(link && typeof link.available === "function" && link.available() === true);
    } catch {
      return false;
    }
  }

  // The tool descriptions name `agenpas_url` only while links are minted: off, every description is byte-identical.
  // get_order's sentence also needs the purchase read it rides on (AGENT_PURCHASE_ORDER_READ_ENABLED): without it a
  // get_order never reads a rail purchase, so it can never carry a link.
  function withAgenpasDescriptions(list) {
    if (!agenpasLinksAvailable()) return list;
    const orderReadOn = ["1", "true", "on", "yes"].includes(String(process.env[AGENT_PURCHASE_ORDER_READ_FLAG] || "").trim().toLowerCase());
    const link = orchestratedPurchase.agenpasLink;
    let minutes;
    try {
      minutes = typeof link.ttlMinutes === "function" ? link.ttlMinutes() : undefined;
    } catch {
      minutes = undefined;
    }
    // Only while AGENPAS_CONSENT_ENABLED is on AND a rail the backend can gate is served (a2a or reap; config.rails
    // never serves neither): off, the two sentences above are the only change, as before. The sentence names
    // `agenpas_url` as the way on, which every gated answer on a served rail carries (withAgenpasUrl), and says what a
    // gated answer without it (a rail not served) means.
    const servesAny = typeof link.servesRail === "function" && (link.servesRail("reap") === true || link.servesRail("a2a") === true);
    const consent = consentOn(link) && servesAny ? ` ${AGENPAS_CONSENT_SENTENCE}` : "";
    const chat = chatDeliveryEnabled() ? ` ${AGENPAS_CHAT_DELIVERY_SENTENCE}` : "";
    return list.map((tool) => {
      if (tool.name === START_PURCHASE_TOOL) return { ...tool, description: `${tool.description} ${agenpasStartPurchaseSentence(minutes)}${consent}${chat}` };
      if (tool.name === "get_order" && orderReadOn) return { ...tool, description: `${tool.description} ${agenpasGetOrderSentence(minutes)}${consent}${chat}` };
      return tool;
    });
  }

  /**
   * The UCP Reap lane's consent swap (ucpReapAgenticLane.js, R3-5): on only while AgenPas serves the Reap rail
   * (AGENPAS_RAILS with reap, which needs AGENPAS_CONSENT_ENABLED) and links are minted. Then `link(rpId)` mints the
   * buyer's link for the VERIFIED caller of this call. Null otherwise: the lane answers exactly as before.
   */
  function agenpasReapConsentFor(ctx) {
    const link = orchestratedPurchase && orchestratedPurchase.agenpasLink;
    if (!agenpasReapConsentGateOn()) return null;
    return Object.freeze({
      link: (purchaseId, purchase) => {
        try {
          const minted = link.mintLink(agenpasMintInput(purchaseId, ctx, purchase));
          return minted && typeof minted.url === "string" && Number.isSafeInteger(minted.expiresAt) ? minted : null;
        } catch {
          return null;
        }
      },
    });
  }

  /** True while the UCP Reap lane swaps in the buyer's AgenPas link (see agenpasReapConsentFor); read per call. */
  function agenpasReapConsentGateOn() {
    const link = orchestratedPurchase && orchestratedPurchase.agenpasLink;
    if (!link || typeof link.mintLink !== "function" || typeof link.servesRail !== "function") return false;
    try {
      return agenpasLinksAvailable() && link.servesRail("reap") === true && consentOn(link);
    } catch {
      return false;
    }
  }

  // Never advertise the URL path without a usable, consent-enabled buyer page. The backend still
  // decides eligibility for this caller and seller. Existing catalog starts have their original gates.
  function productLinksEnabled() {
    if (!productLinkPurchaseEnabled(process.env)) return false;
    const link = orchestratedPurchase?.agenpasLink;
    try {
      return agenpasLinksAvailable() && typeof link.mint === "function" && typeof link.mintLink === "function"
        && consentOn(link) && link.servesRail(linkRail(process.env)) === true
        && link.buyerPageConfigured?.() === true;
    } catch {
      return false;
    }
  }

  // ACCEPTING IS NOT LISTING. A URL-shaped start_purchase is accepted whenever the link dial and the orchestrated tool
  // are on (productLinkPurchaseEnabled), and its `collect_shipping` whenever the gateway's hosted-shipping dial is on
  // too, whatever the buyer page's checks (links minted, consent, the A2A rail served, the page configured, the page
  // collecting the address) say NOW: an agent retrying an unknown outcome must reach the backend with the SAME
  // arguments, and only the backend knows whether that key already opened a purchase (it replays before its own
  // gates). A page check that flipped off since must not turn that retry into a local "unknown argument". The page
  // checks decide only what tools/list shows (productLinkStartTool); a NEW attempt is still the backend's to admit.
  function startPurchaseCallSchema() {
    const tool = !productLinkPurchaseEnabled(process.env) ? startPurchaseToolDefinition()
      : purchaseFlagOn(AGENT_PURCHASE_LINK_HOSTED_SHIPPING_FLAG, process.env) ? hostedLinkStartTool() : linkStartTool();
    return withUnlistedArguments(tool.inputSchema);
  }

  function productLinkStartTool() {
    if (!productLinksEnabled()) return null;
    if (purchaseFlagOn(AGENT_PURCHASE_LINK_HOSTED_SHIPPING_FLAG, process.env)) {
      try {
        if (orchestratedPurchase.agenpasLink.shippingCollectionEnabled?.() === true) return hostedLinkStartTool();
      } catch {
        // An unreadable collection flag must not change the existing full-address flow.
      }
    }
    return linkStartTool();
  }

  const hostedShippingListed = () => Boolean(productLinkStartTool()?.inputSchema.properties.collect_shipping);

  // The picker (src/selection): its own settings, and the product-link lane's buyer page, which the hand-off needs.
  function productSelectionEnabled() {
    return productSelectionToolEnabled(process.env) && productLinksEnabled();
  }

  // The basket (ADR-035 D7): its own dial on top of everything the picker needs.
  function basketEnabled() {
    return basketToolEnabled(process.env) && productSelectionEnabled();
  }

  // The delivery details from the chat: the purchase tools, and a buyer's page for the A2A rail that shows them and lets the
  // buyer change them (src/agenpas/config.js chatDelivery). Any of it off: the tool is not listed and its name is unknown.
  function chatDeliveryEnabled() {
    const link = orchestratedPurchase?.agenpasLink;
    try {
      return orchestratedPurchaseToolEnabled(process.env) && agenpasLinksAvailable() && consentOn(link)
        && link.servesRail?.("a2a") === true && link.chatDeliveryEnabled?.() === true;
    } catch {
      return false;
    }
  }

  function recentOrdersEnabled() {
    return typeof orchestratedPurchase?.readClient?.listRecentOrders === "function" &&
      orchestratedPurchase.recentOrdersAllowed?.() === true;
  }

  function isCommerceTool(name, dialect) {
    if (name === recentOrdersTool.name) return normalizeDialect(dialect) === TOOL_DIALECTS.mcp && recentOrdersEnabled();
    if (name === READ_PRODUCT) return normalizeDialect(dialect) === TOOL_DIALECTS.mcp && readEnabled(orchestratedPurchase?.createClient);
    if (name === CREATE_BASKET) return normalizeDialect(dialect) === TOOL_DIALECTS.mcp && basketEnabled();
    if (name === CREATE_PRODUCT_SELECTION) return normalizeDialect(dialect) === TOOL_DIALECTS.mcp && productSelectionEnabled();
    if (name === PREPARE_PURCHASE) return normalizeDialect(dialect) === TOOL_DIALECTS.mcp && productLinksEnabled();
    if (name === ADD_DELIVERY_DETAILS) return normalizeDialect(dialect) === TOOL_DIALECTS.mcp && chatDeliveryEnabled();
    if (name === MERCHANT_QUOTE_TOOL) return merchantCheckoutQuoteDoorOpen();
    if (name === START_PURCHASE_TOOL && normalizeDialect(dialect) === TOOL_DIALECTS.mcp) {
      return orchestratedPurchaseToolEnabled(process.env);
    }
    return Object.prototype.hasOwnProperty.call(opIndexFor(dialect), name);
  }

  return {
    // The UCP projection reads this per `tools/list` (ucpDialectSurface): create_checkout's consent sentence.
    agenpasReapConsentGateOn,
    // Read per `tools/list`, so `start_purchase` is listed exactly while its dial is on.
    get tools() {
      const ingredient = recommendIngredientExclusionFlag.recommendIngredientExclusionEnabled(process.env) ? ingredientExclusionTools : tools;
      const listed = getOffersPartnerInputOn() ? ingredient.map(withGetOffersPartnerInput) : ingredient;
      const linkStart = productLinkStartTool();
      const purchases = linkStart ? [prepareTool(), linkStart]
        : orchestratedPurchaseToolEnabled(process.env) ? [{ ...startPurchaseToolDefinition() }] : [];
      if (chatDeliveryEnabled()) purchases.push({ ...ADD_DELIVERY_DETAILS_TOOL });
      if (linkStart && productSelectionEnabled()) purchases.push({ ...productSelectionTool() });
      if (readEnabled(orchestratedPurchase?.createClient)) purchases.push(readTool);
      if (linkStart && basketEnabled()) purchases.push({ ...BASKET_TOOL });
      if (recentOrdersEnabled()) purchases.push(recentOrdersTool);
      let declared = withAgenpasDescriptions(purchases.length ? [...listed, ...purchases] : listed);
      if (process.env.AGENPAZ_ORDER_TRACKING_ENABLED === "1") {
        declared = declared.map(tool => {
          if (![START_PURCHASE_TOOL, "get_order"].includes(tool.name)) return tool;
          const receipt = " Completed means placed. On confirmation, give the receipt only. An order_reference marked checkout_reference can differ from the store order number in email. Use order_id for lookups.";
          const shipping = " For a later shipping question, answer in chat from tracking evidence. For stale data give the date of the last report and flag missing updates. Without evidence suggest the store order link if available or the store email. Never reorder to find a receipt.";
          return { ...tool, description: tool.description + receipt + (tool.name === "get_order" ? shipping : "") };
        });
      }
      return merchantCheckoutQuoteDoorOpen() ? [...declared, merchantQuoteToolDefinition] : declared;
    },
    // Answered when called, never listed: for the names a door's logs may record (src/server.js rememberMcpToolNames).
    unlistedToolNames: UNLISTED_COMMERCE_TOOLS,
    callTool,
    isCommerceTool,
    // Server-side recovery only. Never advertised or dispatched as an MCP tool.
    async readHostCartOperation(rawKey, ctx) {
      const serverKey = storeCartIdempotencyKey();
      const partner = partnerPrincipalOf(storefrontCartPartner?.());
      if (!serverKey || !partner || !ctx?.acp_session_id || !ctx.user_ref || !storefrontCartIdempotencyStore?.durable) return null;
      const scope = { door: "host-commerce", partner, userRef: ctx.user_ref, sessionId: ctx.acp_session_id, rawKey, serverKey };
      const saved = await storefrontCartIdempotencyStore.get(recordKey(scope));
      if (saved?.status !== "done") return null;
      const session = openCheckoutId(saved.sealed, scope);
      return session ? { session } : null;
    },
  };
}

const DEVELOPER_GO_LIVE_URL = "https://developer.pivota.cc/go-live";

// prepare_purchase's definite answers, by reason (purchaseLink.js preparePurchase). Read-only: none opened anything.
const PREPARE_REFUSAL_COPY = Object.freeze({
  agent_api_key_required: {
    message: "This call carries no agent API key or no buyer token, so the selection was not checked.",
    recovery: "call with the partner's agent API key and the signed-in buyer's token",
  },
  caller_credentials_rejected: {
    message: "The caller's credentials were rejected, so the selection was not checked.",
    recovery: "check the partner's agent API key and the buyer's token; retrying with the same credentials cannot work",
  },
  agent_go_live_required: {
    message: `Production purchases are not enabled for this agent yet. Finish onboarding on the Pivota Developer Go-Live page (${DEVELOPER_GO_LIVE_URL}).`,
    recovery: `do not retry in production until onboarding is complete and live access is active at ${DEVELOPER_GO_LIVE_URL} (use the sandbox for test orders)`,
  },
  prepare_not_authorized: {
    message: "This caller is not authorized to check product links, or the service is not configured for it.",
    recovery: "do not retry; ask Pivota to enable product-link purchases for this partner",
  },
  seller_excluded: {
    message: "This seller is not available through Pivota.",
    recovery: "do not start a purchase from this seller; offer the buyer another seller",
  },
  default: {
    message: "This selection could not be verified. Check the product link and variant.",
    recovery: "do not start a purchase for an unverified selection",
  },
});

// create_product_selection's thrown refusals, by reason (productSelectionTool.js). Store and catalog refusals are not
// thrown: they answer `status: "not_eligible"` with the reason. Nothing was created by any of these.
const SELECTION_REFUSAL_COPY = Object.freeze({
  agent_api_key_required: PREPARE_REFUSAL_COPY.agent_api_key_required,
  caller_credentials_rejected: PREPARE_REFUSAL_COPY.caller_credentials_rejected,
  agent_go_live_required: PREPARE_REFUSAL_COPY.agent_go_live_required,
  client_reference_used_for_another_product: {
    message: "This client_reference already names a selection for a different product URL.",
    recovery: "use a new client_reference for a different product; the same one always returns its first selection",
  },
  buyer_identity_unsupported: {
    message: "The signed-in buyer's identity is not one a product selection can be bound to.",
    recovery: "do not retry with this session; ask Pivota to check the partner's buyer sign-in",
  },
  default: {
    message: "The request was not valid for a product selection.",
    recovery: "send product_url, client_reference and market_country \"US\" only, as the schema describes",
  },
});

// create_basket's thrown refusals, by reason (basketTool.js). `line` names the 1-based item a refusal is about.
// Store refusals are not thrown: a store that fails leaves the basket (skipped, with its reason). Nothing was created.
const BASKET_REFUSAL_COPY = Object.freeze({
  agent_api_key_required: PREPARE_REFUSAL_COPY.agent_api_key_required,
  caller_credentials_rejected: PREPARE_REFUSAL_COPY.caller_credentials_rejected,
  agent_go_live_required: PREPARE_REFUSAL_COPY.agent_go_live_required,
  buyer_identity_unsupported: SELECTION_REFUSAL_COPY.buyer_identity_unsupported,
  agent_identity_unsupported: {
    message: "This agent's id cannot be bound to a basket link.",
    recovery: "do not retry; ask Pivota to check the partner's agent id",
  },
  client_reference_used_for_other_items: {
    message: "This client_reference already names a basket with different items.",
    recovery: "use a new client_reference for a different basket; the same one always returns its first basket",
  },
  unsupported_url: {
    message: "One product URL is not a store product page Pivota can check.",
    recovery: "send each product's own page URL (https://<store>/products/<handle>); detail.line names the item",
  },
  duplicate_item: {
    message: "The same product page (and variant) appears twice.",
    recovery: "send each product once and set its quantity; detail.line names the repeat",
  },
  too_many_stores: {
    message: "A basket holds products from at most 5 stores.",
    recovery: "split the products into baskets of at most 5 stores; detail.line names the first item over the limit",
  },
  default: {
    message: "The request was not valid for a basket.",
    recovery: "send items (1 to 20, each a product_url with an optional variant_id and quantity 1 to 10), "
      + "client_reference and market_country \"US\" only, as the schema describes",
  },
});

// Resolve flags on every listing and validation. Imports can precede configuration.
const linkStartTool = () => withProductLinks(startPurchaseToolDefinition(), guestBrowserGatewayOn());
const hostedLinkStartTool = () => withHostedShipping(linkStartTool());

// The hold below, ONLY while the product-link path is on (productLinkPurchaseEnabled: AGENT_PURCHASE_LINK_ENABLED and
// the orchestrated tool, read per call; src/agenpas/config.js urlPurchaseEnabled is the page's same rule). Off, a
// start_purchase or get_order answer is exactly as before, whatever `reconciliation_required` / `retry_allowed` say.
function heldForReconciliation(out) {
  return productLinkPurchaseEnabled(process.env) && reconciliationHold(out);
}

// A held purchase can still settle. Preserve the purchase, totals and polling cadence, while
// suppressing any stale action from either projection and never minting a new buyer link.
function reconciliationHold(out) {
  const parts = [out, out?.detail].filter(isPlainObject);
  const held = parts.some(p => p.reconciliation_required === true);
  if (!held && !parts.some(p => p.retry_allowed === false)) return false;
  for (const part of parts) {
    // Both signals suppress actions, but only the backend can confirm a hold.
    if (held) part.reconciliation_required = true;
    part.retry_allowed = false;
    for (const key of ["next_action", "action", "buyer_action", "requires_action", "buyer_step", "action_url",
      "continue_url", "agenpas_url", "hosted_url", "checkout_url", "redirect_url", "payment_url", "approval_url",
      "hosted_url_expires_at", "approval_deadline", "card_choice", "consent", "card_choice_required",
      "card_consent_required", "shipping_address_required"]) delete part[key];
    if (Object.hasOwn(part, "contact_reentry_required")) part.contact_reentry_required = false;
    if (Object.hasOwn(part, "retry_hint")) part.retry_hint = false;
    if (isPlainObject(part.outcome) && Object.hasOwn(part.outcome, "retry_hint")) part.outcome.retry_hint = false;
    if (out.state !== "completed" && part.terminal === true) part.terminal = false;
  }
  return true;
}

// --- what a partner never sees in a purchase answer ---------------------------------------------------------
//
// A partner is never told which payment provider runs its purchase. The backend's unified read names it four ways:
// `rail` (the provider's own name for the Reap rail), `executor`, and the rail's own id and state
// (`rail_purchase_id`, `rail_state`). Its `detail` is the rail's own body, so it carries that id and state again
// (`id`, `state`) and, on the Reap rail, keys named after the provider (`reap_quote_expires_at`, `reap_order_id`).
// Inside the gateway these decide the buyer's AgenPaz link and the reconciliation hold, so they are dropped only
// here, on the way out of start_purchase and get_order, after both. No partner-facing contract reads them: the
// purchase is `order_id`, `status`, `next_action`, `totals`, `poll_after_seconds` (docs/orchestrated-purchase-tool.md).
// The rail's buyer page in `next_action.action_url` / `detail.hosted_url` is kept: it is where the buyer acts.
export const PARTNER_HIDDEN_PURCHASE_FIELDS = Object.freeze(["rail", "executor", "rail_purchase_id", "rail_state"]);
const PROVIDER_NAMED_KEY = /(?:^|_)(?:reap|prava)(?:_|$)/i;
// The two code fields can name the provider in their VALUE (`reap_status_422`). The buyer page and the reconciliation
// hold read the backend's own spelling, so the code is renamed only on the way out: `partner_status_422`
// (partnerFacingCode, which the UCP checkout's "Reason:" sentence uses too).
const PROVIDER_CODE_FIELDS = Object.freeze(["last_error_code", "refusal_reason"]);

function hideProviderInCodes(target) {
  for (const field of PROVIDER_CODE_FIELDS) {
    if (typeof target[field] === "string") target[field] = partnerFacingCode(target[field]);
  }
}

/** The purchase answer as a partner receives it, changed in place (the sanitizer's own fresh copy). */
export function partnerPurchaseAnswer(out, { orderRead = false } = {}) {
  if (!isPlainObject(out)) return out;
  // Taken off every answer, whatever it is and whether or not the switch is on: only the checked copy in `after_sales`
  // may leave. Before the projection below, which rebuilds the answer without it.
  const storeSupport = out.store_support;
  delete out.store_support;
  out = orderTracking.projectOrderTracking(out, process.env.AGENPAZ_ORDER_TRACKING_ENABLED === "1",
    { orderRead });
  const railId = out.rail_purchase_id;
  const railState = out.rail_state;
  for (const field of PARTNER_HIDDEN_PURCHASE_FIELDS) delete out[field];
  for (const key of Object.keys(out)) if (PROVIDER_NAMED_KEY.test(key)) delete out[key];
  hideProviderInCodes(out);
  const detail = out.detail;
  if (isPlainObject(detail)) {
    for (const field of PARTNER_HIDDEN_PURCHASE_FIELDS) delete detail[field];
    for (const key of Object.keys(detail)) if (PROVIDER_NAMED_KEY.test(key)) delete detail[key];
    hideProviderInCodes(detail);
    // The rail's own id and state under the rail body's names: the same two facts as the fields above.
    if (detail.id !== undefined && (detail.id === railId || /^(?:rp|ap|sp)_[0-9a-f]{24}$/.test(String(detail.id)))) delete detail.id;
    if (detail.state !== undefined && railState !== undefined && detail.state === railState) delete detail.state;
  }
  // Last: the order-tracking projection above rebuilds the answer from its own list of fields.
  if (orderRead && placedPurchase(out)) {
    const contactsOn = process.env.AGENT_STORE_SUPPORT_CONTACT_ENABLED === "1";
    out.after_sales = afterSalesAnswer.storeAfterSales(isPlainObject(detail) ? detail.merchant_domain : undefined,
      contactsOn ? storeSupport : undefined, contactsOn);
  }
  return out;
}

// --- who handles a return or a refund -----------------------------------------------------------------------------
//
// The store that sold the order, always (safety-kernel/src/protocol/afterSalesAnswer.cjs). get_order says so, with the
// store's domain when the answer carries one, once there is an order to return: never on a purchase still under way, one
// that failed, or one whose outcome is still being checked. start_purchase's answers never carry it.
//
// `after_sales.contact` (the store's support email or contact page) rides on it for a rail purchase, only while
// AGENT_STORE_SUPPORT_CONTACT_ENABLED=1, read per call. Off, every answer is exactly as before.
//
// A storefront hand-off carries it once an order was observed at the store: the buyer bought on the store's own checkout.

/** A rail purchase that is placed, with nothing left to settle and no step left for the buyer. */
function placedPurchase(out) {
  return out.state === "completed" && ![out, out.detail].filter(isPlainObject)
    .some((part) => part.reconciliation_required === true || part.retry_allowed === false || part.next_action);
}

// The backend's order states and payment words (pivota-backend routes/agent_v2.py _order_state_from_row) that say the
// buyer has paid. A storefront hand-off's `status` is none of them, and its answer has no payment_status.
const PLACED_ORDER_STATUSES = new Set(["merchant_confirming", "confirmed", "partially_fulfilled", "fulfilled", "refund_pending", "refunded"]);
const PAID_PAYMENT_STATUSES = new Set(["paid", "completed", "succeeded", "refunded", "partially_refunded"]);

/** get_order's answer for an order this gateway's kernel placed (once paid) or a hand-off, with `after_sales`. */
function withPlacedOrderAfterSales(out) {
  if (!isPlainObject(out)) return out;
  if (out.source === "storefront_handoff") {
    return out.status === "seller_order_observed" ? { ...out, after_sales: afterSalesAnswer.storeAfterSales(out.handoff?.seller_host) } : out;
  }
  if (!PLACED_ORDER_STATUSES.has(out.status) && !PAID_PAYMENT_STATUSES.has(out.payment_status)) return out;
  return { ...out, after_sales: afterSalesAnswer.storeAfterSales() };
}

// --- identity ---------------------------------------------------------------------------------------------

// Resolve TRUSTED identity from server-verified context. user_ref may be pre-derived or come from verified
// OAuth claims. acp_session_id is the verified per-connection session the kernel binds quote↔order to — it is
// NOT fabricated here (a deterministic per-user fallback would collapse all of a user's sessions and defeat
// T7); the session layer must supply it. Malformed claims do not throw here — they leave user_ref undefined,
// which fails closed for user-scoped ops (USER_AUTH_REQUIRED) while leaving read-only ops anonymous.
function buildContext(sessionContext = {}) {
  let user_ref;
  try {
    if (nonEmpty(sessionContext.user_ref)) user_ref = sessionContext.user_ref.trim();
    else if (isPlainObject(sessionContext.claims)) user_ref = deriveUserRef(sessionContext.claims);
  } catch {
    user_ref = undefined;
  }
  const acp_session_id = nonEmpty(sessionContext.acp_session_id) ? sessionContext.acp_session_id.trim() : undefined;
  const agent_id = nonEmpty(sessionContext.agent_id) ? sessionContext.agent_id.trim() : undefined;

  const ctx = { user_ref, acp_session_id };
  if (agent_id) ctx.agent_id = agent_id;
  return ctx;
}

/**
 * The ATTESTED buyer fields (email/name) carried by the SERVER-VERIFIED claims, if any.
 *
 * The claims really are here: both live identity paths in src/server.js put the full verified JWT payload on
 * the session context — `buildOAuthCommerceCtx` (`claims`, from mcpOAuthResourceServer's `{user_ref, claims:
 * payload, scopes}`) and the `X-Agent-User-JWT` branch of `deriveStrictCommerceCtxAsync` (`claims:
 * verified.claims`). Before this, `buildContext` read `claims` only in the `else if` branch that fires when
 * `user_ref` is ABSENT — i.e. never on a signed-in request — so a verified buyer's own email was sitting one
 * field away from the door and being dropped, while a model-asserted `quote.customer_email` sailed through to
 * the receipt.
 *
 * `attested_email` is DELIBERATELY NOT derived from `user_ref`: ownership stays `iss|sub` and this changes
 * nothing about it. An unparseable/absent claims object yields `{}`, which simply means "nothing attested".
 */
function attestedBuyerFromSession(sessionContext = {}) {
  const claims = isPlainObject(sessionContext.claims) ? sessionContext.claims : null;
  if (!claims) return {};
  try {
    return attestedBuyerFromClaims(claims);
  } catch {
    return {};
  }
}

// --- params mapping (ALLOWLIST) ---------------------------------------------------------------------------
//
// Build a clean, minimal params object per op from ONLY the fields that op defines. This is stronger than
// stripping a denylist: extra money fields (a model-set refund amount), nested identity, and prototype-
// polluting keys (__proto__/constructor) all simply never get copied. Each field is read by OWN-property
// lookup, so a JSON `__proto__` entry cannot inject anything.

// --- declared-schema enforcement (native dialect) ---------------------------------------------------------
//
// The refusal half of the advertisement above: findUndeclaredArguments walks the SAME schema object that
// tools/list publishes, so what the door refuses is exactly what it advertises it refuses — there is no
// second field table to drift. See inputSchemaGuard.js for the walking rules and the prod incident that
// motivated this (a silently-dropped top-level price_max on recommend_products).

// "Did you mean" paths per tool, computed lazily from the declared schema (generic: a misplaced
// `customer_email` on create_checkout_session is pointed at `quote.customer_email`). recommend_products
// needs its own hint because `constraints` is free-form (additionalProperties as a typed subschema), so a
// misplaced constraint's name is — by design — declared nowhere the generic scan can find it.
const DECLARED_PATHS_BY_TOOL = new Map();
// Keyed by the op for its own schema, and by the schema object for a door's variant of it (`schemaOverride`).
function declaredPathsFor(op, schema) {
  const key = schema === INPUT_SCHEMAS[op.id] ? op.id : schema;
  if (!DECLARED_PATHS_BY_TOOL.has(key)) {
    DECLARED_PATHS_BY_TOOL.set(key, declaredPropertyPathsByName(schema));
  }
  return DECLARED_PATHS_BY_TOOL.get(key);
}

function assertDeclaredArguments(op, toolArgs, schemaOverride) {
  const schema = schemaOverride || INPUT_SCHEMAS[op.id];
  const violations = findUndeclaredArguments(schema, toolArgs);
  if (violations.length === 0) return;

  const declared = declaredPathsFor(op, schema);
  const parts = violations.map(({ path }) => {
    const leaf = path.replace(/\[\d+\]/g, "").split(".").pop();
    const elsewhere = (declared.get(leaf) || []).filter((p) => p !== path);
    return elsewhere.length > 0 ? `"${path}" (did you mean "${elsewhere[0]}"?)` : `"${path}"`;
  });
  // The observed live failure class: a hard constraint sent at the top level of recommend_products. Name the
  // correct envelope explicitly — a model that is told only "unknown argument" retries with a synonym and is
  // refused identically; one told the envelope fixes it in one retry.
  const constraintHint =
    op.id === "recommend_products" && violations.some(({ path }) => !path.includes("."))
      ? ' If this is a hard constraint (e.g. a price ceiling), send it inside `constraints`: {"constraints":{"price_max":40}}.'
      : "";
  const topLevelAllowed = Object.keys(schema.properties || {}).join(", ");
  throw new ToolValidationError(
    `${op.mcp}: unknown argument${violations.length > 1 ? "s" : ""} ${parts.join(", ")} — this tool's input ` +
      `schema declares additionalProperties:false, so undeclared arguments are refused rather than silently ` +
      `ignored.${constraintHint} Accepted top-level arguments: ${topLevelAllowed}.`,
  );
}

const QUOTE_KEYS = ["merchant_id", "discount_codes", "customer_email", "customer_name"];
const ITEM_KEYS = ["product_id", "sku_id", "variant_id", "quantity"];
const ADDR_KEYS = ["country", "city", "postal_code", "state", "address_line1", "address_line2", "name", "recipient_name", "phone"];

// --- THE MARKET A READ IS ANSWERED FOR (decision D-10) ------------------------------------------------------
//
// THE ONE PLACE each door resolves the request market. Every dialect (native /mcp, UCP) and the public tier reach
// the executor through `toParams`, so a market resolved here is the market every lane downstream sees: the search
// lanes and their live read, get_product's detail hop and live variant read, get_offers' currency filter, cart gate
// and live offer read, get_alternatives' graph read. A read that names no market (requestMarket.marketIsUnnamed:
// absent, null, blank) is sent downstream AS US and its answer carries `market_assumed`; a read that names one is
// passed exactly as before, valid or not, so a declared market's answer is byte-identical and an invalid one is
// refused (or ignored) exactly as it was. recommend_products takes no market at all: it is always answered for the
// US (its lane prices in USD), so its answer always says so; giving it a `market` is its own change (C-13).
const MARKET_READ_OPS = Object.freeze(["search_catalog", "get_product", "get_offers", "get_alternatives"]);
/** The market reads that refuse a sent non-string `market` up front (step 0b); get_offers answers it `market_invalid`. */
export const NON_STRING_MARKET_REFUSED_OPS = Object.freeze(MARKET_READ_OPS.filter((id) => id !== "get_offers"));
const ALWAYS_US_OPS = Object.freeze(["recommend_products"]);

/** True when this op's answer is decided for a market the request did not name. */
function marketAssumedFor(op, nativeArgs, { namedElsewhere = false } = {}) {
  if (ALWAYS_US_OPS.includes(op.id)) return true;
  if (!MARKET_READ_OPS.includes(op.id) || namedElsewhere) return false;
  return requestMarket.marketIsUnnamed(asObj(nativeArgs).market);
}

/** The answer, with `market_assumed` when its market was assumed. Never mutates `value` (it may be a cache entry). */
function withMarketAssumed(value, assumed, dialect) {
  if (!assumed || !isPlainObject(value)) return value;
  const out = { ...value, market_assumed: requestMarket.marketAssumedLabel() };
  // A UCP envelope the shaper built ({ ucp, ... }): the spec's own channel says it too, because `messages` is what
  // a UCP platform is obliged to read. Same text, one `info`.
  if (dialect === TOOL_DIALECTS.ucp && isPlainObject(value.ucp)) {
    out.messages = [...(Array.isArray(value.messages) ? value.messages : []), {
      type: "info", code: "market_assumed", path: "$", content: requestMarket.MARKET_ASSUMED_MESSAGE, content_type: "plain",
    }];
  }
  return out;
}

function toParams(op, toolArgs, { assumeMarket = false } = {}) {
  const a = asObj(toolArgs);
  // `assumeMarket` is decided by the caller (marketAssumedFor), so the cache key and the executor see one market.
  // An assumed market also travels as `market_assumed: true` (search and get_offers, the reads whose answers carry
  // backend-minted `/r` links): the backend keys its gates on the US it is sent, but must not stamp a link
  // `market_observed`, a claim that the buyer named it. It also keeps those answers out of the declared-US cache
  // entry, whose links say the opposite. A declared market adds nothing.
  const market = assumeMarket ? requestMarket.ASSUMED_MARKET : a.market;
  const assumedMember = assumeMarket ? { market_assumed: true } : {};
  switch (op.id) {
    case "search_catalog": {
      // Same limit the invoke route enforces (QUERY_TOO_LONG). Refused HERE so the agent gets an
      // actionable argument error: past this point a 400 from the route surfaces as the kernel's
      // retriable MERCHANT_UNAVAILABLE, and a retried over-long query is refused identically.
      const maxChars = queryLengthLimit.resolveSearchQueryMaxChars();
      if (typeof a.query === "string" && a.query.trim().length > maxChars) {
        throw new ToolValidationError(
          `${op.mcp}: \`query\` is ${a.query.trim().length} characters; the limit is ${maxChars}. ` +
            "Send the product, brand or need in a few words.",
        );
      }
      return { payload: { search: { ...pick({ ...a, market }, ["query", "merchant_id", "category", "price_min", "price_max", "currency", "market", "in_stock_only", "page", "page_size"]), ...assumedMember } } };
    }
    case "get_product":
      return {
        payload: {
          product: pick(a, ["merchant_id", "product_id", "sku_id"]),
          ...(Array.isArray(a.include) ? { include: a.include } : {}),
          ...(typeof market === "string" && market.trim() ? { market: market.trim() } : {}),
        },
        // The agent's own get_product: the executor may read variants live from the merchant
        // (localReads.live_product_read). Internal executor reads never set this.
        live_read: true,
      };
    case "get_alternatives":
      return { payload: pick({ ...a, market }, ["merchant_id", "product_id", "product_ref", "relation", "include_dupes", "market", "max_price_ratio", "limit"]) };
    case "get_offers":
      return {
        payload: {
          ...pick({ ...a, market }, ["merchant_id", "product_id", "product_group_id", ...(GET_OFFERS_VARIANT_ID ? ["variant_id"] : []), "currency", "market", "limit"]),
          ...assumedMember,
          // P5, read per call: picked only while GET_OFFERS_PARTNER_INPUT=on; makeGetOffers checks and forwards them.
          ...(getOffersPartnerInputOn() ? getOffersPartnerArgs(a) : {}),
        },
      };
    case "get_intel":
      return { payload: pick(a, ["merchant_id", "product_id", "product_ref", "pivota_signature_id"]) };
    case "recommend_products":
      // The guard above rejects malformed fields. Copy only bounded retail
      // attributes. Never pass nested request objects to the model.
      return {
        payload: {
          ...pick(a, ["need", "language", "limit"]),
          constraints: retailPrivacy.projectRetailConstraints(a.constraints),
        },
      };
    case "create_checkout_session":
      return { idempotency_key: str(a.idempotency_key), quote: pickQuote(a.quote) };
    case "update_checkout_session":
      return { idempotency_key: str(a.idempotency_key), session_id: str(a.session_id), quote: pickQuote(a.quote) };
    case "get_checkout_session":
      return { session_id: str(a.session_id) };
    case "complete_checkout_session":
      return {
        idempotency_key: str(a.idempotency_key),
        session_id: str(a.session_id),
        // opaque to the kernel — verified downstream by verifyPaymentAuthorization. Safe-cloned so a hostile
        // __proto__/constructor key can't pollute when the verifier inspects it.
        payment_authorization: a.payment_authorization === undefined ? undefined : safeClone(a.payment_authorization),
        shipping_address: pickAddress(a.shipping_address),
      };
    case "create_payment_link":
      return {
        idempotency_key: str(a.idempotency_key),
        session_id: str(a.session_id),
        customer_email: str(a.customer_email),
        shipping_address: pickAddress(a.shipping_address),
        return_url: str(a.return_url),
      };
    case "cancel_checkout_session":
      return { idempotency_key: str(a.idempotency_key), session_id: str(a.session_id), order_id: str(a.order_id) };
    case "get_order":
      return { order_id: str(a.order_id) };
    case "request_after_sales":
      return { idempotency_key: str(a.idempotency_key), status: pick(asObj(a.status), ["order_id", "requested_action", "reason"]) };
    default:
      return {};
  }
}

function pickQuote(q) {
  const src = asObj(q);
  const out = pick(src, QUOTE_KEYS);
  if (Array.isArray(src.items)) out.items = src.items.map((it) => pick(asObj(it), ITEM_KEYS));
  const addr = pickAddress(src.shipping_address);
  if (addr) out.shipping_address = addr;
  return out;
}

// An address is OPTIONAL but must be COMPLETE IF PRESENT — the shared rule, because the five required
// fields come from pivota-backend `_coerce_shipping_address` and are the same for every door. This refuses
// where the allowlist used to wave a partial address through to pricing (see the BUYER INTAKE note).
function pickAddress(addr) {
  return isPlainObject(addr) ? pickCompleteAddress(addr, { updateHint: 'the `update_checkout_session` tool' }) : undefined;
}

// --- BUYER INTAKE (shared with the ACP door) ---------------------------------------------------------------
//
// WHAT WAS WRONG. `toParams` above is a pure ALLOWLIST, and an allowlist is a filter, not a validator. It
// copies whatever named field arrived and asks nothing of it, so three defects were reachable on this door
// TODAY — measured through the real wiring, not inferred:
//
//   | tool args                          | body the backend received                                        |
//   |------------------------------------|------------------------------------------------------------------|
//   | no `customer_email`                | no `buyer_context` -> the session mints, then order-create 400s   |
//   |                                    | INVALID_BUYER_CONTEXT (agent_v2.py, UNCONDITIONAL)               |
//   | `items:[{sku_id:'s1'}]`            | `offer_refs` ENTIRELY ABSENT -> prices an EMPTY cart              |
//   | `items:[{product_id:'p1'}]`        | `offer_refs:[{product_id:'p1', variant_id:'p1'}]` -> the variant  |
//   |                                    | FORGED from the product id                                       |
//   | `customer_email:'model@evil.test'` | passed through even for a signed-in buyer whose credential       |
//   |                                    | attests a different address                                      |
//   | `shipping_address:{city:'London'}` | a partial destination priced for shipping/tax                    |
//
// The middle two are MONEY-CORRECTNESS bugs: the cart that gets priced is not the cart that was requested,
// and both fail SILENTLY with a 200. They are not left reachable to preserve a caller's convenience.
//
// WHY IT IS IMPORTED, NOT REIMPLEMENTED. Every rule here already existed at the ACP REST door (#1918).
// Writing a second copy would recreate the twin-drift class this project keeps paying for, so the rules moved
// into safety-kernel/src/protocol/buyerIntake.js and BOTH doors import them. There is exactly one definition
// of attested-wins precedence, of the required-address field set, and of the variant-resolution rule.
//
// WHAT THIS DOOR STILL OWNS: which of its ops carry a cart, and where in its params each field sits.

// Ops whose params carry a full quote (items + buyer + address). `update_checkout_session` is included
// because the executor routes create and update through the SAME `kernel.previewQuote` — an update RE-MINTS
// the snapshot rather than merging into it, so whatever the update body omits is DROPPED, not kept. Holding
// update to weaker intake than create would just move every defect one call to the right.
const QUOTE_INTAKE_OPS = Object.freeze(["create_checkout_session", "update_checkout_session"]);

/**
 * Apply the shared intake to an op's already-allowlisted params. Mutates `params` in place; THROWS a curated
 * PivotaCommerceError (surfaced by toToolError) on any refusal.
 */
async function applyBuyerIntake(op, params, attested = {}, resolveDefaultVariants, ctx = {}, emailBodyFields = ['quote.customer_email']) {
  if (QUOTE_INTAKE_OPS.includes(op.id)) {
    const quote = params.quote;
    // Items first: it is the cheapest refusal and the one that decides whether a read is even needed.
    // (`quote.items` absent -> QUOTE_REQUIRED/no_items, which is what closes the `quote:{}` hole that let an
    // update price a cart with no line items at all.)
    quote.items = normalizeCartItems(quote.items);
    // PRECEDENCE: attested first, ALWAYS. A caller-supplied `customer_email` can only fill a gap — it can
    // never override the address the buyer's own verified credential asserts, which is what stopped an agent
    // picking the receipt address for a signed-in buyer.
    // The accepted field name is the DIALECT's, not this door's: a UCP caller supplies it as
    // `checkout.buyer.email` and has no `quote` object at all.
    quote.customer_email = resolveBuyerEmail(attested.attested_email, [quote.customer_email], {
      acceptedBodyFields: emailBodyFields,
    });
    const customer_name = resolveBuyerName(attested.attested_name, [quote.customer_name]);
    if (customer_name) quote.customer_name = customer_name;
    else delete quote.customer_name;
    // LAST, because it is the only step that costs an upstream read: resolve a default variant for every item
    // that arrived without one. Items are mutated in place, so the RESOLVED id is what reaches pricing —
    // and a synthesised one never does.
    await resolveDefaultVariants(quote.items, quote.merchant_id, { user_ref: ctx.user_ref });
    return;
  }
  if (op.id === "create_payment_link") {
    // Guest hosted checkout: there may be no verified buyer at all, so a caller-supplied email is the NORMAL
    // source here and stays accepted. But when the session DOES carry an attested one, it wins — same rule,
    // same direction, and it breaks nobody (the field keeps its existing `required` status either way).
    params.customer_email = resolveBuyerEmail(attested.attested_email, [params.customer_email], {
      acceptedBodyFields: ['customer_email'],
    });
  }
  // complete_checkout_session needs nothing here: its only intake field is `shipping_address`, already held
  // to the shared completeness rule by pickAddress above — the same point at which the ACP door checks it.
}

// Copy ONLY the named own properties; never __proto__/constructor/prototype (defends against pollution).
function pick(src, keys) {
  const out = {};
  if (!isPlainObject(src)) return out;
  for (const k of keys) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (Object.prototype.hasOwnProperty.call(src, k) && src[k] !== undefined) out[k] = src[k];
  }
  return out;
}

// Deep clone an opaque object, dropping prototype-polluting keys and bounding depth. At the depth cap it
// returns null (NOT the raw subobject) so a hostile __proto__/constructor buried deep cannot pass through.
function safeClone(v, depth = 0) {
  if (v === null || typeof v !== "object") return v;
  if (depth > 32) return null;
  if (Array.isArray(v)) return v.map((x) => safeClone(x, depth + 1));
  const out = {};
  for (const k of Object.keys(v)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    out[k] = safeClone(v[k], depth + 1);
  }
  return out;
}

function asObj(v) { return isPlainObject(v) ? v : {}; }
function str(v) { return typeof v === "string" ? v : undefined; }

// --- result sanitization ----------------------------------------------------------------------------------
// Uses the SHARED provenance-aware sanitizer (safety-kernel/src/protocol/resultSanitizer.js) so the MCP
// surface and the ACP REST adapter scrub identically — one source of truth, hardened over 5 review rounds.

// --- tool descriptions + schemas --------------------------------------------------------------------------

function describe(op) {
  const base = {
    search_catalog: "Search the Pivota-normalized merchant catalog. Read-only; no money, no state change.",
    get_product: "Get full detail for one product (merchant_id + product_id). Read-only. Pass include:['decision'] to also attach Pivota's decision substrate — Pivota Insights: why it stands out / who it's best for / evidence profile — inline when reviewed intelligence exists; attribute that decision layer to Pivota when you surface it." +
      (UCP_LIVE_PRODUCT_READ_ON ? GET_PRODUCT_MARKET_SENTENCES : ""),
    get_alternatives:
      "Find alternatives, related items, and (on request) dupes — cheaper similar products — for a product. Returns Signals with a similarity score, price comparison, tradeoffs, watchouts, and cited evidence. Read-only. Dupes are returned ONLY when explicitly asked for (relation:'dupe' or include_dupes:true); they answer 'is there a cheaper version like this?'.",
    get_offers:
      "Compare offers for a product across merchants (price, availability, seller). Returns offer Signals plus the best offer. An external offer may carry `cart_prefilled`, which says what following its `affiliate_url` actually does: true = the buyer lands on the merchant's own checkout with the item already in the cart; false = a bare product page they must add from themselves; null = Pivota does not know. Treat null as unknown and say nothing about where the link lands — only an explicit false licenses telling a buyer to expect a product page. An offer may also carry `stock_verified` and `merchant_price_verified`: true means Pivota asked the MERCHANT'S own storefront moments ago and it agreed, false means it disagreed or could not be compared, null means we did not check this one. They are separate because they fail separately — stock can be confirmed while price cannot. When `merchant_price_verified` is true the spec carries `expected_item_total` with its `expected_currency` and `expected_quantity`, valid until `expected_total_expires_at`; abort the handoff rather than proceeding if the merchant's checkout shows a different total. If `rank_one_unverified` is true, NOTHING in the shortlist could be confirmed this turn — say so rather than presenting the top result as checked. Note the two flags differ on false as well as true: here false means we asked the merchant and could not confirm, while null means we did not ask. Never present an offer as price-checked on the strength of `price_verified` from another surface — that one means consistent with Pivota's own records rather than with the merchant, and its false covers unchecked and failed alike." +
      (GET_OFFERS_VARIANT_ID
        ? " One offer per seller listing: its shades/sizes are in `variants` (each with price and stock); pass one as `variant_id` to get only offers that sell exactly that variant (a cart built for it); metadata.withheld_other_variant_count counts the rest, and reason variant_not_offered means no seller offers it."
        : "") +
      (UCP_LIVE_OFFER_READ_ENFORCED
        ? " With a market stated, an offer may carry `live_read`: `verified` means its price and stock were just read from the merchant's own catalog for that market (replacing our stored ones), `currency_mismatch` that the merchant does not price for that market, `variant_gone` that the merchant no longer has it."
        : "") +
      " An offer whose stored price has not been read recently carries `price_stale: true`: relay its price only as last seen, never as the current price. `price_as_of`, when present, is when the price was last read (null = no read on record). When `metadata.best_price` is present, best_offer is the top-ranked fresh comparable offer (same item and size, one currency, not known out of stock), ranked by sellability, then primary seller, stock confidence, then price; it is not necessarily the lowest number. `best_price.offer_id: null` (best_offer null) means no offer has a fresh comparable price, so name no best price. `best_price.offers_resolve_offer_id` is diagnostic only (what the backend named); act on `best_price.offer_id`." +
      " Read-only; surfaces real cross-merchant competition only when it exists.",
    recommend_products:
      "Recommend products for a NEED stated in natural language (e.g. 'a gentle retinol for beginners under $40') — Pivota's prompt-level recommendation lane. Returns a ranked shortlist of recommendation Signals, each with the resolved catalog product (id, brand, title, price, url), why it fits, watchouts, and grounding; plus metadata.confidence_overall, missing_info (what else Pivota would need to know) and warnings. Each item also carries a `recommendation_id`, and the response a `metadata.recommendation_set_id`: opaque keys identifying this recommendation. Retain the `recommendation_id` of whatever you act on: it is how a purchase, a price change or a failure will be attributed to the recommendation that caused it, once the outcome endpoint ships. Use search_catalog when the buyer names a product; use this when they describe a need. Read `lane_confidence` for per-item certainty: it is the lane's own confidence in the product, NOT a measure of how well the product answers your need — nothing on that path reads your need, so an off-vertical need that slips the gate below can still come back at `lane_confidence: high`. Judge relevance yourself. Read `lane_confidence.basis` (and `metadata.confidence_basis`) before trusting the band at all: `lane_confidence.basis` is PER ITEM, and a single shortlist can mix them: `model_self_report` means that item's number is the model's own estimate of it; `positional` means the lane has NO certainty estimate for that item — the underlying score was the item's POSITION in the list, not a judgement about it — and its band is null. `metadata.confidence_basis` describes the ANSWER as a whole and `metadata.confidence_overall` is null when that is `positional`. A null band usually means unmeasured rather than low — with one exception: a row that breaches a `price_max` you set is downgraded to `low` even on a positional answer, because that IS a measurement, and it carries `constraint_violations`. `catalog_rebound` means grounding selected a different catalog product; the original product’s confidence and evidence were discarded, so the new product’s band is null unless a price violation independently downgrades it. `basis` also takes `ungrounded` (the lane named a product it could not resolve) and `none`/`unknown`. (`fit` is a DEPRECATED alias carrying the identical value and will be removed; migrate to `lane_confidence`.) THIS DOOR SERVES SKINCARE (INCLUDING BODY CARE), MAKEUP AND FRAGRANCE: the prompt it loads allows all three, and the request the model reads is framed as a beauty request to match. If a makeup or fragrance need ever comes back empty with a reason citing skincare, that framing is off: route it to `search_catalog`. Measured against the live door on 2026-10-14: bronzer, foundation, blush, lipstick and eau-de-toilette needs each came back with products. A MAKEUP OR FRAGRANCE ITEM IS NEVER A `catalog_rebound`. Those needs turn on shade, finish or scent, and a substituted product was never checked against any of them. So a makeup or fragrance item from the model is the catalog product the model itself picked, by its catalog id. When the catalog does not carry the product the model chose, the item is withheld, and its name appears in `metadata.unresolved_archetypes`. Earlier probes on 2026-10-14 returned a lip balm for a bronzer need, a perfume named 'Blush' for a blush need, a heavy parfum for a light floral one and a nude lipstick for a red one, all as rebound rows. A makeup or fragrance shortlist can therefore be shorter than a skincare one. A `catalog_rebound` row is always face or body skincare. Grounding substitutes only when the catalog files the product under a skincare kind compatible with the one asked for. Where the catalog's filing is missing or too coarse to name a kind, the product's own category, type and title must name a compatible kind and contradict none. Nothing is substituted when your need asks for a makeup, fragrance, lash or brow product (a setting spray, body mist or lash serum counts), or when the model's item or the candidate names makeup, fragrance, hair, lips, lashes, brows, nails or self-tan. Grounding does not copy the requested type onto the row's `product_type` or `category`. It is still not the product the model chose, and nothing assessed it against the rest of the need, so read its title before presenting it. When the buyer needs a specific shade, use `search_catalog`. Haircare, beauty tools, brushes, sponges, devices and anything outside beauty are not covered, and answer empty with a stated reason. Two further limits on what an empty answer means: the category rules bind the MODEL-AUTHORED path only, and this lane can also answer straight from the catalog, which reads no prompt at all — read `metadata.confidence_basis`, where `positional` means the catalog path answered and nothing consulted those rules; and an empty answer is returned only where the model STATES a reason, since a bare empty answer is treated as a gap the catalog may fill. Detection of off-vertical needs is best-effort, not exhaustive: a RECOGNISED off-vertical need answers with an empty shortlist and `metadata.products_empty_reason: 'off_vertical'`, but an unrecognised one may still come back with beauty products — so check that the shortlist actually matches the need before presenting it. Every returned item IS a catalog product with a non-null `product_id`: that one holds unconditionally, and products the lane named but could not resolve are never returned as items — they appear only as plain text in `metadata.unresolved_archetypes`, and are not buyable. Read-only; calls an external decision service (several seconds); results are not cached and may vary between calls on purpose. Attribute the reasoning to Pivota when you surface it.",
    get_intel:
      "Get Pivota's decision substrate for a product — why it stands out, who it's best for, and its evidence profile — as a reviewed 'decision' Signal (Pivota Insights) with cited provenance. This is Pivota's verified product decision intelligence; attribute it to Pivota (e.g. 'per Pivota Insights') when you surface it. Read-only; returns nothing rather than fabricating when no reviewed intelligence exists.",
    create_checkout_session:
      "Open a checkout session: returns a server-LOCKED quote (line items, tax, shipping, currency, merchant-of-record, total, expires_at) as the session. The total is the only authoritative charge amount; the model cannot set it. Requires sign-in + an idempotency_key. Each item needs a product_id (a sku_id alone cannot be priced); variant_id is optional and resolved server-side, and the call is refused rather than guessed if that is ambiguous. A buyer email is required unless the signed-in buyer's credential attests one — an attested address always wins over anything you supply. A shipping_address is optional but must be complete if given.",
    update_checkout_session:
      "Re-quote a checkout session after a change (address, items). Returns a fresh locked session. Requires sign-in + an idempotency_key. Send the COMPLETE quote: an update re-mints the locked snapshot rather than merging into it, so anything omitted is dropped, and the same item/buyer/address rules as create apply.",
    get_checkout_session: "Read a checkout session (the locked quote) you own. Read-only.",
    complete_checkout_session:
      "Complete the checkout: verifies the buyer's payment authorization (delegated token / AP2 mandate) bound to the session total, then places the order and charges ONCE. Requires sign-in, an idempotency_key, and payment_authorization. Surface any requires_action (redirect_url/qr/instructions) verbatim; never fabricate payment URLs or statuses.",
    create_payment_link:
      "Turn a checkout session into a HOSTED payment page (Stripe Checkout) and return its URL for the buyer to pay on — guest checkout with just an email, no sign-in. Does NOT charge and does NOT need a payment_authorization; the buyer authorizes by paying on the page. Surface the returned checkout_url verbatim; never fabricate it. Requires an idempotency_key.",
    cancel_checkout_session: "Cancel a checkout session / unpaid order you own. Requires sign-in + an idempotency_key.",
    get_order:
      "Track an order you own. Read-only. Also use it when the buyer asks about a return, refund, exchange or a problem with a placed order: after_sales says the store that sold it handles these, and names the store when known. Pivota cannot request them.",
    request_after_sales:
      "Request an after-sales action (e.g. refund) on an order you own. Only actions the merchant supports are honored. Requires sign-in + an idempotency_key.",
  };
  return base[op.id] || `${op.id} (${op.capability})`;
}

// `minLength` is the runtime minimum itself (buyerIntake.js), imported so the two cannot drift.
const IDEMPOTENCY = { type: "string", minLength: IDEMPOTENCY_KEY_MIN_LENGTH, description: `Client-generated unique key; a replay returns the original result, never a duplicate. ${IDEMPOTENCY_KEY_LENGTH_SENTENCE}` };
const ADDRESS = {
  type: "object",
  properties: {
    country: { type: "string" }, city: { type: "string" }, postal_code: { type: "string" },
    state: { type: "string" }, address_line1: { type: "string" }, address_line2: { type: "string" },
    name: { type: "string" }, recipient_name: { type: "string" }, phone: { type: "string" },
  },
  additionalProperties: false,
  description:
    "Optional — but COMPLETE if supplied: name (or recipient_name), address_line1, city, postal_code and country are all required together, because order creation requires them. A partial address is refused rather than priced against a destination the order will be rejected for.",
};

// The cart shape, shared by create and update because the runtime intake is shared. Every `description`
// below states a rule the door actually ENFORCES — a schema that advertises less than the door checks is how
// a model learns to send a body it will be refused for.
const QUOTE_SCHEMA = {
  type: "object", required: ["merchant_id", "items"], additionalProperties: false,
  properties: {
    merchant_id: { type: "string" },
    items: {
      type: "array", minItems: 1, maxItems: 50,
      // What no schema keyword can say about the lines as a set (buyerIntake.js `assertNoDuplicateLines`).
      description: DUPLICATE_LINES_SENTENCE,
      items: {
        type: "object", required: ["product_id", "quantity"], additionalProperties: false,
        properties: {
          product_id: { type: "string", description: "REQUIRED. A sku_id alone cannot be priced and is refused." },
          sku_id: { type: "string" },
          variant_id: {
            type: "string",
            description:
              "The exact option the buyer chose. Optional: omitted, the server resolves the product's default variant and REFUSES if that is ambiguous (more than one variant) or impossible. A variant id is never guessed or derived from product_id.",
          },
          // The per-line ceiling the door enforces (buyerIntake.js), imported rather than restated.
          quantity: { type: "integer", minimum: 1, maximum: MAX_LINE_QUANTITY },
        },
      },
    },
    discount_codes: { type: "array", items: { type: "string" } },
    customer_email: {
      type: "string",
      description:
        "Buyer's email for the order/receipt. REQUIRED unless the signed-in buyer's verified credential already carries one — in which case the ATTESTED address is used and this field is ignored. Never assert an address on the buyer's behalf.",
    },
    customer_name: { type: "string", description: "Ignored when the verified credential attests a name." },
    shipping_address: ADDRESS,
  },
};

// Model-facing input schemas. Identity (user_ref/acp_session_id/agent_id) is intentionally ABSENT — it is
// supplied by the verified session, not the model.
const INPUT_SCHEMAS = Object.freeze({
  search_catalog: {
    type: "object", additionalProperties: false,
    properties: {
      query: { type: "string", maxLength: queryLengthLimit.resolveSearchQueryMaxChars() }, merchant_id: { type: "string" }, category: { type: "string" },
      price_min: { type: "number" }, price_max: { type: "number" }, currency: { type: "string" }, market: { type: "string", description: "Buyer country (ISO 3166-1 alpha-2). Absent, the search is answered for a US buyer and the answer carries `market_assumed`." },
      in_stock_only: { type: "boolean" }, page: { type: "integer", minimum: 1 },
      page_size: { type: "integer", minimum: 1, maximum: 50 },
    },
  },
  get_product: {
    type: "object", required: ["merchant_id", "product_id"], additionalProperties: false,
    properties: {
      merchant_id: { type: "string" }, product_id: { type: "string" }, sku_id: { type: "string" },
      include: {
        type: "array",
        items: { type: "string", enum: ["decision"] },
        description: "Optional add-ons. 'decision' attaches the inline why/fit/evidence decision block when reviewed intelligence exists.",
      },
      ...(UCP_LIVE_PRODUCT_READ_ON
        ? {
            market: {
              type: "string",
              description: "The buyer's market, ISO-3166-1 alpha-2 (US, SG, GB, ...). State it only when you know it: variant prices and stock may then be read live from the merchant for that market. Without it the product is answered, and read live, for a US buyer, and the answer carries `market_assumed`; a market is never inferred from a listing's currency, and a market Pivota does not price is not read at all.",
            },
          }
        : {}),
    },
  },
  get_alternatives: {
    type: "object", additionalProperties: false,
    properties: {
      merchant_id: { type: "string" }, product_id: { type: "string" },
      product_ref: { type: "string", description: "Optional canonical ref (sig_… / url) if the agent already has it." },
      relation: { type: "string", enum: ["competitive_alternative", "niche_specialist", "related_product", "dupe"] },
      include_dupes: { type: "boolean", description: "Include cheaper similar products (dupes). Off by default." },
      market: { type: "string" },
      max_price_ratio: { type: "number", description: "Cap candidate/anchor price ratio, e.g. 1.0 → only equal-or-cheaper." },
      limit: { type: "integer", minimum: 1, maximum: 20 },
    },
  },
  get_offers: {
    type: "object", additionalProperties: false,
    properties: {
      merchant_id: { type: "string" }, product_id: { type: "string" },
      product_group_id: { type: "string", description: "Prefer `product_id`. Accepted here only as the product's signature id from search_catalog or get_product (sig_ followed by 32 hex characters), which is then looked up as the product_id; any other value is answered with no offers, reason product_group_id_not_product_id. Ignored when `product_id` is given." },
      currency: { type: "string" },
      ...(GET_OFFERS_VARIANT_ID
        ? { variant_id: { type: "string", description: "One option of a seller's listing (from an offer's `variants`), for that variant's own offer and cart." } }
        : {}),
      market: { type: "string", description: "The buyer's market, ISO-3166-1 alpha-2 (US, SG, JP, ...). State it only when you know it: offers and their cart links are then decided for that market, and only offers priced in that market's currency are returned (metadata.withheld_other_currency_count counts the rest; a market Pivota prices nothing in returns no offers, reason market_not_priced). Absent, the offers are decided for a US buyer (USD offers, US cart links), and the answer carries `market_assumed`." },
      limit: { type: "integer", minimum: 1, maximum: 10 },
    },
  },
  get_intel: {
    type: "object", additionalProperties: false,
    properties: {
      merchant_id: { type: "string" }, product_id: { type: "string" },
      product_ref: { type: "string", description: "Optional canonical ref (sig_… / url) if the agent already has it." },
      pivota_signature_id: { type: "string", description: "Optional Pivota signature, if known, to improve the intel match." },
    },
  },
  recommend_products: {
    type: "object", required: ["need"], additionalProperties: false,
    properties: {
      need: { type: "string", minLength: 1, maxLength: 500, description: "The buyer's need in their own words — goal, context, concerns. Not a product name." },
      constraints: {
        type: "object", additionalProperties: { type: ["string", "number", "boolean", "array"] },
        description: "Optional hard constraints as label → value, e.g. {price_max:40, skin_type:'sensitive', avoid:['fragrance'], texture:'gel'}. Up to 8; rendered into the ask verbatim. A price ceiling is ENFORCED deterministically against the catalog price only when sent as a NUMBER under price_max (or max_price/budget), optionally with currency:'USD'; a prose budget like 'under $40' is only a hint to the model and cannot be checked.",
      },
      language: { type: "string", enum: ["EN", "CN"], description: "Language of the need and of the reasoning in the answer. Default EN." },
      limit: { type: "integer", minimum: 1, maximum: 10, description: "Max recommendations to return (default 5)." },
    },
  },
  create_checkout_session: {
    type: "object", required: ["idempotency_key", "quote"], additionalProperties: false,
    properties: {
      idempotency_key: IDEMPOTENCY,
      quote: QUOTE_SCHEMA,
    },
  },
  update_checkout_session: {
    type: "object", required: ["idempotency_key", "session_id", "quote"], additionalProperties: false,
    properties: {
      idempotency_key: IDEMPOTENCY,
      session_id: { type: "string" },
      // The SAME schema as create, not an opaque `{additionalProperties:true}` object. An update RE-MINTS the
      // quote snapshot through the same kernel.previewQuote — it does not merge into the old one — so an
      // update body is held to exactly the create rules at runtime. Advertising a looser shape than the door
      // enforces is how a model learns to send a partial quote and get a refusal it was told was legal.
      quote: QUOTE_SCHEMA,
    },
  },
  get_checkout_session: {
    type: "object", required: ["session_id"], additionalProperties: false,
    properties: { session_id: { type: "string" } },
  },
  complete_checkout_session: {
    type: "object", required: ["idempotency_key", "session_id", "payment_authorization"], additionalProperties: false,
    properties: {
      idempotency_key: IDEMPOTENCY,
      session_id: { type: "string", description: "The checkout session (locked quote) id to complete." },
      payment_authorization: {
        type: "object", additionalProperties: true,
        description: "The delegated payment token / AP2 mandate the agent obtained. Verified server-side against the session total; never trusted blindly.",
      },
      shipping_address: ADDRESS,
    },
  },
  create_payment_link: {
    type: "object", required: ["idempotency_key", "session_id", "customer_email"], additionalProperties: false,
    properties: {
      idempotency_key: IDEMPOTENCY,
      session_id: { type: "string", description: "The checkout session (locked quote) id to turn into a hosted payment page." },
      customer_email: { type: "string", description: "Buyer's email for the receipt/checkout. Contact only — NOT identity or payment authority." },
      shipping_address: ADDRESS,
      return_url: { type: "string", description: "Optional URL to return the buyer to after they pay." },
    },
  },
  cancel_checkout_session: {
    type: "object", required: ["idempotency_key"], additionalProperties: false,
    properties: {
      idempotency_key: IDEMPOTENCY,
      session_id: { type: "string" },
      order_id: { type: "string" },
    },
  },
  get_order: {
    type: "object", required: ["order_id"], additionalProperties: false,
    properties: { order_id: { type: "string" } },
  },
  request_after_sales: {
    type: "object", required: ["idempotency_key", "status"], additionalProperties: false,
    properties: {
      idempotency_key: IDEMPOTENCY,
      status: {
        type: "object", required: ["order_id", "requested_action"], additionalProperties: false,
        properties: {
          order_id: { type: "string" },
          requested_action: { type: "string", enum: ["refund", "return", "exchange", "support"] },
          reason: { type: "string" },
        },
      },
    },
  },
});

// MCP tool annotations (behavior hints). Correct annotations are OpenAI's most-cited rejection cause:
// readOnlyHint (no external changes), destructiveHint (create/update/delete/post/send), openWorldHint
// (interacts with external systems/accounts). We derive a base from the canonical op's `mutating` flag and
// override the exceptions. NOTE: the MCP default for openWorldHint is TRUE when absent, so read tools MUST
// set it explicitly false. `title` is a short human-readable label.
const TOOL_TITLES = Object.freeze({
  search_catalog: "Search products",
  get_product: "Get product detail",
  get_intel: "Get product intelligence",
  recommend_products: "Recommend products for a need",
  get_alternatives: "Find alternatives",
  get_offers: "Compare offers",
  get_checkout_session: "Get checkout session",
  get_order: "Track order",
  create_checkout_session: "Start checkout",
  update_checkout_session: "Update checkout",
  complete_checkout_session: "Complete checkout and pay",
  create_payment_link: "Create payment link",
  cancel_checkout_session: "Cancel checkout",
  request_after_sales: "Request after-sales",
});
// Per-op deviations from the mutating/read base.
const ANNOTATION_OVERRIDES = Object.freeze({
  get_order: { openWorldHint: true }, // reads an order's status from the merchant's system
  recommend_products: { openWorldHint: true, idempotentHint: false }, // calls the external decision service; answers may vary on purpose
  create_checkout_session: { destructiveHint: false }, // additive: mints a quote, destroys nothing
  update_checkout_session: { destructiveHint: false }, // additive re-quote
  create_payment_link: { destructiveHint: false }, // mints a hosted payment page; charges nothing itself
});

function annotationsFor(op) {
  const base = op.mutating
    ? { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    : { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  return Object.freeze({
    title: TOOL_TITLES[op.id] || op.mcp,
    ...base,
    ...(ANNOTATION_OVERRIDES[op.id] || {}),
  });
}

function definitionsFor(ops, { nameOf, schemaOf, describeOf }) {
  return Object.freeze(ops.map((op) => {
    const inputSchema = schemaOf(op);
    if (!inputSchema) {
      // A tool published with no input schema teaches a platform nothing about what to send, which is the
      // same failure mode as publishing the WRONG schema. Fail at construction rather than at a live call.
      throw new Error(`commerceToolSurface: no input schema for operation "${op.id}"`);
    }
    return Object.freeze({
      name: nameOf(op),
      description: describeOf(op),
      inputSchema,
      annotations: annotationsFor(op),
    });
  }));
}

export const commerceToolDefinitions = definitionsFor(COMMERCE_OPERATIONS, {
  nameOf: (op) => op.mcp,
  schemaOf: (op) => INPUT_SCHEMAS[op.id],
  describeOf: describe,
});

// Tools no door lists, though a call by name is still answered (an agent holding an older list, or its own copy of our
// docs): the operations the contract refuses permanently. request_after_sales: no order on any rail can be refunded,
// returned or exchanged through Pivota; the store handles it (safety-kernel/src/protocol/afterSalesAnswer.cjs), so
// listing it promised a buyer something no call could do. `commerceToolDefinitions` keeps every tool the surface answers.
export const UNLISTED_COMMERCE_TOOLS = Object.freeze(COMMERCE_OPERATIONS.filter((op) => op.refusalOnly).map((op) => op.mcp));

/** The tools a door lists, before its flags add or reword any. */
export const listedCommerceToolDefinitions = Object.freeze(commerceToolDefinitions.filter((tool) => !UNLISTED_COMMERCE_TOOLS.includes(tool.name)));

// recommend_products' reviewed ingredient exclusion (gw#2582) is DARK unless
// AGENT_RECOMMEND_INGREDIENT_EXCLUSION_ENABLED (src/agentSignals/recommendIngredientExclusionFlag.js, read per
// `tools/list`). Off, the tool is declared exactly as before that change: `avoid` is a model hint, and no agent is
// told an ingredient "was absent". On, the declaration carries these two edits and nothing else. The declarations
// above stay the flag-off ones, so every list that does not go through a surface's `tools` is unchanged.
export const RECOMMEND_INGREDIENT_EXCLUSION_DESCRIPTION =
  " For an explicit ingredient exclusion, pass constraints.avoid as a list of names. For each returned product, say the requested ingredient was absent from its current reviewed US ingredient list. This check covers named ingredients on the label; trace contaminants and cross-contact remain unverified. Read ingredient_exclusion_verification for withheld counts and no_verified_ingredient_matches for an empty result caused by this check.";
export const RECOMMEND_INGREDIENT_EXCLUSION_CONSTRAINTS_DESCRIPTION =
  "Optional constraints, e.g. {price_max:40, skin_type:'sensitive', avoid:['snail mucin'], texture:'gel'}. Send explicit ingredient exclusions in avoid as up to 8 named ingredients. The shortlist requires current reviewed US formula evidence for each exclusion and may be empty. Unsupported ingredient names are reported as unverified. Send a numeric price_max (or max_price/budget) for a deterministic price check. Other constraints guide the model.";
// The sentence goes in just before the closing read-only/attribution sentences, where gw#2582 put it.
const RECOMMEND_DESCRIPTION_CLOSING = " Read-only; calls an external decision service";

function withRecommendIngredientExclusion(tool) {
  if (tool.name !== "recommend_products") return tool;
  const at = tool.description.lastIndexOf(RECOMMEND_DESCRIPTION_CLOSING);
  const constraints = tool.inputSchema?.properties?.constraints;
  if (at < 0 || !constraints) throw new Error("commerceToolSurface: recommend_products declaration lost its ingredient exclusion anchors");
  return Object.freeze({
    ...tool,
    description: tool.description.slice(0, at) + RECOMMEND_INGREDIENT_EXCLUSION_DESCRIPTION + tool.description.slice(at),
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        constraints: { ...constraints, description: RECOMMEND_INGREDIENT_EXCLUSION_CONSTRAINTS_DESCRIPTION },
      },
    },
  });
}

// --- get_offers: a product named by gtin / product_url / product (P5) ----------------------------------------
//
// GET_OFFERS_PARTNER_INPUT=off (default) | authenticated | on (src/agentSignals/getOffersPartnerInput.js), read per call. Off, the
// declaration, the schema the door enforces and the params are exactly what they were: the three arguments are
// undeclared (so refused as unknown, as before) and never picked. On, get_offers declares them, says what each
// means and that only an exact match is answered, and picks them for makeGetOffers, which checks them (the
// backend's rules) and forwards them only when no product_id / product_group_id is given.
function getOffersPartnerInputOn() {
  return offersPartnerAccess.enabled();
}

const GET_OFFERS_PARTNER_INPUT_SCHEMA = Object.freeze({
  ...INPUT_SCHEMAS.get_offers,
  properties: { ...INPUT_SCHEMAS.get_offers.properties, ...getOffersPartnerInput.INPUT_SCHEMA_PROPERTIES },
});

function withGetOffersPartnerInput(tool) {
  if (tool.name !== "get_offers") return tool;
  return Object.freeze({
    ...tool,
    description: tool.description + getOffersPartnerInput.DESCRIPTION_SENTENCE,
    inputSchema: GET_OFFERS_PARTNER_INPUT_SCHEMA,
  });
}

// The partner arguments, by own property. `product` is copied as its three named members when it is an object,
// and passed as sent otherwise so makeGetOffers refuses it by name (`product_invalid`) rather than dropping it.
function getOffersPartnerArgs(a) {
  const out = pick(a, ["gtin", "product_url"]);
  if (Object.prototype.hasOwnProperty.call(a, "product")) {
    out.product = isPlainObject(a.product) ? pick(a.product, ["brand", "title", "variant_title"]) : a.product;
  }
  return out;
}

/**
 * Tool declarations for the UCP `tools/list` dialect (evidenced spec names only).
 *
 * The SCHEMAS AND DESCRIPTIONS ARE THE UCP ONES, not the native ones. Until step 3 this projection reused
 * `INPUT_SCHEMAS`, so `create_checkout` advertised `required: ["idempotency_key","quote"]` — fields a UCP
 * platform never sends. The names resolved and the arguments did not, which is the same
 * "advertised but not executable" defect one layer down. Both now come from ucpArgumentAdapter.js, which
 * defines each schema next to the mapper that consumes it.
 */
export const ucpCommerceToolDefinitions = definitionsFor(UCP_COMMERCE_OPERATIONS, {
  nameOf: (op) => op.ucpTool,
  schemaOf: (op) => UCP_INPUT_SCHEMAS[op.id],
  describeOf: (op) => UCP_TOOL_DESCRIPTIONS[op.id],
});

/**
 * The UCP declarations for THIS env — three memoized variants, the adapter's (`ucpInputSchemasFor`):
 * `ucpCommerceToolDefinitions` while the Reap lane is off; with the lane on, create_checkout also advertises
 * `checkout.reap` (the expected seller); with offer codes armed (`reapOfferCodesEnabled`), also
 * `checkout.discounts`.
 */
function ucpDefinitionsForEnv(env) {
  return definitionsFor(UCP_COMMERCE_OPERATIONS, {
    nameOf: (op) => op.ucpTool,
    schemaOf: (op) => ucpInputSchemasFor(env)[op.id],
    describeOf: (op) => ucpToolDescriptionsFor(env)[op.id],
  });
}
const ucpCommerceToolDefinitionsLane = ucpDefinitionsForEnv({ REAP_AGENTIC_LANE_ENABLED: "1" });
const ucpCommerceToolDefinitionsArmed = ucpDefinitionsForEnv({ REAP_AGENTIC_LANE_ENABLED: "1", REAP_AGENTIC_CART_LINK_LANE_ENABLED: "1" });
// Storefront discount codes on (`storefrontDiscountCodesEnabled`): the adapter's storefront-code variants, one per
// Reap-dial combination, memoized on first use. Off, the three lists above are returned exactly as before.
const UCP_STOREFRONT_CODE_DEFINITIONS = new Map();
function storefrontCodeDefinitions(env) {
  const key = `${reapOfferCodesEnabled(env)}|${reapAgenticCreateEnabled(env)}`;
  if (!UCP_STOREFRONT_CODE_DEFINITIONS.has(key)) UCP_STOREFRONT_CODE_DEFINITIONS.set(key, ucpDefinitionsForEnv(env));
  return UCP_STOREFRONT_CODE_DEFINITIONS.get(key);
}
export function ucpCommerceToolDefinitionsFor(env = process.env) {
  const base = storefrontDiscountCodesEnabled(env)
    ? storefrontCodeDefinitions(env)
    : reapOfferCodesEnabled(env)
      ? ucpCommerceToolDefinitionsArmed
      : reapAgenticCreateEnabled(env) ? ucpCommerceToolDefinitionsLane : ucpCommerceToolDefinitions;
  return ucpGetProductForwardMarketEnabled(env) ? withUcpGetProductMarket(base) : base;
}

// AgenPas consent on the Reap route: create_checkout with one more sentence. Memoized per base list.
const UCP_REAP_CONSENT_DEFINITIONS = new Map();
function withUcpReapConsentSentence(base) {
  if (!UCP_REAP_CONSENT_DEFINITIONS.has(base)) {
    UCP_REAP_CONSENT_DEFINITIONS.set(base, Object.freeze(base.map((def) => (def.name === "create_checkout"
      ? Object.freeze({ ...def, description: `${def.description} ${AGENPAS_UCP_REAP_CONSENT_SENTENCE}` })
      : def))));
  }
  return UCP_REAP_CONSENT_DEFINITIONS.get(base);
}

// UCP_GET_PRODUCT_FORWARD_MARKET: the same declarations with get_product's `catalog.context.address_country`
// declared and described (ucpArgumentAdapter reads it into the native `market`). Memoized per base list.
const UCP_GET_PRODUCT_MARKET_DEFINITIONS = new Map();
function withUcpGetProductMarket(base) {
  if (!UCP_GET_PRODUCT_MARKET_DEFINITIONS.has(base)) {
    UCP_GET_PRODUCT_MARKET_DEFINITIONS.set(base, Object.freeze(base.map((def) => (def.name === "get_product"
      ? Object.freeze({ ...def, description: UCP_GET_PRODUCT_MARKET_DESCRIPTION, inputSchema: UCP_GET_PRODUCT_MARKET_INPUT_SCHEMA })
      : def))));
  }
  return UCP_GET_PRODUCT_MARKET_DEFINITIONS.get(base);
}

// UCP's own rejection code for a code this checkout did not apply (`dev.ucp.shopping.discount`, "Rejected
// codes communicated via messages[]"). CONSTANT text; the code itself is never echoed.
export const DISCOUNT_CODE_NOT_APPLIED_MESSAGE = Object.freeze({
  type: "warning",
  code: "discount_code_invalid",
  path: DISCOUNT_CODE_PATH,
  content: "The offer code was NOT applied: offer codes are honoured only when a checkout fulfilled through our payment partner is CREATED, and this answer is not one. The total shown has no discount from it.",
  content_type: "plain",
});

// The same notice while storefront checkouts also take codes: the Reap-only wording would be false then. (A Reap
// checkout never carries it: the Reap lane refuses a code it will not forward, before creating anything.)
export const DISCOUNT_CODE_NOT_APPLIED_ANY_LANE_MESSAGE = Object.freeze({
  ...DISCOUNT_CODE_NOT_APPLIED_MESSAGE,
  content: "The offer code was NOT applied: codes are honoured only when a checkout is CREATED through our payment partner or priced by a seller's own storefront that accepts codes, and this answer is neither. The total shown has no discount from it.",
});

/**
 * A create_checkout that CARRIED a code and whose answer is not a Reap checkout (the lane declined, a native or
 * storefront row, a refusal the lane fell through on) says so, once: before offer codes this door REFUSED the
 * field, so silently opening a checkout without the discount would be a regression the buyer pays for. An
 * answer that already speaks about the code (the lane's own hint) is left as it is.
 */
function withDiscountNotice(name, args, out) {
  // update_checkout too (S2): the discount capability is advertised, so a platform may send a code on an update
  // -- where it is never applied (codes are set at creation only), and the answer says so.
  if ((name !== "create_checkout" && name !== "update_checkout") || reapOfferCode(args) === undefined) return out;
  if (!isPlainObject(out)) return out;
  if (typeof out.id === "string" && out.id.startsWith(REAP_CHECKOUT_ID_PREFIX)) return out;
  const messages = Array.isArray(out.messages) ? out.messages : [];
  if (messages.some((m) => isPlainObject(m) && m.path === DISCOUNT_CODE_PATH)) return out;
  // An answer that reports the code itself (a storefront checkout's UCP `discounts` member: `applied` when the seller
  // applied it, with a warning at the code's path when it did not) is left as it is.
  if (isPlainObject(out.discounts) && Array.isArray(out.discounts.codes)) return out;
  const notice = storefrontDiscountCodesEnabled(process.env) ? DISCOUNT_CODE_NOT_APPLIED_ANY_LANE_MESSAGE : DISCOUNT_CODE_NOT_APPLIED_MESSAGE;
  return { ...out, messages: [...messages, notice] };
}

/** Declarations for a dialect; defaults to MCP. */
export function commerceToolDefinitionsFor(dialect) {
  return dialect === TOOL_DIALECTS.ucp ? ucpCommerceToolDefinitions : commerceToolDefinitions;
}

/**
 * A UCP-dialect VIEW of an existing commerce surface: the spec's tool names in `tools/list`, and
 * `tools/call` routed through the SAME callTool with `dialect: 'ucp'`.
 *
 * Deliberately a projection, not a new surface. Everything that makes a charge safe — the executor,
 * kernel, gates, quote-first, charge-once, ownership — is the object being wrapped, so a UCP call and an
 * MCP call are the same code path with different spelling. Building a parallel surface here is how the
 * safety invariants would fork per ecosystem.
 */
export function ucpDialectSurface(surface) {
  if (!surface || typeof surface.callTool !== "function") {
    throw new Error("ucpDialectSurface requires a commerce surface with callTool");
  }
  return Object.freeze({
    ...surface,
    // Read per `tools/list`, so the advertised create_checkout follows the Reap lane and offer-code dials (see
    // `ucpCommerceToolDefinitionsFor`).
    get tools() {
      const listed = ucpCommerceToolDefinitionsFor(process.env);
      // AgenPas consent on the Reap route: create_checkout says where continue_url leads (only while the lane creates
      // and the gate is on; off, the very same list as before).
      const gateOn = reapAgenticCreateEnabled(process.env) && typeof surface.agenpasReapConsentGateOn === "function"
        && surface.agenpasReapConsentGateOn() === true;
      const base = gateOn ? withUcpReapConsentSentence(listed) : listed;
      const tools = merchantCheckoutQuoteDoorOpen() ? [...base, merchantQuoteToolDefinition] : base;
      return reapAgenticLaneEnabled(process.env) ? [...tools, {
        name: "recover_checkout",
        description: "Pivota vendor read-only recovery of an unresolved payment-partner checkout. Send the identical original create payload and idempotency key. Never creates a purchase or alternative checkout; unknown outcomes remain unresolved.",
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        inputSchema: UCP_REAP_RECOVER_INPUT_SCHEMA,
      }, {
        name: "resume_checkout",
        description: "Pivota vendor enrollment continuation of the same retained payment-partner checkout. Send its exact checkout_id plus the identical original create payload and idempotency key. Requires new purchases enabled. Never creates a replacement, changes original identity, or bypasses merchant, variant or price revalidation.",
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        inputSchema: UCP_REAP_RESUME_INPUT_SCHEMA,
      }, {
        name:"prepare_checkout",
        description:"Read-only authoritative selected payment-partner cart SKU preparation. Records selection before first create; never creates, enrolls, quotes or pays. Recovery must never call this tool.",
        annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
        inputSchema:UCP_REAP_RECOVER_INPUT_SCHEMA,
      }] : tools;
    },
    // Forward only measurement and request-local discovery hooks. The projection owns the dialect and Reap flags.
    callTool: async (name, args, sessionContext, options) => {
      const measure = options && typeof options.observe === "function" ? { observe: options.observe } : {};
      if (name === "search_catalog" && options?.federatedSearch === true) measure.federatedSearch = true;
      if (name === "search_catalog" && options?.searchRows instanceof WeakMap) measure.searchRows = options.searchRows;
      if (name === "get_offers" && typeof options?.checkSellerOffers === "function") measure.checkSellerOffers = options.checkSellerOffers;
      return name === "resume_checkout"
        ? surface.callTool("create_checkout", args, sessionContext, { ...measure, dialect: TOOL_DIALECTS.ucp, reapResumeOnly: true })
        : name === "prepare_checkout"
        ? surface.callTool("create_checkout", args, sessionContext, { ...measure, dialect: TOOL_DIALECTS.ucp, reapPrepareOnly:true })
        : name === "recover_checkout"
        ? surface.callTool("create_checkout", args, sessionContext, { ...measure, dialect: TOOL_DIALECTS.ucp, reapRecoverOnly: true })
        : withDiscountNotice(name, args, await surface.callTool(name, args, sessionContext, { ...measure, dialect: TOOL_DIALECTS.ucp }));
    },
    isCommerceTool: (name) => name === "resume_checkout" || name === "prepare_checkout" || name === "recover_checkout" || (
      typeof surface.isCommerceTool === "function"
        ? surface.isCommerceTool(name, TOOL_DIALECTS.ucp)
        : Object.prototype.hasOwnProperty.call(OP_BY_UCP_TOOL, name)),
  });
}

/**
 * A per-call view of the executor that answers repeated UNSCOPED `get_product` reads for the same product id
 * from one upstream call. Only `get_product` with `{payload:{product:{product_id}}}` and NO merchant_id is
 * memoized (that is the read both the escalation classifier and the checkout resolver perform); every other
 * op passes straight through. The memo holds the PROMISE, so concurrent readers share one in-flight call.
 * Results are shared by reference — both consumers are pure readers of the product.
 */
function memoizedProductReads(executor) {
  const memo = new Map();
  return {
    execute(op, params, ctx) {
      const product = op === "get_product" && isPlainObject(params?.payload) && isPlainObject(params.payload.product) ? params.payload.product : null;
      const key = product && nonEmpty(product.product_id) && !nonEmpty(product.merchant_id) && Object.keys(product).length === 1 ? product.product_id : null;
      if (!key) return executor.execute(op, params, ctx);
      if (!memo.has(key)) memo.set(key, executor.execute(op, params, ctx));
      return memo.get(key);
    },
  };
}

// --- MCP result mapping (SDK-free so it is unit-tested here, not only in the wire-in) ---------------------

// Error CLASSES whose curated message/code are safe to return to the model. Gated by instanceof (NOT a
// spoofable `name` string), so a plain thrown object {name:"PivotaCommerceError", userMessage:"…secret…"}
// cannot smuggle a message out. Everything else → a generic message + code.
const SAFE_ERROR_CLASSES = [PivotaCommerceError, IdentityRequiredError, UnknownToolError, ToolValidationError];

/** Resolve TRUSTED identity from server-verified MCP context only (never tool args). */
// THE CACHE KEY FOR A READ TOOL CALL, derived from the SAME allowlist the executor runs on.
//
// A cache key is a claim that two requests will do identical work. Building it from the caller's raw tool
// args breaks that claim in both directions: `toParams` DISCARDS everything outside each op's allowlist, so
// two calls that differ only in a field the lane never sees still minted separate entries. Measured on the
// public tier 2026-08-20: 50 calls to {query:"serum", __nonce:i} produced 50 cold runs of an 8-15s lane
// while upstream received a byte-identical payload every time.
//
// Deriving the key from `toParams` output makes drift impossible by construction — a new field reaches the
// key the moment it reaches the executor, with nobody having to remember. Same reason mainlineLaneConfig
// exists in canonicalCatalogSearch.js.
//
// Callers may pre-normalize args (the public read tier folds query case) — that happens BEFORE this call, so
// it composes rather than competing.
export function commerceToolParamsKey(toolName, toolArgs = {}, { dialect } = {}) {
  const resolved = normalizeDialect(dialect);
  const op = (resolved === TOOL_DIALECTS.ucp ? OP_BY_UCP_TOOL : OP_BY_MCP)[toolName];
  if (!op) throw new UnknownToolError(toolName);
  if (retailPrivacy.privateRetailArgs(op.id, toolArgs)) throw new ToolValidationError("Use product details only.");
  const args = isPlainObject(toolArgs) ? toolArgs : {};
  const nativeArgs = resolved === TOOL_DIALECTS.ucp ? ucpToNativeToolArgs(op, args) : args;
  const assumed = marketAssumedFor(op, nativeArgs, { namedElsewhere: resolved === TOOL_DIALECTS.ucp && ucpNamesUnforwardedMarket(op, args) });
  return readCacheKey(op.id, toParams(op, nativeArgs, { assumeMarket: assumed && MARKET_READ_OPS.includes(op.id) }));
}

/**
 * Whether a read tool call's answer is decided for a market the request did not name (decision D-10). For a tier
 * that caches above this surface keyed on `commerceToolParamsKey` (the public tier): a no-market call and a
 * declared-US call share that key, so the tier labels its own answer per call with this, never in its cache.
 */
export function commerceToolMarketAssumed(toolName, toolArgs = {}, { dialect } = {}) {
  const resolved = normalizeDialect(dialect);
  const op = (resolved === TOOL_DIALECTS.ucp ? OP_BY_UCP_TOOL : OP_BY_MCP)[toolName];
  if (!op) return false;
  const args = isPlainObject(toolArgs) ? toolArgs : {};
  let nativeArgs;
  try {
    nativeArgs = resolved === TOOL_DIALECTS.ucp ? ucpToNativeToolArgs(op, args) : args;
  } catch {
    return false; // a call the mapper refuses has no answer to label
  }
  return marketAssumedFor(op, nativeArgs, { namedElsewhere: resolved === TOOL_DIALECTS.ucp && ucpNamesUnforwardedMarket(op, args) });
}

/** The label member itself, for a tier that projects this surface's answer into its own shape. */
export function marketAssumedMember() {
  return requestMarket.marketAssumedLabel();
}

export function resolveSessionIdentity(extra) {
  const auth = extra?.authInfo ?? extra?.sessionContext ?? {};
  const out = {};
  if (nonEmpty(auth.user_ref)) out.user_ref = auth.user_ref;
  else if (isPlainObject(auth.claims)) out.claims = auth.claims;
  // Carry the verified claims through even when `user_ref` was pre-derived. They were dropped in exactly that
  // case, which is the case that always happens on a signed-in request — so the attested buyer email was
  // unreachable to the intake below through this helper. `user_ref` is still whatever was pre-derived;
  // nothing about ownership changes.
  if (out.user_ref && isPlainObject(auth.claims)) out.claims = auth.claims;
  if (nonEmpty(auth.acp_session_id)) out.acp_session_id = auth.acp_session_id;
  if (nonEmpty(auth.agent_id)) out.agent_id = auth.agent_id;
  return out;
}

/** Wrap a (already-sanitized) success value as an MCP tool result. */
export function toToolResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** Map an error to a non-leaky MCP error result: safe code + curated message only; detail is never surfaced.
 *  A non-safe-class error (e.g. a raw upstream/verifier Error, or a forged plain object) yields a fully
 *  generic result — neither its message nor its code is trusted. */
export function toToolError(error) {
  const safe = SAFE_ERROR_CLASSES.some((C) => error instanceof C);
  if (!safe) {
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "UNEXPECTED_ERROR", message: "The request could not be completed." } }, null, 2) }] };
  }
  const code = typeof error.code === "string" ? error.code : "UNEXPECTED_ERROR";
  // An INTAKE refusal opts in to a curated, actionable message + a field-level detail block (the same opt-in
  // the ACP door reads, via the same shared helper). Without this the model would get QUOTE_REQUIRED's
  // generic "I need a fresh price quote before placing this order." for a missing buyer email or an ambiguous
  // variant — a message that names nothing it could fix, so it retries the identical call. By construction an
  // intake detail names FIELDS only, never a value from the request, so it carries no PII.
  const intake = surfaceableIntakeRefusal(error);
  // PivotaCommerceError → curated userMessage; surface errors → their (safe) message.
  const message = (intake && intake.message)
    || (typeof error.userMessage === "string" && error.userMessage)
    || (typeof error.message === "string" && error.message)
    || "The request could not be completed.";
  // Surface the retry classification the taxonomy already carries. Without it the code alone is not actionable:
  // an agent seeing an unfamiliar code has no way to tell "back off and retry" from "this will never succeed",
  // so it retries — the budget burn this whole change is about. Only emitted for kernel errors that actually
  // declare it, so a non-kernel safe error keeps its exact current body.
  const retriable = typeof error.retriable === "boolean" ? error.retriable : undefined;
  const body = retriable === undefined ? { code, message } : { code, message, retriable };
  if (intake) body.detail = intake.detail;
  // MARKET_NOT_SUPPORTED (an argument check here, or the backend's `market_not_supported`): its data, re-read through
  // the one reader (codes only, never free text), and what to do instead.
  const market = marketNotSupportedWire(error);
  if (market) {
    body.detail = market.detail;
    if (market.recovery) body.recovery = market.recovery;
  }
  // A key that cannot run this request now for a reason the kernel knows (errors.js IDEMPOTENCY_CONFLICT_ANSWERS: still
  // running, may have taken effect, a payment already asked for): its own recovery beside its own words.
  if (error instanceof PivotaCommerceError && code === "IDEMPOTENCY_CONFLICT" && intake && Object.hasOwn(IDEMPOTENCY_CONFLICT_ANSWERS, error.detail?.reason)) {
    body.recovery = IDEMPOTENCY_CONFLICT_ANSWERS[error.detail.reason].recovery;
  }
  // A seller not taking orders: its catalog recovery (what to do next) beside its words.
  if (error instanceof PivotaCommerceError && code === "MERCHANT_NOT_ACCEPTING_ORDERS" && typeof error.recovery === "string") body.recovery = error.recovery;
  // An after-sales request, or a get_order that found nothing: what the agent does instead (afterSalesAnswer.cjs).
  const afterSalesRecovery = error instanceof PivotaCommerceError ? afterSalesAnswer.recoveryOf(error) : null;
  if (afterSalesRecovery) body.recovery = afterSalesRecovery;
  // A refusal decided for an assumed US (decision D-10) says so, in the same member an answer would carry.
  if (error.marketAssumed === true) body.market_assumed = requestMarket.marketAssumedLabel();
  if (code === "OPERATION_NOT_ALLOWED" && ["ucp_reap_create_refused", "ucp_reap_create_not_available", "reap_create_paused"].includes(error.detail?.reason)) {
    body.detail = { reason: error.detail.reason };
    body.recovery = "correct this selected payment-partner request; no alternate checkout route will be opened";
  }

  if (error instanceof PivotaCommerceError && code === "QUOTE_REQUIRED" && ["ucp_reap_variant_not_created","ucp_reap_price_not_created"].includes(error.detail?.reason)) body.detail = { reason: error.detail.reason };
  // get_order on a UCP storefront hand-off (FIX_PLAN O-02; only ever raised with UCP_STOREFRONT_HANDOFF_RECORD_ENABLED on):
  // a fixed reason and a fixed recovery, never a value from the request.
  if (error instanceof PivotaCommerceError && code === "OPERATION_NOT_ALLOWED" && error.detail?.op === "get_order"
      && ["storefront_handoff_unrecorded", "storefront_handoff_partner_required"].includes(error.detail.reason)) {
    body.detail = { reason: error.detail.reason };
    if (error.detail.reason === "storefront_handoff_unrecorded") {
      body.message = "This checkout completes on the seller's own storefront, and no status was recorded for it.";
      body.recovery = "read it with get_checkout on the UCP door, or ask the buyer whether they completed it on the storefront";
    } else {
      body.message = "A storefront hand-off's status is answered only to the partner it was issued to.";
      body.recovery = "call with the agent credentials the checkout was created with";
    }
  }
  if (error instanceof PivotaCommerceError && error.detail?.op === CREATE_PRODUCT_SELECTION
      && /^[a-z0-9_]{1,64}$/.test(error.detail.reason)) {
    body.detail = { reason: error.detail.reason };
    if (error.detail.reason === "agent_go_live_required") body.detail.go_live_url = DEVELOPER_GO_LIVE_URL;
    const answer = Object.hasOwn(SELECTION_REFUSAL_COPY, error.detail.reason)
      ? SELECTION_REFUSAL_COPY[error.detail.reason] : SELECTION_REFUSAL_COPY.default;
    body.message = answer.message;
    body.recovery = answer.recovery;
  }
  if (error instanceof PivotaCommerceError && error.detail?.op === CREATE_BASKET
      && /^[a-z0-9_]{1,64}$/.test(error.detail.reason)) {
    body.detail = { reason: error.detail.reason };
    if (error.detail.reason === "agent_go_live_required") body.detail.go_live_url = DEVELOPER_GO_LIVE_URL;
    if (Number.isSafeInteger(error.detail.line)) body.detail.line = error.detail.line;
    if (typeof error.detail.url_reason === "string" && /^[a-z_]{1,32}$/.test(error.detail.url_reason)) {
      body.detail.url_reason = error.detail.url_reason;
    }
    const answer = Object.hasOwn(BASKET_REFUSAL_COPY, error.detail.reason)
      ? BASKET_REFUSAL_COPY[error.detail.reason] : BASKET_REFUSAL_COPY.default;
    body.message = answer.message;
    body.recovery = answer.recovery;
  }
  if (error instanceof PivotaCommerceError && error.detail?.op === PREPARE_PURCHASE
      && /^[a-z0-9_]{1,64}$/.test(error.detail.reason)) {
    body.detail = { reason: error.detail.reason };
    if (error.detail.reason === "agent_go_live_required") body.detail.go_live_url = DEVELOPER_GO_LIVE_URL;
    const answer = Object.hasOwn(PREPARE_REFUSAL_COPY, error.detail.reason)
      ? PREPARE_REFUSAL_COPY[error.detail.reason] : PREPARE_REFUSAL_COPY.default;
    body.message = answer.message;
    body.recovery = answer.recovery;
  }
  // start_purchase (orchestratedPurchaseTool.js): reasons and the backend's refusal code are our own vocabulary
  // (snake_case, never a request value), so they are safe to surface and are what makes the answer actionable.
  if (error instanceof PivotaCommerceError && error.detail?.op === "start_purchase"
      && ["purchase_not_available", "purchase_refused", "agent_api_key_required", "caller_credentials_rejected",
        "purchase_price_changed", "purchase_idempotency_conflict", "purchase_in_progress", "purchase_unavailable"].includes(error.detail.reason)) {
    body.detail = { reason: error.detail.reason };
    if (typeof error.detail.refusal_code === "string" && /^[a-z0-9_]{1,64}$/.test(error.detail.refusal_code)) {
      body.detail.refusal_code = error.detail.refusal_code;
    }
    if (error.detail.retry_of_unknown_outcome_may_exist === true) {
      body.recovery = "nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: do not start another";
    }
    if (error.detail.reason === "purchase_idempotency_conflict") {
      // Never the code's generic words: this key already opened a purchase (see orchestratedPurchaseTool.js).
      body.message = "This idempotency_key already opened a purchase, for details that no longer match this call (the catalog may have changed since).";
      body.recovery = "the purchase for this key may exist: check it before starting another; use a new idempotency_key only for a different purchase the buyer asked for";
      // The backend names that purchase (the caller's own: its key lookup is scoped to the agent and the buyer).
      if (typeof error.detail.purchase_id === "string" && /^(?:ap|rp|sp)_[0-9a-f]{24}$/.test(error.detail.purchase_id)) {
        body.detail.purchase_id = error.detail.purchase_id;
        body.recovery = "this key already opened the purchase in detail.purchase_id: read it with get_order before starting another; use a new idempotency_key only for a different purchase the buyer asked for";
      }
    }
    if (error.detail.reason === "purchase_in_progress") {
      body.message = "This buyer already has a purchase of this item that was paid or may have been, so this call opened nothing.";
      body.recovery = "find that purchase with get_order and tell the buyer where it stands; do not start another purchase of this item while it is open, with any idempotency_key";
      if (typeof error.detail.purchase_id === "string" && /^(?:ap|rp|sp)_[0-9a-f]{24}$/.test(error.detail.purchase_id)) {
        body.detail.purchase_id = error.detail.purchase_id;
        body.recovery = "read the purchase in detail.purchase_id with get_order and tell the buyer where it stands; do not start another purchase of this item while it is open, with any idempotency_key";
      }
    }
    if (error.detail.reason === "purchase_unavailable") {
      body.message = "Purchases through this tool are not available right now.";
    }
    // The A2A door's market refusals: definite (nothing was opened), each with what the buyer can do about it.
    // shipping_country_unsupported: this call opened nothing, but the backend's key-replay check is an unlocked read and
    // its rail choice reads a heartbeat, so a concurrent call with the same key can open a purchase on the other rail
    // while this one is refused. So the same hedge as below: check first; a new key only if the buyer wants that.
    // The countries come from the backend's refusal (the markets switched on for the A2A rail), never from here: with
    // none named, the answer names none.
    if (error.detail.reason === "purchase_refused" && error.detail.refusal_code === "shipping_country_unsupported") {
      const markets = Array.isArray(error.detail.markets) && error.detail.markets.length > 0
        && error.detail.markets.length <= 9 && error.detail.markets.every((m) => typeof m === "string" && /^[A-Z]{2}$/.test(m))
        ? error.detail.markets : null;
      if (markets) {
        body.detail.markets = [...markets];
        body.message = `This purchase can't ship to that country on this route (it ships only to ${markets.join(", ")}), so this call opened nothing.`;
      } else {
        body.message = "This purchase can't ship to that country on this route, so this call opened nothing.";
      }
      body.recovery = "nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise, with a shipping address in a country this route ships to (detail.markets, when given) and only if the buyer wants that, start again with a new idempotency_key";
    }
    // URL starts only (agentPurchaseCreateClient.js LINK_REFUSALS: verified raised before any write). seller_excluded
    // comes AFTER the key lookup, but an earlier call still in flight with the same key may have passed that check
    // first: the same "check first" hedge. attempt_retired IS the key lookup: the key's original attempt was retired
    // by an operator, verified unopened.
    if (error.detail.reason === "purchase_refused" && error.detail.refusal_code === "seller_excluded") {
      body.message = "This seller is not available through Pivota, so this call opened nothing.";
      body.recovery = "nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; do not retry this seller, offer the buyer another seller";
    }
    // The backend decides this after its key lookup and before any write (routes/agent_commerce_reap.py
    // `_payment_method_refusal`): the same "check first" hedge. The methods are its own list, never a partner's name.
    if (error.detail.reason === "purchase_refused" && error.detail.refusal_code === "payment_method_not_available") {
      const methods = Array.isArray(error.detail.payment_methods) ? error.detail.payment_methods : [];
      if (methods.length > 0) body.detail.payment_methods = methods.map((method) => ({ ...method }));
      body.message = "This purchase can't be paid that way right now, so this call opened nothing.";
      body.recovery = "nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise tell the buyer"
        + (methods.length > 0 ? " and offer the ways to pay in detail.payment_methods; only if they choose one, start again with it and a new idempotency_key" : ": no other way to pay is available here");
    }
    // The starter caps (pivota-backend starter_caps.py; agentPurchaseCreateClient.js DAILY_LIMIT_REFUSAL): a newly approved
    // agent's daily orders or spend, across all its buyers, are used up. Raised after the key lookup and its replay, so
    // the same "check first" hedge as seller_excluded; never "retry the same key" (it is refused again until the day
    // turns at 00:00 UTC). The message is written to be passed to the buyer as it stands.
    if (error.detail.reason === "purchase_refused" && error.detail.refusal_code === "agent_daily_limit_reached") {
      body.message = "This purchase can't be placed right now: the shopping assistant has reached its daily purchase limit, so this call opened nothing. Try again tomorrow, or buy directly from the store.";
      body.recovery = "nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise do not retry today (the limit counts from 00:00 UTC): give the buyer this error's message as it stands";
    }
    if (error.detail.reason === "purchase_refused" && error.detail.refusal_code === "agent_go_live_required") {
      body.detail.go_live_url = DEVELOPER_GO_LIVE_URL;
      body.message = `Production purchases are not enabled for this agent yet, so this call opened nothing. Finish onboarding on the Pivota Developer Go-Live page (${DEVELOPER_GO_LIVE_URL}).`;
      body.recovery = `nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise finish onboarding and check live access at ${DEVELOPER_GO_LIVE_URL} before retrying in production`;
    }
    // Raised before any write, but after the key lookup: the same "check first" hedge as the refusals above.
    if (error.detail.reason === "purchase_refused" && error.detail.refusal_code === "invalid_address"
        && error.detail.field === "shipping_address.phone") {
      body.detail.field = error.detail.field;
      body.message = "shipping_address.phone must be in international format: '+', the country code, then the number (for example +14155550100). This call opened nothing.";
      body.recovery = "nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise ask the buyer for the country code, then use a new idempotency_key";
    }
    if (error.detail.reason === "purchase_refused" && error.detail.refusal_code === "attempt_retired") {
      body.message = "This idempotency_key's original attempt was permanently closed without a purchase, so this call opened nothing.";
      body.recovery = "the original attempt is permanently closed and opened nothing; start a new purchase with a fresh idempotency_key only if the buyer still wants it";
    }
    // shipping_market_unknown is raised BEFORE the key lookup: a retry of an earlier call whose outcome was unknown can
    // get it while that earlier purchase exists. So: check first, never "start again with a new key" outright.
    if (error.detail.reason === "purchase_refused" && error.detail.refusal_code === "shipping_market_unknown") {
      body.message = "No shipping address was given, and the currency alone does not say which country to ship to, so this call opened nothing.";
      body.recovery = "nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise ask the buyer for their shipping address and send it";
    }
  }
  if (code === "CHECKOUT_ATTEMPT_RETIRED" && error.detail?.reason === "ucp_reap_attempt_retired"
      && typeof error.detail.reconciliation_id === "string" && /^[a-f0-9]{32}$/.test(error.detail.reconciliation_id)) {
    body.detail = {reason:"ucp_reap_attempt_retired",reconciliation_id:error.detail.reconciliation_id};
    body.recovery = "the original attempt is permanently closed; explicitly start a new checkout with a fresh idempotency_key";
  }
  purchaseRefusalWire(error, body);
  deliveryDetailsRefusalWire(error, body);
  // PARTNER_DOOR_ONE_PRODUCT_ID's read refusals: the reason is our own vocabulary (snake_case, never a request
  // value), and for PRODUCT_NOT_SERVABLE it is the serving gate's reason code, the fact the code exists to carry.
  if (error instanceof PivotaCommerceError
      && ["PRODUCT_NOT_SERVABLE", "PRODUCT_GROUP_ID_NOT_PRODUCT_ID", "MERCHANT_PRODUCT_MISMATCH"].includes(code)
      && typeof error.detail?.reason === "string" && /^[a-z0-9_]{1,64}$/.test(error.detail.reason)) {
    body.detail = { reason: error.detail.reason };
  }
  // preview_merchant_checkout_quote refusals (merchantCheckoutQuoteTool.js). Their reasons are our own
  // vocabulary. The only other values surfaced are a market that already passed the ^[A-Z]{2}$ check and a
  // server-computed retry delay.
  if (error instanceof PivotaCommerceError && !intake && typeof error.detail?.reason === "string"
      && /^merchant_quote_[a-z0-9_]{1,48}$/.test(error.detail.reason)) {
    body.detail = { reason: error.detail.reason };
    if (typeof error.detail.market === "string" && /^[A-Z]{2}$/.test(error.detail.market)) {
      body.detail.market = error.detail.market;
    }
    if (error.detail.reason === MERCHANT_QUOTE_RATE_LIMITED) {
      const retryAfter = error.detail.retry_after_seconds;
      if (Number.isSafeInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 3600) body.detail.retry_after_seconds = retryAfter;
      body.message = "Too many live quotes were requested for this seller or partner. No checkout was opened.";
      body.recovery = "retry the same request with the same idempotency_key after detail.retry_after_seconds; do not send new keys in a loop";
    }
    if (error.detail.reason === "merchant_quote_partner_unprovisioned") {
      body.message = "Live seller quotes are open only to provisioned Pivota partners. No checkout was opened.";
      body.recovery = "do not retry with this client; ask Pivota to provision it as a partner";
    }
    if (error.detail.reason === "merchant_quote_market_unpriced") {
      body.message = "Pivota does not price this market, so no quote was requested from the seller.";
      body.recovery = "do not retry for this market; quote only a market whose currency Pivota serves";
    }
  }
  // An unknown create outcome has one safe, fixed recovery contract. Never
  // echo its payload, key or raw upstream error in the public tool response.
  if (code === "CHECKOUT_OUTCOME_UNKNOWN") {
    body.recovery = "retry only the exact request with the same idempotency_key; do not open another checkout";
    body.detail = { reason: error.detail?.reason === "purchase_outcome_unknown" ? "purchase_outcome_unknown" : "ucp_reap_create_outcome_unknown" };
    if (error.detail?.reason === "merchant_quote_outcome_pending") {
      body.message = "The Shopify quote or its cancellation could not be confirmed.";
      body.detail = { reason: "merchant_quote_outcome_pending" };
    }
    // The kernel's own unknown outcome of a money call (errors.js kernelOutcomeUnknown): not retriable, and with the
    // order's id when one exists, so the caller can read what happened instead of opening a second checkout.
    const kernelUnknown = kernelOutcomeUnknownOf(error);
    if (kernelUnknown) {
      const orderId = surfaceableOrderId(kernelUnknown.order_id);
      const answer = KERNEL_OUTCOME_UNKNOWN_ANSWERS[kernelUnknown.reason];
      // An order call the store answered with a refusal that keeps the claim (a 403, a 429): its own words, never "no
      // readable answer". Which one is not surfaced; the detail below is the same.
      const answered = !orderId && kernelUnknown.answered ? KERNEL_ANSWERED_REFUSALS[kernelUnknown.answered] : null;
      // A call after the order exists that the order service refused in words that would say it had no effect: its own
      // words, with the order id (errors.js KERNEL_ANSWERED_AFTER_ORDER), never "nothing was done".
      const answeredAfterOrder = orderId && kernelUnknown.answered ? KERNEL_ANSWERED_AFTER_ORDER[kernelUnknown.reason] : null;
      body.message = answeredAfterOrder ? answeredAfterOrder.message
        : answered ? `${answered.message} ${SAME_KEY_SAME_ANSWER}` : orderId ? answer.withOrder : answer.withoutOrder;
      body.recovery = error.recovery;
      body.detail = { reason: kernelUnknown.reason, order_id: orderId };
    }
  }
  // A session already used for an order: the order's id, when the order is this caller's own (kernel.quoteClaimState),
  // makes the message's "read that order first (get_order)" something the caller can do.
  // A session a cancellation holds (kernel.quoteAlreadyUsed `claim: 'canceled'`): it was canceled, and no order was
  // ever placed from it, so the catalog's "already used to place an order ... read that order first" would be untrue.
  // The code (and retriable:false) stays: clients branch on it. A canceled claim never names an order.
  if (error instanceof PivotaCommerceError && code === "QUOTE_ALREADY_USED" && error.detail?.claim === "canceled") {
    body.message = "This checkout was canceled, so it cannot be completed or paid. No order was placed from it.";
    body.detail = { reason: "session_canceled" };
    body.recovery = "do not complete this checkout; start a new checkout only if the buyer wants to buy";
  } else if (error instanceof PivotaCommerceError && code === "QUOTE_ALREADY_USED" && error.detail?.claim === "order_outcome_unknown" && !surfaceableOrderId(error.detail?.order_id)) {
    // The claim names no order (kernel.js quoteAlreadyUsed): its own words (surfaced above) and a recovery that does not
    // send the caller to an order it cannot name.
    body.recovery = "do not start another checkout for this purchase without the buyer: an order may exist; read this checkout session again before anything else";
  } else if (error instanceof PivotaCommerceError && code === "QUOTE_ALREADY_USED" && surfaceableOrderId(error.detail?.order_id)) {
    body.detail = { reason: "session_already_ordered", order_id: surfaceableOrderId(error.detail.order_id) };
    body.recovery = "read the order in detail.order_id with get_order before anything else; start a new checkout only if the buyer wants another order";
  }
  // The upstream cancel (FIX_PLAN C-11, CHECKOUT_CANCEL_UPSTREAM_ENABLED): every "not canceled" outcome says so in
  // words an agent cannot read as canceled. Only that lane raises these reasons, so with the flag off no answer
  // changes. Reasons are our own vocabulary; no request value is echoed.
  if (error instanceof PivotaCommerceError && error.detail?.op === "cancel_checkout_session") {
    const notCanceled = CANCEL_NOT_CANCELED_ANSWERS[error.detail.reason];
    if (notCanceled && notCanceled.code === code) {
      body.message = notCanceled.message;
      body.detail = { reason: error.detail.reason, canceled: false };
      body.recovery = notCanceled.recovery;
      const orderId = surfaceableOrderId(error.detail.order_id);
      // With CHECKOUT_CANCEL_UPSTREAM_ENABLED off (`upstream_cancel: false`) no cancellation reaches the store, so a
      // cancel by order id would only mark this gateway's row: the order's payment page would stay payable. Never
      // point there; say what can be done. With the upstream cancel on, cancelling by order id is the way.
      if (error.detail.reason === "session_already_ordered" && error.detail.upstream_cancel === false) {
        body.message = "This checkout session already became an order, and the order cannot be canceled from here: no cancellation reaches the store, so its payment page stays open until it expires.";
        body.recovery = "do not tell the buyer the order was canceled; read the order with get_order" + (orderId ? " (detail.order_id)" : "")
          + "; this gateway cannot cancel it at the store: if the buyer no longer wants it, the buyer should not pay, or should ask the merchant to cancel it";
      }
      if (error.detail.reason === "session_already_ordered" && orderId) body.detail.order_id = orderId;
      if (error.detail.reason === "order_cancel_not_available") {
        // The words by the order's status: an unpaid order may have an open payment page, a failed one is not said to,
        // and one that already reads canceled here is pointed to get_order.
        const status = typeof error.detail.order_status === "string" && /^[a-z][a-z_]{0,31}$/.test(error.detail.order_status) ? error.detail.order_status : null;
        const byStatus = ORDER_CANCEL_NOT_AVAILABLE_BY_STATUS[status] || ORDER_CANCEL_NOT_AVAILABLE_BY_STATUS.created;
        body.message = byStatus.message;
        body.recovery = byStatus.recovery.replace("get_order;", orderId ? "get_order (detail.order_id);" : "get_order;");
        // `canceled: false` is this call's own result; a row that already reads canceled says so beside it.
        if (status === "canceled") body.detail.already_canceled = true;
        if (orderId) body.detail.order_id = orderId;
        if (status) body.detail.order_status = status;
      }
    }
  }
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: body }, null, 2) }] };
}

// cancel_checkout_session's "not canceled" answers (canonicalExecutor.js cancelSessionUpstream). A refund is the
// merchant's to make (decision D-03): the paid answer points there and never offers to execute one.
const CANCEL_NOT_CANCELED_ANSWERS = Object.freeze({
  order_paid_not_canceled: {
    code: "OPERATION_NOT_ALLOWED",
    message: "The buyer already paid for this order, so it was not canceled.",
    recovery: "do not tell the buyer the order was canceled; a refund is the merchant's to make: the buyer asks the merchant for one",
  },
  payment_processing_not_canceled: {
    code: "OPERATION_NOT_ALLOWED",
    message: "A payment for this order is being processed, so it was not canceled.",
    recovery: "do not tell the buyer the order was canceled; read it again with get_order shortly",
  },
  cancel_not_confirmed: {
    code: "MERCHANT_UNAVAILABLE",
    message: "The cancellation could not be confirmed, so the order may still be payable.",
    recovery: "retry with the same idempotency_key; until it answers canceled, do not tell the buyer the order was canceled",
  },
  session_already_ordered: {
    code: "OPERATION_NOT_ALLOWED",
    message: "This checkout session already became an order, so canceling the session alone would leave the order payable.",
    recovery: "cancel it by its order_id",
  },
  // With CHECKOUT_CANCEL_UPSTREAM_ENABLED off: a cancel by order id of the caller's own unpaid order. Nothing reaches
  // the store, so it is never "canceled". The words are chosen by the order's status (ORDER_CANCEL_NOT_AVAILABLE_BY_STATUS).
  order_cancel_not_available: {
    code: "OPERATION_NOT_ALLOWED",
    message: "This order cannot be canceled from here: no cancellation reaches the store, so any payment page opened for it stays open until it expires.",
    recovery: "do not tell the buyer the order was canceled; read the order with get_order; this gateway cannot cancel it at the store: if the buyer no longer wants it, the buyer should not pay, or should ask the merchant to cancel it",
  },
  // With CHECKOUT_CANCEL_UPSTREAM_ENABLED off: an order was asked for on this session and the gateway holds none for it.
  session_order_outcome_unknown: {
    code: "OPERATION_NOT_ALLOWED",
    message: "This checkout session was used to ask for an order, and whether that order exists is not known here, so nothing was canceled.",
    recovery: "do not tell the buyer the checkout was canceled; this session can no longer be completed; do not start another checkout for this purchase without telling the buyer an earlier order may exist",
  },
  // With CHECKOUT_CANCEL_UPSTREAM_ENABLED off: an order call's claim was given back between the cancellation's two reads
  // (a refusal the order service answered by name), so the session was not canceled. Rare; ask again.
  session_not_ordered_not_canceled: {
    code: "OPERATION_NOT_ALLOWED",
    message: "This checkout session was not canceled: an order call for it was answered while the cancellation ran.",
    recovery: "do not tell the buyer the checkout was canceled; cancel it again with a new idempotency_key",
  },
});

const SAME_KEY_SAME_ANSWER = "Sending this call again with the same idempotency_key returns this same answer.";
// A flag-off cancel by order id, by the order's status in the kernel (any status not named here: `created`'s words).
const ORDER_CANCEL_NOT_AVAILABLE_BY_STATUS = Object.freeze({
  created: {
    message: "This order cannot be canceled from here: no cancellation reaches the store, so any payment page opened for it stays open until it expires.",
    recovery: "do not tell the buyer the order was canceled; read the order with get_order; this gateway cannot cancel it at the store: if the buyer no longer wants it, the buyer should not pay, or should ask the merchant to cancel it",
  },
  failed: {
    message: "This order cannot be canceled from here: no cancellation reaches the store. Its payment did not go through.",
    recovery: "do not tell the buyer the order was canceled; read the order with get_order; this gateway cannot cancel it at the store: if the buyer no longer wants it, the buyer should ask the merchant to cancel it",
  },
  canceled: {
    message: "This order already reads canceled here. This call did not cancel anything and sent nothing to the store.",
    recovery: "read the order with get_order; tell the buyer only what that read says",
  },
});

// The kernel's unknown outcomes (errors.js KERNEL_OUTCOME_UNKNOWN_REASONS), in words that say what is and is not known.
const KERNEL_OUTCOME_UNKNOWN_ANSWERS = Object.freeze({
  payment_outcome_unknown_after_order: {
    withOrder: KERNEL_NO_ANSWER_AFTER_ORDER.payment_outcome_unknown_after_order.message,
    withoutOrder: "Whether the payment step went through is unknown: the payment service gave no readable answer. Do not start another checkout for this purchase. Sending this call again with the same idempotency_key returns this same answer.",
  },
  payment_link_outcome_unknown_after_order: {
    withOrder: KERNEL_NO_ANSWER_AFTER_ORDER.payment_link_outcome_unknown_after_order.message,
    withoutOrder: "Whether the payment page was opened is unknown: the payment service gave no readable answer, so no link can be given. Do not start another checkout for this purchase. Sending this call again with the same idempotency_key returns this same answer.",
  },
  // Only ever raised with an order id and the order service's refusal (KERNEL_ANSWERED_AFTER_ORDER gives its words).
  after_sales_outcome_unknown: {
    withOrder: KERNEL_NO_ANSWER_AFTER_ORDER.after_sales_outcome_unknown.message,
    withoutOrder: "Whether this after-sales request was filed is unknown. Send the same call again with the same idempotency_key; do not file another request for this order until it answers.",
  },
  order_create_outcome_unknown: {
    withOrder: "Whether the order was created is unknown: the order service gave no readable answer. An order may exist (detail.order_id): read it with get_order before anything else, and do not start another checkout for this purchase.",
    withoutOrder: "Whether the order was created is unknown: the order service gave no readable answer. The store may hold an order for this checkout, and its id is not known here. Do not place a new order for this purchase without the buyer. Sending this call again with the same idempotency_key returns this same answer.",
  },
});

// An order id this door may hand back: the kernel's own record of the caller's order. Shape-checked anyway, so nothing
// but an id-shaped string ever reaches an answer; anything else is left out (null).
function surfaceableOrderId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value) ? value : null;
}

// --- small helpers ----------------------------------------------------------------------------------------

function nonEmpty(s) { return typeof s === "string" && s.trim() !== ""; }
function isObjectLike(v) { return typeof v === "object" && v !== null; }
function isPlainObject(v) {
  if (!isObjectLike(v) || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}
