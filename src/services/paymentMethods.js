'use strict';

/**
 * How a buyer said they want to pay, as `start_purchase` takes it and the backend reads it (pivota-backend
 * services/payment_orchestration/payment_programs.py). METHODS ONLY: never which partner takes the payment. Pivota
 * picks that, and no agent or buyer is told. A new method is one more word here, once the backend takes it.
 */
const PAYMENT_METHOD_FLAG = 'START_PURCHASE_PAYMENT_METHOD_ENABLED';
const NETWORKS = Object.freeze(['visa', 'mastercard']);
const WALLETS = Object.freeze(['shop_pay']);
const MAX_METHODS = 8;

const PAYMENT_METHOD_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false, required: ['type'],
  description: 'How the buyer said they want to pay: {"type":"card","network":"visa"} or {"type":"wallet","wallet":"shop_pay"}. '
    + 'Send it only when the buyer told you; otherwise omit it, and do not ask just to fill it in. If it is not available here, '
    + 'nothing is opened and the answer lists what is. Keep it unchanged when you retry a call.',
  properties: {
    type: { type: 'string', enum: ['card', 'wallet'] },
    network: { type: 'string', enum: [...NETWORKS], description: 'The card network. With type card only.' },
    wallet: { type: 'string', enum: [...WALLETS], description: 'With type wallet only.' },
  },
});

/** One method in exactly the backend's shape, rebuilt from our own words, or null. */
function readPaymentMethod(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2) return null;
  if (value.type === 'card' && NETWORKS.includes(value.network)) return { type: 'card', network: value.network };
  if (value.type === 'wallet' && WALLETS.includes(value.wallet)) return { type: 'wallet', wallet: value.wallet };
  return null;
}

/**
 * The methods a backend refusal offers instead (`detail.payment_methods`, else `payment_methods`), or null when it sent
 * no list. A method this gateway has no word for is left out: the buyer is offered only what the tool can send.
 */
function readPaymentMethods(body) {
  const from = body && typeof body === 'object' ? body : {};
  const detail = from.detail && typeof from.detail === 'object' ? from.detail : {};
  const list = detail.payment_methods !== undefined ? detail.payment_methods : from.payment_methods;
  if (!Array.isArray(list) || list.length > MAX_METHODS) return null;
  return list.map(readPaymentMethod).filter(Boolean);
}

module.exports = { PAYMENT_METHOD_FLAG, PAYMENT_METHOD_SCHEMA, readPaymentMethod, readPaymentMethods };
