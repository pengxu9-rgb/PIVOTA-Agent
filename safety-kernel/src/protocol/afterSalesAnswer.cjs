'use strict';

// WHO HANDLES A RETURN, A REFUND, AN EXCHANGE OR A PROBLEM WITH AN ORDER: the store that sold it (decision D-03,
// 2026-11-08: a refund is asked of the merchant, never executed by Pivota). Pivota files none of them for a buyer, on
// any rail and for any store, so `request_after_sales` is a refusal-only operation (canonicalContract.js) that no tool
// door lists (decision D-15). A call that still arrives gets ONE answer, before its arguments, its key, its buyer or its
// order are looked at: it reads the same for every id, so it tells nobody whether an order exists, and nothing is sent.
// get_order says the same on an order the buyer has placed.
//
// Before this, the same call was told "The merchant is temporarily unreachable. Please try again shortly." (retriable)
// for a refund on a connected store, and "That quote is no longer available. Let me get a new price." for a purchase:
// one sends an agent into a retry loop, the other towards buying the item twice.
//
// THE WORDS NEVER SAY WHAT THIS CALL DID ("nothing was filed"): they say what Pivota does not do, which is true of every
// call. A test holds them to that.
//
// A .cjs file because two kinds of reader load it: the kernel and the tool surface (ESM), and the gateway's CommonJS.

const AFTER_SALES_BY_STORE_REASON = 'after_sales_handled_by_store';
// get_order found no order it may show this caller. Not "there is none": it may be another caller's, or this buyer's own
// from an earlier session, and the words have to be true of all three.
const ORDER_NOT_FOUND_REASON = 'order_not_found';

const HOW_TO_REACH = "on its website or through the contact details in the store's order confirmation email";

const ANSWERS = Object.freeze({
  [AFTER_SALES_BY_STORE_REASON]: Object.freeze({
    message: `Returns, refunds, exchanges and other problems with an order are handled by the store that sold it. Pivota cannot request them for the buyer. The buyer contacts the store directly, ${HOW_TO_REACH}. Retrying this call will not change this.`,
    recovery: 'do not retry; tell the buyer to contact the store that sold the order (get_order names the store when it is known); do not start another purchase in its place',
  }),
  [ORDER_NOT_FOUND_REASON]: Object.freeze({
    message: `No order with this id can be read here. Check the order id. If the buyer already placed this order, the store that sold it can answer about it, ${HOW_TO_REACH}.`,
    recovery: 'check the order id; if the buyer already placed this order, tell them to contact the store that sold it; do not start another purchase in its place',
  }),
});

/** The curated members of a kernel error that gives one of the answers above (buyerIntake.js surfaceableIntakeRefusal). */
const curated = (reason) => ({ acp_message: ANSWERS[reason].message, acp_detail: { reason } });

/** The `detail` of a refused request_after_sales. */
function afterSalesRefusalDetail() {
  return { reason: AFTER_SALES_BY_STORE_REASON, ...curated(AFTER_SALES_BY_STORE_REASON) };
}

/** The `detail` of a get_order that found nothing: the reader's own (its `reason` is for our logs), with the words. */
function orderNotFoundDetail(detail) {
  return { ...detail, ...curated(ORDER_NOT_FOUND_REASON) };
}

/** The recovery of an error that gives one of the answers above, else null. Read off the PUBLIC detail, never `reason`. */
function recoveryOf(error) {
  const reason = error && error.detail && error.detail.acp_detail ? error.detail.acp_detail.reason : null;
  return typeof reason === 'string' && Object.hasOwn(ANSWERS, reason) ? ANSWERS[reason].recovery : null;
}

// ---- the same fact on an order the buyer has placed (get_order) ---------------------------------------------------

// A bare host name: no scheme, port, path or query, so an answer never carries a link the store did not give us.
const STORE_DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/i;

const HOW_TO_REACH_WITH_CONTACT = "using the contact details given here or those in the store's order confirmation email";
const BUYER_CONTACTS = (how) => `The buyer contacts the store directly, ${how}, and gives the order number from that email.`;
// A store that publishes a contact page and no email. The page may hold a form, a phone number or a chat, so the form is
// an "if". An agent may fill it in; the buyer reads it and sends it, because it is the buyer's message to the store.
const BUYER_USES_THE_PAGE = "The store takes these on its contact page: give the buyer the link in contact.page_url to open. If the page has a form and you can fill in web pages, you may prefill it with the order number from the store's order confirmation email and what the buyer needs; the buyer checks it and sends it.";

// A store's contact is read after somebody buys there, so an order read at once may not have it yet. Nothing is pushed: the
// agent finds it on the same order later.
const CONTACT_MAY_FOLLOW = "Pivota looks for the store's published contact after an order: when the buyer needs the store, call get_order for this order again, and after_sales.contact has it if one was found.";

// How the store can be reached, as the backend read it from the store's own public pages (`store_support` on the
// purchase read). The backend decides WHICH address may be given and for how long; here only the shape is held, field by
// field, so nothing else in that object can reach an agent. A page is given only on the host of the store that sold the
// order. Any doubt leaves the field out, and no usable field leaves the contact out: the words then stand on their own.
const CONTACT_SOURCES = new Set(['store_page', 'merchant']);
const CONTACT_EMAIL = /^(?=.{6,254}$)[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9_])?@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9])$/i;
const CONTACT_PATH = /^\/[A-Za-z0-9_/-]{1,200}$/;
const UTC_INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
// A real moment, spelled the one way the backend spells it: 31 February parses, but does not come back the same.
const isInstant = (value) => typeof value === 'string' && UTC_INSTANT.test(value) && !Number.isNaN(Date.parse(value))
  && new Date(value).toISOString() === value.replace('Z', '.000Z');
const bareHost = (host) => host.toLowerCase().replace(/^www\./, '');

function contactPage(value, storeDomain) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  // Rebuilt from host and path alone: no other scheme, port, sign-in, query, fragment or re-spelled path equals it.
  return value === `https://${url.hostname}${url.pathname}` && CONTACT_PATH.test(url.pathname) && bareHost(url.hostname) === bareHost(storeDomain) ? value : null;
}

function storeContact(raw, storeDomain) {
  if (!raw || typeof raw !== 'object') return null;
  if (!CONTACT_SOURCES.has(raw.source) || !isInstant(raw.checked_at)) return null;
  const email = typeof raw.email === 'string' && CONTACT_EMAIL.test(raw.email) && !raw.email.includes('..') ? raw.email : null;
  const page = contactPage(raw.page_url, storeDomain);
  if (!email && !page) return null;
  return { ...(email ? { email } : {}), ...(page ? { page_url: page } : {}), source: raw.source, checked_at: raw.checked_at };
}

/**
 * get_order's `after_sales`: who handles a return or refund, the store's domain when we hold one, and how to reach that
 * store when `support` (the backend's `store_support`) says so. No contact without a store to name. `mayFollow`: contacts
 * are given out here, so an order without one is worth reading again.
 */
function storeAfterSales(storeDomain, support, mayFollow = false) {
  const known = typeof storeDomain === 'string' && STORE_DOMAIN.test(storeDomain);
  const contact = known ? storeContact(support, storeDomain) : null;
  return {
    handled_by: 'store',
    ...(known ? { store_domain: storeDomain.toLowerCase() } : {}),
    ...(contact ? { contact } : {}),
    message: `Returns, refunds, exchanges and other problems with this order are handled by the store that sold it, not by Pivota. ${
      contact && !contact.email ? BUYER_USES_THE_PAGE : BUYER_CONTACTS(contact ? HOW_TO_REACH_WITH_CONTACT : HOW_TO_REACH)}${
      known && !contact && mayFollow ? ` ${CONTACT_MAY_FOLLOW}` : ''}`,
  };
}

module.exports = {
  AFTER_SALES_BY_STORE_REASON,
  ORDER_NOT_FOUND_REASON,
  ANSWERS,
  afterSalesRefusalDetail,
  orderNotFoundDetail,
  recoveryOf,
  storeAfterSales,
};
