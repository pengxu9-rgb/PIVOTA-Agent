// Native MCP only. The gateway supplies a fresh authorization decision for
// each inventory and each read. Nothing is cached or served via UCP.
import history from "../../src/services/recentOrderHistory.js";
import { ToolValidationError } from "./toolValidationError.js";

export const recentOrdersTool = {
  name: "list_recent_orders",
  title: "Find a recent order",
  description: "Find recent orders placed through this app’s AgenPaz checkout for the signed-in buyer. " +
    "Only supported completed purchases appear, newest first. Completed means placed. Ask which order if several match. " +
    "Use get_order with the selected order_id for the latest information and a fresh private receipt when available. " +
    "An absent receipt does not rule out an order. Never start another purchase based on this list.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 10, default: 5 },
      before: { type: "string", pattern: "^pp_[0-9a-f]{24}$", description: "Use next_before from the last page." },
    },
  },
};

export async function listRecentOrders(args, client) {
  const query = history.historyQuery(args);
  if (!query) throw new ToolValidationError("Only an integer limit from 1 to 10 and a previous next_before are accepted.");
  const result = await client.listRecentOrders(query);
  if (result.kind === "accepted") return result.page;
  if (result.kind === "invalid") throw new ToolValidationError("Try the first page again without before.");
  if (result.kind === "rejected" || result.kind === "unauthenticated") {
    throw new ToolValidationError("Sign in again to view recent orders.", "USER_AUTH_REQUIRED");
  }
  const error = new ToolValidationError(
    "Recent orders are unavailable. Try again later. Do not repeat checkout.", "MERCHANT_UNAVAILABLE");
  error.retriable = true;
  throw error;
}
