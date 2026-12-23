/*
 * deliveryDetailsTool.js — `add_delivery_details`: the email and address the buyer gave in the chat, for their purchase that is
 * already open and still waits for them (docs/orchestrated-purchase-tool.md, "add_delivery_details"). Native MCP only.
 *
 * The buyer's page asks for them too, and whoever is first counts: this fills only what is missing and never replaces anything.
 * It is there only while the buyer SEES both on that page before approving and can change them there
 * (src/agenpas/config.js chatDelivery), because a chat can hear an address wrong. The backend decides everything; nothing the
 * buyer said is logged or comes back in an answer: a refusal names the field, never its value.
 */

import { agentPurchaseOrder } from "../../safety-kernel/src/protocol/canonicalExecutor.js";
import { PivotaCommerceError } from "../../safety-kernel/src/errors.js";
import { addressArgumentProblems, backendShippingAddress, PURCHASE_ADDRESS } from "./orchestratedPurchaseTool.js";
import { ToolValidationError } from "./toolValidationError.js";

export const ADD_DELIVERY_DETAILS = "add_delivery_details";

export const ADD_DELIVERY_DETAILS_TOOL = Object.freeze({
  name: ADD_DELIVERY_DETAILS,
  title: "Add delivery details to an open purchase",
  description:
    "Add the email and delivery address the buyer gave in this chat to a purchase that is already open and still asks for them " +
    "(its `next_action.kind` is `shipping_address`). Send only what the buyer said, as they said it; never guess a part. " +
    "It fills only what is missing and never changes what is there: the buyer sees both on their AgenPaz page before approving, " +
    "and corrects them there. Give them the newest `agenpas_url`, then poll get_order.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: "object", additionalProperties: false, required: ["order_id"],
    properties: {
      order_id: { type: "string", description: "The order_id start_purchase returned." },
      customer_email: { type: "string", description: "The buyer's email for the order. Omit it if the purchase has one." },
      shipping_address: PURCHASE_ADDRESS,
    },
  },
});

const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));
const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";

/** The arguments without a contact field the host did not use (some send every listed field, an unused one as null). */
function withoutUnused(args) {
  const out = { ...args };
  for (const field of ["customer_email", "shipping_address"]) if (out[field] === null) delete out[field];
  return out;
}

export function deliveryDetailsProblems(args) {
  const problems = [];
  if (!nonEmpty(args.order_id)) problems.push({ field: "order_id", message: "is required" });
  if (args.customer_email !== undefined && !nonEmpty(args.customer_email)) problems.push({ field: "customer_email", message: "must be the buyer's email" });
  if (args.shipping_address !== undefined) problems.push(...addressArgumentProblems(args.shipping_address));
  if (args.customer_email === undefined && args.shipping_address === undefined) {
    problems.push({ field: "customer_email or shipping_address", message: "is required: send what the buyer gave" });
  }
  return problems;
}

// The backend's field names and codes (never a value), in this tool's own names.
const FIELD = Object.freeze({
  email: "customer_email", firstName: "shipping_address.name", lastName: "shipping_address.name", phone: "shipping_address.phone",
  addressLine1: "shipping_address.address_line1", addressLine2: "shipping_address.address_line2", city: "shipping_address.city",
  region: "shipping_address.state", postalCode: "shipping_address.postal_code", country: "shipping_address.country",
});
const SAYS = Object.freeze({ required: "is required: ask the buyer", invalid: "is not valid: check it with the buyer", too_long: "is too long",
  unsupported: "is not the country this purchase was opened for" });
const SAYS_OF = Object.freeze({
  "shipping_address.name": "must be the recipient's full name (given and family name)",
  "shipping_address.phone": "must be in international format: '+', the country code, then the number (e.g. '+14155550100')",
});

function backendProblems(fieldErrors) {
  const seen = new Map();
  for (const [name, code] of Object.entries(isPlainObject(fieldErrors) ? fieldErrors : {})) {
    const field = Object.hasOwn(FIELD, name) ? FIELD[name] : null;
    if (field && !seen.has(field)) seen.set(field, SAYS_OF[field] || (Object.hasOwn(SAYS, code) ? SAYS[code] : "is not valid"));
  }
  return [...seen].map(([field, message]) => ({ field, message }));
}

const problemsError = (problems) => new ToolValidationError(
  `${ADD_DELIVERY_DETAILS}: ${problems.map(({ field, message }) => `${field} ${message}`).join("; ")}. Nothing was changed.`);

const notFound = () => new PivotaCommerceError("QUOTE_NOT_FOUND", { op: ADD_DELIVERY_DETAILS, reason: "order_not_found" });
const refusal = (reason) => new PivotaCommerceError("OPERATION_NOT_ALLOWED", { op: ADD_DELIVERY_DETAILS, reason });

/** Checked before the buyer is looked at, as on start_purchase. Returns the arguments to use. */
export function checkedDeliveryDetails(args) {
  const used = withoutUnused(args);
  const problems = deliveryDetailsProblems(used);
  if (problems.length > 0) throw problemsError(problems);
  return used;
}

/** One write, never a retry of our own: the same call again is safe, and says so. Resolves `{ order, deliveryDetails }`. */
export async function addDeliveryDetails(args, client) {
  if (!client || typeof client.addDeliveryDetails !== "function") throw refusal("not_available");
  const orderId = args.order_id.trim();
  let done;
  try {
    done = await client.addDeliveryDetails(orderId, {
      ...(args.customer_email !== undefined ? { email: args.customer_email.trim() } : {}),
      ...(args.shipping_address !== undefined ? { shipping_address: backendShippingAddress(args.shipping_address) } : {}),
    });
  } catch {
    done = { kind: "unavailable" };
  }
  switch (done && done.kind) {
    case "accepted":
      return { order: agentPurchaseOrder(orderId, { kind: "accepted", purchase: done.purchase }), deliveryDetails: done.deliveryDetails };
    case "invalid": {
      const problems = backendProblems(done.field_errors);
      throw problems.length > 0 ? problemsError(problems) : refusal("delivery_details_refused");
    }
    case "refused": throw refusal(done.code);
    // Also a made-up id, which the client never sends: the same answer, so it teaches nothing.
    case "not_found": throw notFound();
    case "not_available": throw refusal("not_available");
    case "unauthenticated": throw refusal("agent_api_key_required");
    case "rejected": throw refusal("caller_credentials_rejected");
    default: throw new PivotaCommerceError("MERCHANT_UNAVAILABLE", { op: ADD_DELIVERY_DETAILS, reason: "delivery_details_unknown" });
  }
}

const ON_THE_PAGE = "give the buyer their AgenPaz page (get_order has a fresh agenpas_url while the step is open)";
const COPY = Object.freeze({
  delivery_details_already_set: {
    message: "This purchase already has other delivery details, so nothing was changed. Only the buyer can change them, on their AgenPaz page, until they approve.",
    recovery: `${ON_THE_PAGE}: they see the address and email there and correct them with Change; do not start another purchase for this`,
  },
  delivery_details_closed: {
    message: "This purchase does not ask for delivery details any more, so nothing was changed.",
    recovery: "read it with get_order and go on from its next_action; do not start another purchase for this",
  },
  purchase_ended: {
    message: "This purchase has ended, so nothing was changed.",
    recovery: "read it with get_order and tell the buyer; start another purchase only if they want one",
  },
  shipping_country_unsupported: {
    message: "Delivery to this purchase's country is not available right now, so nothing was changed.",
    recovery: "read it with get_order and tell the buyer; do not send another country",
  },
  order_not_found: {
    message: "This buyer has no purchase with this order_id, so nothing was changed.",
    recovery: "use the order_id start_purchase returned for this buyer; do not start another purchase for this",
  },
  not_available: {
    message: "Delivery details can't be added from the chat for this purchase right now, so nothing was changed.",
    recovery: `${ON_THE_PAGE}: they enter their email and address there`,
  },
  agent_api_key_required: {
    message: "This connection can't add delivery details to a purchase.",
    recovery: `${ON_THE_PAGE}: they enter their email and address there`,
  },
  caller_credentials_rejected: {
    message: "Pivota did not accept this connection's credentials, so nothing was changed.",
    recovery: "do not retry with the same credentials; ask the buyer to sign in again, or use valid ones",
  },
  delivery_details_unknown: {
    message: "Whether the delivery details were saved is not known yet.",
    recovery: "send the same call again: it is safe, saves them once and never replaces anything; or read the purchase with get_order",
  },
  default: {
    message: "The delivery details were not taken, so nothing was changed.",
    recovery: `${ON_THE_PAGE}: they enter their email and address there`,
  },
});

/** toToolError's words for this tool's own refusals: our reasons only, never a value from the request. */
export function deliveryDetailsRefusalWire(error, body) {
  const detail = error instanceof PivotaCommerceError ? error.detail : null;
  if (!isPlainObject(detail) || detail.op !== ADD_DELIVERY_DETAILS || !/^[a-z0-9_]{1,64}$/.test(detail.reason)) return;
  body.detail = { reason: detail.reason };
  Object.assign(body, Object.hasOwn(COPY, detail.reason) ? COPY[detail.reason] : COPY.default);
}
