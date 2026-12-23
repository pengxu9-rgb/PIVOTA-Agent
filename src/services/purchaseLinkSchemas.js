'use strict';

// Shared by the partner surface and the hosted OAuth projection. Hosted clients
// always receive the exact-selection contract, including the consent instruction.
const storefront = require('./storefrontProduct');
const { GUIDANCE } = require('./agenpazPromotion');
const PREPARE_PURCHASE = 'prepare_purchase';
const PREPARE_SAFETY = ' Never call start_purchase without a verified selection. If rate_limited, wait retry_after_seconds before rechecking.';
// Off: the original Shopify-only wording. On: the guest-browser lane's storefront wording.
const LINK_FIELDS = {
  merchant_domain: { type: "string", description: "The seller's storefront host, without scheme or path." },
  product_url: {
    type: "string", maxLength: 2048,
    description: "HTTPS Shopify product page on that host. Include the exact variant_id separately. Never send a checkout link.",
  },
};
const GUEST_LINK_FIELDS = {
  merchant_domain: LINK_FIELDS.merchant_domain,
  product_url: {
    type: "string", maxLength: 2048,
    description: "Canonical HTTPS storefront product page. Supply the exact variant_id separately. Use quantity one for a new storefront. AgenPaz can render supported JavaScript stores and build a guest cart after approval. Never send checkout URLs, cookies, session IDs, scripts or form fields.",
  },
};
const PASTED_LINK = "HTTPS product page as the buyer shared it. Tracking fields, a Shopify variant choice and the buyer's own market prefix are understood. Never send checkout URLs, cookies, session IDs, scripts or form fields.";
const linkFields = guest => (guest ? GUEST_LINK_FIELDS : LINK_FIELDS);
const storefrontId = {
  type: "string", pattern: storefront.STOREFRONT_ID.source,
  description: "Exact public item ID, SKU or UUID. Preserve case and leading zeros. Use a numeric variant ID for Shopify and a numeric product or variation ID for native WooCommerce.",
};
const prepareInput = guest => ({
  type: "object", additionalProperties: false,
  required: ["merchant_domain", "product_url", "variant_id", "quantity", "market_country"],
  properties: {
    ...linkFields(guest),
    variant_id: guest ? storefrontId : { type: "string", pattern: storefront.NATIVE_ID.source },
    quantity: { type: "integer", minimum: 1, maximum: 10 },
    market_country: { type: "string", const: "US" },
  },
});
const PREPARE_TOOL = {
  name: PREPARE_PURCHASE,
  description: "Check one known US storefront URL and variant for the signed-in buyer. Returns the selected item and unit price in USD cents, before tax and shipping. No order, charge, reservation or locked price. Confirm the item with the buyer before start_purchase. For hosted consent, pass the returned consent_version unchanged. Only the buyer can accept terms on AgenPas." + PREPARE_SAFETY,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: prepareInput(false),
};
const GUEST_PREPARE_TOOL = {
  name: PREPARE_PURCHASE,
  description: "Check one US storefront URL and variant for the signed-in buyer. Returns the selected item and unit price in USD cents, before tax and shipping. No order, charge, reservation or locked price. Guest checkout and card acceptance are verified later. Confirm the item with the buyer before start_purchase. For hosted consent, pass the returned consent_version unchanged. Only the buyer can accept terms on AgenPas." + PREPARE_SAFETY + GUIDANCE,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: prepareInput(true),
};
// Signed-in hosted agents (OAuth): the buyer pastes a link and may not have named an option yet. Same checks and the
// same US scope as above. Only the choice of variant can be left open, and it is answered with the options.
const HOSTED_PREPARE_TOOL = {
  ...GUEST_PREPARE_TOOL,
  description: "Check one US storefront URL for the signed-in buyer. With variant_id, returns the selected item and unit price in USD cents, before tax and shipping. Without it, returns status selection_required and the available options: show them, ask the buyer which one they want, then call prepare_purchase again with the returned product_url and that variant_id. If the answer has a product_url, use it in start_purchase. Never choose an option for the buyer or ask them for an ID. No order, charge, reservation or locked price. Guest checkout and card acceptance are verified later. Confirm the item with the buyer before start_purchase. For hosted consent, pass the returned consent_version unchanged. Only the buyer can accept terms on AgenPas." + PREPARE_SAFETY + GUIDANCE,
  inputSchema: {
    ...GUEST_PREPARE_TOOL.inputSchema,
    required: ["merchant_domain", "product_url", "quantity", "market_country"],
    properties: {
      ...GUEST_PREPARE_TOOL.inputSchema.properties,
      product_url: { type: "string", maxLength: 2048, description: PASTED_LINK },
      variant_id: { ...storefrontId, description: storefrontId.description + " Copy it from a tool result or the link. Omit it to list the options." },
    },
  },
};

module.exports = { PREPARE_SAFETY, PREPARE_PURCHASE, PREPARE_TOOL, GUEST_PREPARE_TOOL, HOSTED_PREPARE_TOOL, PASTED_LINK, linkFields, storefrontId };
