'use strict';

// THE REASONS A TOOL ERROR MAY BE LOGGED WITH, on the `mcp tools/call complete` line (`error_reason`).
//
// A refusal's code alone does not say what was refused. IDEMPOTENCY_CONFLICT is the code of a key that is too
// short, a key with a character that is not accepted, a key that is missing and a key that was already used for
// another request: four different things a partner is doing, one bucket in the logs. The refusal's own
// `detail.reason` tells them apart, so the completion line carries it.
//
// A CLOSED SET, AND ONLY LABELS. A reason is logged only when it is one of the strings below, each of them written
// in this repository's own code. Nothing a caller sent (a key, an id, a quantity, a message) can match one, so
// nothing a caller sent reaches the log through this field. A reason that is not listed is simply not logged: the
// line keeps its code. An IDEMPOTENCY_CONFLICT with no `error_reason` is the kernel ledger's "this key was already
// used for a different request", which carries no reason of its own.
//
// Loaded by the recorder that writes the line (./mcpToolCallOutcome.js) and by the tool-surface helper that reads
// the reason off the thrown error (mcp-server/src/toolCallOutcome.js): one list, so the two cannot disagree.

const intakeBounds = require('../../safety-kernel/src/protocol/intakeBounds.cjs');
const afterSalesAnswer = require('../../safety-kernel/src/protocol/afterSalesAnswer.cjs');

const MCP_TOOL_ERROR_REASONS = Object.freeze([
  // The shared intake bounds (safety-kernel/src/protocol/intakeBounds.cjs).
  intakeBounds.IDEMPOTENCY_KEY_TOO_SHORT_REASON,
  intakeBounds.IDEMPOTENCY_KEY_BAD_CHARACTERS_REASON,
  intakeBounds.QUANTITY_ABOVE_LINE_MAXIMUM_REASON,
  intakeBounds.DUPLICATE_LINE_REASON,
  // A state-changing call with no key: the executor's and the storefront cart's refusal, the UCP mapper's, the
  // kernel ledger's.
  'missing_idempotency_key',
  'ucp_idempotency_key_required',
  'missing_or_short_key',
  // A key that is already in use: the storefront cart's record of another request, the kernel ledger's states for
  // an earlier attempt under the same key, the purchase tool's.
  'storefront_cart_idempotency_key_reused',
  'in_flight',
  'race',
  'ambiguous_prior_attempt',
  'lease_lost_after_op',
  'purchase_idempotency_conflict',
  'purchase_in_progress',
  // An order that is already being charged, or was.
  'charge_in_progress',
  'charge_pending',
  'order_already_paid',
  // A money call after (or for) the order with no readable answer: the kernel's own unknown outcomes
  // (safety-kernel/src/errors.js KERNEL_OUTCOME_UNKNOWN_REASONS), counted apart from every other unknown outcome.
  'payment_outcome_unknown_after_order',
  'payment_link_outcome_unknown_after_order',
  'order_create_outcome_unknown',
  'after_sales_outcome_unknown',
  // A leftover call to the after-sales tool no door lists: the store that sold the order handles it.
  afterSalesAnswer.AFTER_SALES_BY_STORE_REASON,
  // A completion or payment link with no address to ship to; a buyer context the order service refused by name.
  'acp_fulfillment_address_required',
  'buyer_context_refused',
  // An order call the store refused by name because the seller is not taking orders.
  'merchant_not_accepting_orders',
  // A cancel by session id that did not cancel (an ordered session, an order call with an unknown outcome, a claim
  // given back mid-cancel), and a completion of a session a cancellation holds.
  'session_already_ordered',
  'session_order_outcome_unknown',
  'session_not_ordered_not_canceled',
  'session_canceled',
  // A cancel by order id with the upstream cancel off: nothing reaches the store, so the order is not canceled.
  'order_cancel_not_available',
  // A used session whose claim names no order.
  'checkout_session_order_outcome_unknown',
  // Production purchases are not enabled for this agent yet: finish onboarding on the developer Go-Live page.
  'agent_go_live_required',
]);

const LISTED = new Set(MCP_TOOL_ERROR_REASONS);

/** `value` when it is one of the listed reasons, else undefined. Never throws. */
function loggedToolErrorReason(value) {
  return typeof value === 'string' && LISTED.has(value) ? value : undefined;
}

module.exports = { MCP_TOOL_ERROR_REASONS, loggedToolErrorReason };
