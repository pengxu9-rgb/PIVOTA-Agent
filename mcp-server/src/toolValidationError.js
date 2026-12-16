// The native tool surface's argument refusal (commerceToolSurface.js re-exports it; toToolError trusts it by class).
// In its own module so the purchase tools (purchaseLink.js, orchestratedPurchaseTool.js), which commerceToolSurface.js
// imports, can raise the same class without importing the surface back.
import marketRefusal from "../../src/services/marketNotSupported.js";

export const MARKET_NOT_SUPPORTED = marketRefusal.MARKET_NOT_SUPPORTED;

export class ToolValidationError extends Error {
  constructor(message, code = "INVALID_ARGUMENTS") {
    super(message);
    this.name = "ToolValidationError";
    this.code = code;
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
