// `start_purchase` — the native MCP door's tool for buying a product through a PAYMENT RAIL (a partner that
// places the order on the merchant's own checkout with the buyer's own card). Pivota never holds or moves the
// buyer's money and does not ask for the buyer's card number: it picks the rail, hands the buyer the rail's page to add a card or
// approve, and reports the purchase back.
//
// WHAT IT CALLS. The backend's rail-neutral create, `POST /agent/v2/commerce/purchases`
// (src/services/agentPurchaseCreateClient.js), which routes the purchase to a rail (pivota-backend
// services/payment_orchestration/router.py) and answers with the purchase it opened. The answer is then read
// back once through the rail-neutral read (src/services/agentPurchaseReadClient.js) and returned in EXACTLY the
// shape get_order returns for a purchase (safety-kernel canonicalExecutor `agentPurchaseOrder`), so an agent
// polls the purchase it opened with get_order and reads one vocabulary throughout.
//
// DARK BY DEFAULT. `ORCHESTRATED_PURCHASE_TOOL_ENABLED` (read per call) off: the tool is not listed and a call to
// it is an unknown tool, exactly as before it existed. Native MCP dialect only.
//
// PRODUCT LINKS: a separate, strictly gated selector goes to the backend as a lookup key. The backend checks
// that seller and resolves a stored product after idempotency. The gateway never follows the caller's URL.
// CATALOG IDS: the merchant's storefront host and the catalog key are derived here from OUR catalog
// row (the same row rules as the Reap lane's cart-link create, `resolveCartLinkPurchaseRow`), which must also list
// the selected variant; that variant goes to the backend as its storefront id, and the backend picks the sku; the
// price is the buyer-shown money the caller binds (`expected_unit_price_minor`/`expected_currency`), checked by the
// backend against our catalog AFTER its idempotency lookup (so a retry replays, and only a new attempt is refused). The buyer is the signed-in buyer: identity
// comes from the verified session, and an attested email wins over a body one.
//
// THE DOOR READ (START_PURCHASE_DOOR_READ_ENABLED, read per call; default OFF). On, and only for a call that names the
// buyer's variant (`variant_id`), the merchant's own UCP door is asked about that ONE variant, once, before the create
// (src/services/startPurchaseDoorRead.js), and what the store said goes to the backend as `door_read`. The backend
// decides what it proves (pivota-backend proof kind `door_live`, behind its own flag); nothing is decided here, and a
// door that says nothing sends nothing. Off, no read is made and the body is exactly as before. `door_read` is not
// part of the backend's idempotency fingerprint, so a retry carrying a newer read replays the same purchase.
//
// OUTCOMES. A definite backend refusal is a named, non-retriable error (`purchase_refused` + the backend's code,
// PRICE_CHANGED, IDEMPOTENCY_CONFLICT). ANY other failure of the create is CHECKOUT_OUTCOME_UNKNOWN: the purchase
// may exist, so the agent retries the SAME call (same idempotency_key, which replays the original on its original
// rail) and never starts another. A create the backend accepted but whose read-back failed still answers with the
// purchase id (`read_pending`), never an error.

import { hasLinkPrefix, linkProblems, linkRail, listsOptionsWithout, purchaseLinkSelector, usesHostedShipping, usesProductLink } from "./purchaseLink.js";
import paymentMethods from "../../src/services/paymentMethods.js";
import { marketNotSupportedError, storeLimitError } from "./toolValidationError.js";
import { createHash } from "node:crypto";
import { PivotaCommerceError } from "../../safety-kernel/src/errors.js";
import { agentPurchaseOrder, AGENT_PURCHASE_RESULT } from "../../safety-kernel/src/protocol/canonicalExecutor.js";
import {
  IDEMPOTENCY_KEY_LENGTH_SENTENCE,
  IDEMPOTENCY_KEY_MIN_LENGTH,
  intakeRefusal,
  normalizeEmail,
} from "../../safety-kernel/src/protocol/buyerIntake.js";
import { readCheckoutRows } from "./ucpCheckoutEscalation.js";
import { resolveCartLinkPurchaseRow } from "./ucpReapAgenticLane.js";

export const ORCHESTRATED_PURCHASE_TOOL_FLAG = "ORCHESTRATED_PURCHASE_TOOL_ENABLED";
export const START_PURCHASE_DOOR_READ_FLAG = "START_PURCHASE_DOOR_READ_ENABLED";
export const START_PURCHASE_TOOL = "start_purchase";
export const START_PURCHASE_MAX_QUANTITY = 10;
const CONSENT_MAX_CHARS = 32;
const TRUTHY = new Set(["1", "true", "on", "yes"]);

/** The get_order purchase read's dial (src/server.js `isAgentPurchaseOrderReadEnabled`): the tool needs it. */
export const AGENT_PURCHASE_ORDER_READ_FLAG = "AGENT_PURCHASE_ORDER_READ_ENABLED";

/** The purchase dials' one reading (read per call): 1 / true / on / yes, any case, surrounding space ignored. */
export function purchaseFlagOn(name, env = process.env) {
  return TRUTHY.has(String((env && env[name]) || "").trim().toLowerCase());
}

/** On only while BOTH its own dial and the get_order purchase read are on: a purchase this tool opens must be
 * one the agent can poll, or get_order would answer an existing purchase with "not found". */
export function orchestratedPurchaseToolEnabled(env = process.env) {
  return purchaseFlagOn(ORCHESTRATED_PURCHASE_TOOL_FLAG, env) && purchaseFlagOn(AGENT_PURCHASE_ORDER_READ_FLAG, env);
}

/** The door read's dial, read per call. */
export function startPurchaseDoorReadEnabled(env = process.env) {
  return purchaseFlagOn(START_PURCHASE_DOOR_READ_FLAG, env);
}

/** Product-link purchases (prepare_purchase + start_purchase's URL branch; mcp-server/src/purchaseLink.js): their
 * own dial AND the orchestrated tool. The buyer page's checks decide only whether they are LISTED
 * (commerceToolSurface.js `productLinksEnabled`), never whether a call is accepted. */
export const AGENT_PURCHASE_LINK_FLAG = "AGENT_PURCHASE_LINK_ENABLED";
/** The buyer page collects the contact for a URL purchase (`collect_shipping`): listed only with this dial on. */
export const AGENT_PURCHASE_LINK_HOSTED_SHIPPING_FLAG = "AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED";

export function productLinkPurchaseEnabled(env = process.env) {
  return purchaseFlagOn(AGENT_PURCHASE_LINK_FLAG, env) && orchestratedPurchaseToolEnabled(env);
}

/** The store's answer about the chosen variant, or null. Never throws: a read that fails is a read not made. */
async function doorReadFor({ doorReader, host, variantId, country, env }) {
  if (!startPurchaseDoorReadEnabled(env) || variantId === undefined) return null;
  if (!doorReader || typeof doorReader.readVariant !== "function") return null;
  try {
    const read = await doorReader.readVariant({ host, variantId, country });
    return isPlainObject(read) ? read : null;
  } catch {
    return null;
  }
}

export const PURCHASE_ADDRESS = {
  type: "object",
  required: ["name", "phone", "address_line1", "city", "country"],
  additionalProperties: false,
  properties: {
    name: { type: "string", description: "Recipient's full name, given name first (e.g. 'Ada Lovelace')." },
    phone: {
      type: "string",
      description: "Recipient's phone in international format, for every country: '+', the country code, then the number (e.g. '+14155550100', '+6561234567'). Ask the buyer for the country code if it is missing; do not guess it.",
    },
    address_line1: { type: "string" }, address_line2: { type: "string" },
    city: { type: "string" }, state: { type: "string" }, postal_code: { type: "string" },
    country: { type: "string", description: "ISO 3166-1 alpha-2. It is the buyer's market." },
  },
};

export const START_PURCHASE_INPUT_SCHEMA = Object.freeze({
  type: "object",
  required: [
    "idempotency_key", "merchant_id", "product_id", "quantity", "expected_unit_price_minor", "expected_currency",
    "consent_version", "shipping_address",
  ],
  additionalProperties: false,
  properties: {
    idempotency_key: {
      // The shared minimum (intakeBounds.cjs), not a number of this tool's own.
      type: "string", minLength: IDEMPOTENCY_KEY_MIN_LENGTH,
      description: `Client-generated, one per purchase attempt. A retry with the same key and body returns the SAME purchase; never reuse it for a different purchase. ${IDEMPOTENCY_KEY_LENGTH_SENTENCE}`,
    },
    merchant_id: { type: "string" },
    product_id: { type: "string" },
    variant_id: {
      type: "string",
      description: "The storefront variant the buyer chose (as listed in get_product's variants). Required when the product has more than one variant.",
    },
    quantity: { type: "integer", minimum: 1, maximum: START_PURCHASE_MAX_QUANTITY },
    expected_unit_price_minor: {
      type: "integer", minimum: 1,
      description: "The unit price SHOWN to the buyer, in minor units (cents). A purchase is refused if the price has changed since.",
    },
    expected_currency: { type: "string", pattern: "^[A-Z]{3}$" },
    consent_version: {
      type: "string", minLength: 1, maxLength: CONSENT_MAX_CHARS,
      description: "When prepare_purchase returns consent_mode hosted, copy its consent_version unchanged. This identifies offered terms only. The buyer accepts on AgenPas. Otherwise use only the exact version from the connected app’s verified record of the buyer’s acceptance of purchase terms. Never infer it from purchase approval, invent a value or ask the buyer for a version. If unavailable, stop before calling this tool.",
    },
    customer_email: {
      type: "string",
      description: "Buyer's email. Required unless the signed-in buyer's verified credential carries one (that address is then used).",
    },
    shipping_address: PURCHASE_ADDRESS,
    payment_preference: {
      type: "object", additionalProperties: false,
      properties: { rail: { type: "string", enum: ["reap", "a2a", "shop_pay"], description: "Optional. Omitted, Pivota picks the rail. shop_pay: the buyer pays with their Shop Pay wallet on Pivota's page, only where Pivota offers it (otherwise refused by name, nothing opened)." } },
    },
  },
});

/** Which way to say how to pay is LISTED, read per tools/list. Off: `payment_preference`, as before. On: `payment_method`, and
 * `payment_preference` (it names partners) is listed no more. Never whether a call that sends either is accepted: an agent
 * retrying an unknown outcome must reach the backend with the SAME arguments after this changes. The backend's
 * PAYMENT_METHOD_CHOICE_ENABLED decides whether `payment_method` does anything. */
export function startPurchasePaymentMethodEnabled(env = process.env) {
  return purchaseFlagOn(paymentMethods.PAYMENT_METHOD_FLAG, env);
}

/** The tool as listed now. With the dial on it names no payment partner. */
export function startPurchaseToolDefinition(env = process.env) {
  if (!startPurchasePaymentMethodEnabled(env)) return START_PURCHASE_TOOL_DEFINITION;
  const { payment_preference: _named, ...properties } = START_PURCHASE_INPUT_SCHEMA.properties;
  return { ...START_PURCHASE_TOOL_DEFINITION, inputSchema: { ...START_PURCHASE_INPUT_SCHEMA,
    properties: { ...properties, payment_method: paymentMethods.PAYMENT_METHOD_SCHEMA } } };
}

/** The schema a CALL is checked against: what is listed, plus the one of the two that is not listed now. */
export function withUnlistedArguments(schema) {
  return { ...schema, properties: { ...schema.properties, payment_method: paymentMethods.PAYMENT_METHOD_SCHEMA,
    payment_preference: START_PURCHASE_INPUT_SCHEMA.properties.payment_preference } };
}
/** What the log says of the arguments a start_purchase ARRIVED with (a client's own app service may drop one our list does not
 * show, without a word): the NAMES that are ours, in our order, and how many were not. A name we do not have is counted and
 * never written: it is the caller's text. No value, but for `payment_method`: its two words, and only as our own. */
export function receivedArguments(schema, args) {
  const ours = Object.keys(schema.properties);
  const method = Object.hasOwn(args, "payment_method") ? paymentMethods.readPaymentMethod(args.payment_method) : undefined;
  return {
    event: "start_purchase_arguments",
    fields: ours.filter((name) => Object.hasOwn(args, name)),
    unknown_fields: Object.keys(args).filter((name) => !ours.includes(name)).length,
    ...(method === undefined ? {} : { payment_method: method ? `${method.type}:${method.network || method.wallet}` : "unreadable" }),
  };
}
/** What a refusal lists as accepted: the listing's arguments, never the one only a retry or an older caller sends. */
export function listedArguments(schema, env = process.env) {
  const unlisted = startPurchasePaymentMethodEnabled(env) ? "payment_preference" : "payment_method";
  return Object.keys(schema.properties).filter((name) => name !== unlisted);
}

export const START_PURCHASE_TOOL_DEFINITION = Object.freeze({
  name: START_PURCHASE_TOOL,
  description:
    "Buy one product for the signed-in buyer through Pivota's payment partners. The partner places the order on the merchant's own checkout with the buyer's own card; Pivota does not ask for the buyer's card number. Returns the purchase: when `next_action.action_url` is present, give it to the buyer verbatim (they add a card or approve the purchase there), then poll with get_order using `order_id`. Requires the buyer's consent_version, the price shown to them, and an idempotency_key.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: START_PURCHASE_INPUT_SCHEMA,
});

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * A signed-in host's arguments without the contact fields it did not use. Some hosts send every listed field, an unused
 * one as null (or `collect_shipping` as false): that says "not given", never a value. Nothing else is touched, and the
 * request sent to the backend is the same either way, so a retry in the other spelling is still the same request.
 */
export function withoutUnusedContact(args) {
  const out = { ...args };
  if (out.collect_shipping === false || out.collect_shipping === null) delete out.collect_shipping;
  for (const field of ["customer_email", "shipping_address"]) if (out[field] === null) delete out[field];
  return out;
}

/** What is wrong with a given address (field + message); [] when fine. */
export function addressArgumentProblems(address) {
  const problems = [];
  const need = (field, ok, message) => { if (!ok) problems.push({ field, message }); };
  if (!isPlainObject(address)) return [{ field: "shipping_address", message: "must be an object" }];
  for (const field of PURCHASE_ADDRESS.required) {
    need(`shipping_address.${field}`, nonEmpty(address[field]), "is required");
  }
  for (const field of ["address_line2", "state", "postal_code"]) {
    need(`shipping_address.${field}`, address[field] === undefined || typeof address[field] === "string", "must be a string");
  }
  // The rail needs a given name AND a family name (it refuses an address without one): ask now, by name.
  need("shipping_address.name", !nonEmpty(address.name) || /\S\s+\S/.test(address.name.trim()), "must be the recipient's full name (given and family name)");
  need("shipping_address.country", !nonEmpty(address.country) || /^[A-Za-z]{2}$/.test(address.country.trim()), "must be two letters");
  return problems;
}

const FORM_INSTEAD = "is required, or set collect_shipping to true and omit customer_email and shipping_address: the buyer then enters them on the AgenPaz page";

/** The semantic checks the JSON schema cannot express. Returns problems (field + message); [] when fine.
 * `formOffered`: the listing offers `collect_shipping` now, so a missing address names that way too. */
export function startPurchaseArgumentProblems(args, hosted = false, formOffered = false) {
  const problems = [];
  const need = (field, ok, message) => { if (!ok) problems.push({ field, message }); };
  // Presence only. How long a present key must be is the shared rule's (the door asks it before these checks).
  need("idempotency_key", nonEmpty(args.idempotency_key), "is required");
  need("collect_shipping", !Object.hasOwn(args, "collect_shipping") || usesHostedShipping(args), "must be true and used with a product link only");
  if (usesProductLink(args)) {
    problems.push(...linkProblems(args, false, hosted));
  } else {
    need("merchant_id", nonEmpty(args.merchant_id), "is required");
    need("product_id", nonEmpty(args.product_id), "is required");
    // URL selectors use linkProblems above. Catalog variants retain their numeric bound.
    need("variant_id", args.variant_id === undefined || (typeof args.variant_id === "string" && /^[1-9][0-9]{0,19}$/.test(args.variant_id)), "must be a storefront variant id (a string of digits)");
  }
  need("quantity", Number.isSafeInteger(args.quantity) && args.quantity >= 1 && args.quantity <= START_PURCHASE_MAX_QUANTITY, `must be an integer from 1 to ${START_PURCHASE_MAX_QUANTITY}`);
  need("expected_unit_price_minor", Number.isSafeInteger(args.expected_unit_price_minor) && args.expected_unit_price_minor >= 1, "must be a positive integer (minor units)");
  need("expected_currency", typeof args.expected_currency === "string" && /^[A-Z]{3}$/.test(args.expected_currency), "must be a three-letter currency code");
  need("consent_version", nonEmpty(args.consent_version) && args.consent_version.trim().length <= CONSENT_MAX_CHARS, `is required (at most ${CONSENT_MAX_CHARS} characters)`);
  const address = args.shipping_address;
  need("shipping_address", usesHostedShipping(args) || isPlainObject(address),
    formOffered && usesProductLink(args) && address === undefined ? FORM_INSTEAD : "is required");
  if (isPlainObject(address)) problems.push(...addressArgumentProblems(address));
  const rail = isPlainObject(args.payment_preference) ? args.payment_preference.rail : undefined;
  need("payment_preference.rail", rail === undefined || rail === "reap" || rail === "a2a" || rail === "shop_pay",
    startPurchasePaymentMethodEnabled() ? "is not supported; omit payment_preference" : "must be reap, a2a or shop_pay");
  need("payment_method", args.payment_method === undefined || paymentMethods.readPaymentMethod(args.payment_method) !== null,
    "must be a card with its network or a wallet with its name, as listed; omit it when the buyer has not said how they want to pay");
  return problems;
}

/** The address in the backend's (rail client's) field names. The name splits on its LAST space. */
export function backendShippingAddress(address) {
  const whole = String(address.name || "").trim();
  const cut = whole.lastIndexOf(" ");
  const out = {
    firstName: cut > 0 ? whole.slice(0, cut).trim() : whole,
    phone: String(address.phone).trim(),
    addressLine1: String(address.address_line1).trim(),
    city: String(address.city).trim(),
    country: String(address.country).trim().toUpperCase(),
  };
  if (cut > 0) out.lastName = whole.slice(cut + 1).trim();
  if (nonEmpty(address.address_line2)) out.addressLine2 = address.address_line2.trim();
  if (nonEmpty(address.state)) out.region = address.state.trim();
  if (nonEmpty(address.postal_code)) out.postalCode = address.postal_code.trim();
  return out;
}

/** The backend key for this tool's key: namespaced, so a key reused on another tool or door is another attempt. */
export function purchaseIdempotencyKey(toolKey) {
  const digest = createHash("sha256").update(`pivota-mcp-start-purchase:v1:${toolKey}`).digest("hex");
  return `mcp-purchase-v1-${digest.slice(0, 48)}`;
}

/** Our catalog row cannot be bought this way, decided BEFORE anything is sent. If this call retries one whose
 * outcome was unknown, that earlier purchase may still exist (the row changed in between): the recovery says so. */
function notAvailable(code) {
  return new PivotaCommerceError("OPERATION_NOT_ALLOWED", {
    op: START_PURCHASE_TOOL, reason: "purchase_not_available", refusal_code: code, retry_of_unknown_outcome_may_exist: true,
  });
}

/** A purchase the backend opened (it answered 202) but could not read back yet: its rail id and that it was
 * accepted; its state is not claimed. Poll it with get_order. */
function pendingRead(purchaseId, rail) {
  const out = {
    order_id: purchaseId, purchase_id: purchaseId, rail, status: "accepted", source: "agent_purchase", read_pending: true,
  };
  Object.defineProperty(out, AGENT_PURCHASE_RESULT, { value: true, enumerable: false });
  return out;
}

/**
 * Open one purchase. `executor` is a (memoized) canonical executor view for the catalog read; `createClient` and
 * `readClient` are the backend clients. Throws PivotaCommerceError / an intake refusal; never a raw error.
 */
export async function startOrchestratedPurchase({ args, ctx, attested, executor, createClient, readClient, doorReader, env = process.env, log }) {
  if (!createClient || typeof createClient.startPurchase !== "function"
    || !readClient || typeof readClient.getPurchase !== "function") {
    throw new PivotaCommerceError("MERCHANT_UNAVAILABLE", { reason: "purchase_unavailable" });
  }
  // The backend needs the agent's API key AND the buyer's token; a door that authenticates otherwise cannot buy.
  if (typeof createClient.hasCallerCredentials === "function" && !createClient.hasCallerCredentials()) {
    throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", { op: START_PURCHASE_TOOL, reason: "agent_api_key_required" });
  }
  const email = (isPlainObject(attested) && nonEmpty(attested.attested_email) ? attested.attested_email : null)
    || normalizeEmail(args.customer_email) || null;
  const collectShipping = usesHostedShipping(args);
  if (!collectShipping && !email) {
    throw intakeRefusal("QUOTE_REQUIRED", "purchase_buyer_email_required",
      "I need the buyer's email address to open this purchase.", { missing_fields: ["customer_email"] });
  }

  const makeBody = (selector) => ({
    item_source: "cart_link",
    ...selector,
    quantity: args.quantity,
    // Collect both fields together on the buyer page. Never prefill with a session
    // email there: a refreshed credential must not change the original request hash.
    buyer: collectShipping ? { consent_version: args.consent_version.trim() } : {
      email,
      consent_version: args.consent_version.trim(),
      shipping_address: backendShippingAddress(args.shipping_address),
    },
    idempotency_key: purchaseIdempotencyKey(args.idempotency_key),
    expected_unit_price_minor: args.expected_unit_price_minor,
    expected_currency: args.expected_currency,
    // The buyer's own words, never a partner. Absent stays absent: the backend's fingerprint of the call is as before.
    ...(args.payment_method !== undefined ? { payment_method: paymentMethods.readPaymentMethod(args.payment_method) } : {}),
  });

  if (usesProductLink(args)) {
    // No preflight here, even on a retry. Only the backend knows whether the key already opened a
    // purchase. No gateway catalog lookup, live seller read, alternative rail or second create.
    const body = makeBody(purchaseLinkSelector(args));
    // A server routing restriction, never a payment choice attributed to the buyer.
    body.payment_preference = { rail: linkRail(env), source: "link_policy" };
    let created;
    try {
      created = await createClient.startPurchase(body);
    } catch {
      created = { kind: "unavailable" };
    }
    return purchaseResult(created, readClient, log, body);
  }

  const productId = args.product_id.trim();
  let row;
  try {
    const rows = await readCheckoutRows([{ product_id: productId, quantity: args.quantity }], executor, ctx, { merchantId: args.merchant_id.trim() });
    row = rows.get(productId);
  } catch (err) {
    if (err instanceof PivotaCommerceError) throw err;
    throw new PivotaCommerceError("MERCHANT_UNAVAILABLE", { reason: "purchase_row_unavailable" });
  }
  if (!row) throw notAvailable("row_not_found");
  const resolved = resolveCartLinkPurchaseRow(row, { selectedVariantId: args.variant_id, env });
  if (resolved.code) throw notAvailable(resolved.code);
  // NO LOCAL PRICE REFUSAL. The shown price goes to the backend as given, and the backend decides: it looks the
  // idempotency key up FIRST, so a retry of an unknown outcome replays the ORIGINAL purchase even if our price has
  // moved since; only a NEW attempt is refused there (`409 price_changed`, definite, before any write). A refusal
  // here would answer that retry "price changed" without asking, and an agent would re-quote and buy twice.

  const body = makeBody({ merchant_domain: resolved.merchantDomain, product_key: resolved.productKey });
  // THE BUYER'S VARIANT AS THE STOREFRONT NUMBERS IT, never a sku key spelled here: the catalog spells one variant
  // several ways (`::sku_<hash>`, `::v:<n>`, `::v::<n>`, a seller-scoped `::v:retailer-<hash>`), and a key we
  // guessed that is not there is `row_not_found` (prod 2026-10-13: 878 of 6,336 variants on the Tier B domains).
  // The backend resolves it to its own sku. `resolveCartLinkPurchaseRow` above has already checked that the id is
  // one of THIS row's variants and priced it.
  if (args.variant_id !== undefined) body.variant_id = args.variant_id;
  const rail = isPlainObject(args.payment_preference) ? args.payment_preference.rail : undefined;
  if (rail !== undefined) body.payment_preference = { rail };
  const doorRead = await doorReadFor({
    doorReader, host: resolved.merchantDomain, variantId: args.variant_id, country: body.buyer.shipping_address.country, env,
  });

  let created;
  try {
    // The read rides beside the body, never in it: the create client attaches it with the gateway's own identity
    // (src/services/agentPurchaseCreateClient.js), and drops any `door_read` a body carries. Off: the call it was.
    created = doorRead ? await createClient.startPurchase(body, { doorRead }) : await createClient.startPurchase(body);
  } catch {
    created = { kind: "unavailable", code: "threw" };
  }
  return purchaseResult(created, readClient, log, body);
}

// The A2A door's country refusal names the markets it ships to, not the request's country: the country is the one
// this call sent (`backendShippingAddress`: trimmed, upper-cased), and only it.
function countryRefusalData(created, body) {
  const country = body?.buyer?.shipping_address?.country;
  if (!Array.isArray(created.markets) || typeof country !== "string") return null;
  return { field: "shipping_address.country", value: country, supported_markets: created.markets, markets: created.markets };
}

async function purchaseResult(created, readClient, log, body) {
  switch (created && created.kind) {
    case "accepted": {
      let read;
      try {
        read = await readClient.getPurchase(created.purchaseId);
      } catch {
        read = { kind: "unavailable" };
      }
      if (read && read.kind === "accepted") return agentPurchaseOrder(created.purchaseId, read);
      if (log && typeof log.warn === "function") {
        log.warn({ event: "start_purchase", outcome: "read_pending", code: read && read.kind }, "start_purchase read-back pending");
      }
      return pendingRead(created.purchaseId, created.rail);
    }
    case "refused": {
      const limited = storeLimitError(created, START_PURCHASE_TOOL);
      if (limited) throw limited;
      if (created.code === "price_changed") {
        throw new PivotaCommerceError("PRICE_CHANGED", { op: START_PURCHASE_TOOL, reason: "purchase_price_changed" });
      }
      if (created.code === "idempotency_conflict") {
        // NOT the kernel's IDEMPOTENCY_CONFLICT (its generic words are about a missing or reused key). The backend's
        // fingerprint includes facts this tool fills from OUR catalog row (product_key, the host), so a
        // retry of an unknown outcome conflicts when that row changed in between, and the key's purchase EXISTS. The
        // answer says so: check that purchase before starting another; a new key only for a different purchase.
        throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", {
          op: START_PURCHASE_TOOL, reason: "purchase_idempotency_conflict",
          ...(created.existingPurchaseId ? { purchase_id: created.existingPurchaseId } : {}),
        });
      }
      if (created.code === "purchase_in_progress") {
        // Another purchase of this item by this buyer was paid or may have been. A new key would be a second payment.
        throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", {
          op: START_PURCHASE_TOOL, reason: "purchase_in_progress",
          ...(created.existingPurchaseId ? { purchase_id: created.existingPurchaseId } : {}),
        });
      }
      if (created.code === "market_not_supported") {
        // The backend's market refusal (product links only; raised after its key lookup, before any write): the same
        // code and data shape as this tool's own market check. An earlier call with this key still in flight may have
        // passed that check first, hence "check first". Data it did not send readably: the definite refusal below.
        const market = marketNotSupportedError(created.market, {
          recovery: "nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise do not retry for this market: tell the buyer, and buy only for a market in detail.supported_markets",
        });
        if (market) throw market;
      }
      if (created.code === "shipping_country_unsupported") {
        // The A2A door's own market refusal (the catalog path): MARKET_NOT_SUPPORTED, as on a product link, with the
        // country sent and the markets the backend named (kept as `markets` too). Without those markets (an older
        // backend): the definite refusal below, as before. Its recovery is the door's: this call opened nothing, but
        // the key-replay read is unlocked, so check first; a new key only for an address the buyer chooses.
        const market = marketNotSupportedError(countryRefusalData(created, body), {
          recovery: "nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise, with a shipping address in a country in detail.supported_markets and only if the buyer wants that, start again with a new idempotency_key",
        });
        if (market) throw market;
      }
      // The backend has no such item at an address with a market or collection prefix, and says nothing more. The
      // address to use is the one that prepare_purchase returned.
      const verification = created.verification_reason
        || (body.product_url && created.code === "row_variant_unverified" && hasLinkPrefix(body.product_url) ? "product_url_mismatch" : null);
      throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", {
        op: START_PURCHASE_TOOL, reason: "purchase_refused", refusal_code: created.code,
        ...(verification ? { verification_reason: verification, ...(body.product_url ? {} : { catalog_item: true }) } : {}),
        ...(body.product_url && listsOptionsWithout(created.code, verification) ? { ask_without_option: true } : {}),
        ...(body.product_url && created.main_host ? { another_address: true } : {}),
        ...(created.code === "shipping_country_unsupported" && Array.isArray(created.markets) ? { markets: created.markets } : {}),
        ...(created.code === "payment_method_not_available" && Array.isArray(created.payment_methods) ? { payment_methods: created.payment_methods } : {}),
        ...(created.code === "invalid_address" && created.field === "phone" ? { field: "shipping_address.phone" } : {}),
      });
    }
    case "unauthenticated":
      throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", { op: START_PURCHASE_TOOL, reason: "agent_api_key_required" });
    case "not_available":
      // The backend door is dark (404 `not_available`), or an explicit rail choice cannot be honoured (404
      // `not_available_on_this_rail`). Nothing is opened by this call, and retrying it cannot help, so it is a
      // definite answer, not "retry the same key" (an agent would loop). The dark door answers BEFORE its key
      // lookup, so the recovery keeps the warning that an earlier unknown-outcome purchase may exist.
      throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", {
        op: START_PURCHASE_TOOL, reason: "purchase_unavailable", refusal_code: created.code, retry_of_unknown_outcome_may_exist: true,
      });
    case "rejected":
      // The backend refused the caller's credentials before any write (401): no retry of this call can work.
      throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", { op: START_PURCHASE_TOOL, reason: "caller_credentials_rejected" });
    default:
      throw new PivotaCommerceError("CHECKOUT_OUTCOME_UNKNOWN", { reason: "purchase_outcome_unknown" });
  }
}
