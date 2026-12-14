import bounds from "../../safety-kernel/src/protocol/intakeBounds.cjs";

const object = (properties, required = Object.keys(properties)) => ({
  type: "object", properties, required, additionalProperties: false,
});
const text = { type: "string" };
const nullable = schema => ({ anyOf: [schema, { type: "null" }] });
const money = object({
  amount_minor: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  currency: { type: "string", pattern: "^[A-Z]{3}$" },
});
const checkoutId = { type: "string", pattern: "^hc_[a-f0-9]{64}$" };
const idempotencyKey = { type: "string", pattern: "^[A-Za-z0-9._:-]{8,128}$" };
const quantity = { type: "integer", minimum: 1, maximum: bounds.MAX_LINE_QUANTITY };
const either = properties => ({
  ...object(properties, []), oneOf: Object.keys(properties).map(key => ({ required: [key] })),
});
const checkoutResult = object({
  checkout_id: checkoutId,
  version: nullable(text),
  state: { enum: ["handoff_ready", "pending", "failed", "expired", "price_changed", "unverified", "seller_order_observed"] },
  reason: nullable(text),
  required_action: { enum: ["review_at_merchant", "check_existing_checkout", "check_with_merchant", "revalidate_offer"] },
  expires_at: nullable(text),
  expiry_basis: { const: "pivota_access_window" },
  merchant_expires_at: { type: "null" },
  market: { type: "string" },
  line_items: { type: "array", items: object({ merchant_id: text, product_id: text, variant_id: text, quantity, unit_price: money }) },
  cart_total: nullable(money),
  payable_total: nullable(money),
  shipping: nullable(money),
  tax: nullable(money),
  completion_paths: { type: "array", items: { const: "merchant_handoff" } },
  continue_url: nullable(text),
  inventory_reserved: { type: "null" },
});
const orderResult = object({
  order_id: nullable(text),
  checkout_id: nullable(checkoutId),
  order_status: { enum: ["unverified", "pending", "failed", "canceled", "merchant_confirmed", "seller_order_observed", "refund_pending", "refunded"] },
  source: { enum: ["storefront_handoff", "pivota_order"] },
  payment_status: nullable(text),
  fulfillment_status: nullable(text),
});

export const hostCheckoutTools = [
  {
    name: "prepare_checkout",
    description: "Prepare one exact variant for review on its seller's storefront. Use the latest live offer price and a stable key. The seller collects the address, shipping choice and payment. Check get_checkout with the original key after a lost response.",
    inputSchema: object({
      offer_ref: { type: "string", minLength: 1, maxLength: 2048 },
      market: { type: "string", pattern: "^[A-Z]{2}$" }, quantity,
      expected_unit_price: money, idempotency_key: idempotencyKey,
      customer_email: { type: "string", minLength: 3, maxLength: 254, description: "Receipt address if the signed-in identity has no email." },
    }, ["offer_ref", "market", "quantity", "expected_unit_price", "idempotency_key"]),
    outputSchema: checkoutResult,
  },
  {
    name: "get_checkout",
    description: "Recover an existing checkout by its ID or original preparation key, even before any order exists. A pending or unverified result requires checking the same operation.",
    inputSchema: either({ checkout_id: checkoutId, idempotency_key: idempotencyKey }),
    outputSchema: checkoutResult,
  },
  {
    name: "get_order_status",
    description: "Read a buyer-owned Pivota order or check seller order observation for a prepared checkout. A storefront referral conversion alone cannot confirm payment, shipment or the exact merchant order.",
    inputSchema: either({ checkout_id: checkoutId, order_id: { type: "string", pattern: "^[Oo][Rr][Dd]_[A-Za-z0-9_-]{1,120}$" } }),
    outputSchema: orderResult,
  },
];
