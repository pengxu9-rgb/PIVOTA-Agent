// The native tool surface's argument refusal (commerceToolSurface.js re-exports it; toToolError trusts it by class).
// In its own module so the purchase tools (purchaseLink.js, orchestratedPurchaseTool.js), which commerceToolSurface.js
// imports, can raise the same class without importing the surface back.
import marketRefusal from "../../src/services/marketNotSupported.js";
import storeRefusal from "../../src/services/storefrontRefusal.js";

export const MARKET_NOT_SUPPORTED = marketRefusal.MARKET_NOT_SUPPORTED;

export class ToolValidationError extends Error {
  constructor(message, code = "INVALID_ARGUMENTS") {
    super(message);
    this.name = "ToolValidationError";
    this.code = code;
  }
}

export function storeLimitError(result, op) {
  if (result?.kind !== "refused" || result.code !== storeRefusal.LIMIT
      || result.http_status !== 429 || !storeRefusal.validDelay(result.retry_after_seconds)) return null;
  const error = new ToolValidationError("Store checks are rate limited. Wait before retrying.", "STORE_CHECK_RATE_LIMITED");
  error.retriable = true;
  error.detail = { reason: storeRefusal.LIMIT, retry_after_seconds: result.retry_after_seconds, op };
  return error;
}

export function purchaseRefusalWire(error, body) {
  const detail = error.detail;
  if (!detail || !["prepare_purchase", "start_purchase", "read_storefront_product"].includes(detail.op)) return;
  const start = detail.op === "start_purchase";
  if (error instanceof ToolValidationError && error.code === "STORE_CHECK_RATE_LIMITED"
      && detail.reason === storeRefusal.LIMIT && storeRefusal.validDelay(detail.retry_after_seconds)) {
    body.detail = { reason: storeRefusal.LIMIT, retry_after_seconds: detail.retry_after_seconds,
      ...storeRefusal.buyerGuidance(storeRefusal.LIMIT) };
    body.recovery = start
      ? "If an earlier attempt has an unknown outcome, check get_order first. After detail.retry_after_seconds retry only the identical request with the same idempotency_key."
      : "Wait detail.retry_after_seconds before retrying the same product check.";
  }
  if (error.code === "OPERATION_NOT_ALLOWED" && start && detail.another_address === true) {
    body.message = "This store has another main address than the one in this link.";
    body.recovery = "Check get_order first if an earlier attempt has an unknown outcome. This call opened nothing. "
      + "Call prepare_purchase with this link, then start with the merchant_domain and product_url that it returns.";
    return;
  }
  if (error.code === "OPERATION_NOT_ALLOWED" && body.detail
      && (start ? body.detail.refusal_code : body.detail.reason) === "row_variant_unverified") {
    const message = storeRefusal.verificationMessage(detail.verification_reason);
    const guidance = storeRefusal.buyerGuidance(detail.verification_reason);
    const again = detail.ask_without_option === true ? " " + storeRefusal.LIST_OPTIONS_AGAIN : "";
    if (!detail.verification_reason && again) {
      // The answer says no more than "not verified". What to do next is the useful part.
      body.message = "The store did not confirm this option. Its number may be outdated.";
      body.recovery = (start ? "Check get_order first if an earlier attempt has an unknown outcome. " : "")
        + "Do not start a purchase for it." + again;
      return;
    }
    if (!message || !guidance) return;
    if (start && detail.catalog_item === true) {
      // Bought by product_id: the agent holds no page link, so prepare_purchase cannot answer it. The store was asked and
      // did not confirm; our stored price is never used instead (the owner's rule).
      Object.assign(body.detail, {
        verified: false,
        suggestion: guidance.next_actions.includes("ask_product_link") ? "Which size or colour do you want?" : guidance.suggestion,
        next_actions: guidance.next_actions.filter((action) => action !== "ask_product_link" && action !== "buy_on_store_site"),
        verification_reason: detail.verification_reason,
      });
      body.message = message;
      body.recovery = "Check get_order first if an earlier attempt has an unknown outcome. This call opened nothing. "
        + (guidance.next_actions[0] === "retry_after"
          ? "Wait a moment, then repeat the identical start_purchase once, with the same idempotency_key. If the store still does not confirm, use get_offers to find another seller."
          : guidance.next_actions[0] === "choose_variant"
            ? "Do not repeat it for this option. Read get_product again and let the buyer choose, or use get_offers to find another seller."
            : "Do not repeat it. Use get_offers or get_alternatives to find another seller.");
      return;
    }
    Object.assign(body.detail, guidance);
    body.detail.verification_reason = detail.verification_reason;
    body.message = message;
    body.recovery = (start ? "Check get_order first if an earlier attempt has an unknown outcome. " : "")
      + "Do not start a purchase until prepare_purchase verifies the buyer's exact item and price."
      + storeRefusal.previewGuidance(guidance) + again;
  }
}

/**
 * MARKET_NOT_SUPPORTED, with its data (src/services/marketNotSupported.js: `{ code, field, value, supported_markets,
 * [supported_currencies], problems }`) on `detail`, read through the one reader, and a fixed `recovery`. Null when the
 * data is not readable: the caller then answers as it would without it.
 */
export function marketNotSupportedError(raw, { recovery } = {}) {
  const detail = marketRefusal.readMarketRefusal(raw);
  if (!detail) return null;
  const named = detail.problems.map(({ field, value }) => `${field} ${value}`).join(", ");
  const served = [
    `markets ${detail.supported_markets.join(", ") || "(none)"}`,
    ...(detail.supported_currencies ? [`currencies ${detail.supported_currencies.join(", ") || "(none)"}`] : []),
  ].join("; ");
  const error = new ToolValidationError(`This purchase names a market it does not serve (${named}). Served: ${served}.`, MARKET_NOT_SUPPORTED);
  error.detail = detail;
  error.retriable = false;
  error.recovery = typeof recovery === "string" ? recovery
    : "nothing was opened; do not retry for this market: tell the buyer, and buy only for a market in detail.supported_markets";
  return error;
}

/** The wire members of a MARKET_NOT_SUPPORTED error (toToolError): its data re-read, never trusted as set. */
export function marketNotSupportedWire(error) {
  if (!(error instanceof ToolValidationError) || error.code !== MARKET_NOT_SUPPORTED) return null;
  const detail = marketRefusal.readMarketRefusal(error.detail);
  if (!detail) return null;
  return { detail, recovery: typeof error.recovery === "string" ? error.recovery : undefined };
}
