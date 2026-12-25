'use strict';

// AN EMPTY PAGE SAYS THAT NOTHING WAS FOUND. A search for "setting spray for long days" or "stainless steel water bottle" was answered
// with "what should we prioritize? 1) Brand lookup 2) Scenario checklist", and one for a color corrector with a sentence about
// winter coats. The shopper had said what they want; the one thing to say is that we have none, so that an agent can use the
// products of another source beside this page, or search again in other words.
//
// Only a page without products, and only when the search says what is wanted. "Surprise me" and "a gift for my mom" keep their question.
// A page with products, a failed search and a refusal stay as they are. Nothing is searched, added or removed here.
//
// Flag: SEARCH_PLAIN_EMPTY_PAGE=1 (default off). Read per call.

const { namesSomething } = require('./requestedProduct');

const FLAG = 'SEARCH_PLAIN_EMPTY_PAGE';
const plainEmptyPage = (env = process.env) => String(env[FLAG] || '').trim() === '1';

// The same sentence as the public tier's EMPTY_SEARCH_NOTES.no_match (mcp-server/src/publicReadProjection.js).
const NO_MATCH = 'No products matched this search.';
const NO_MATCH_ZH = '没有找到符合这次搜索的商品。';
// The value of search_decision.final_decision on such a page. partnerSearchAnswer.js reads it.
const DECISION = 'no_match';
const ASKING = new Set(['NEEDS_CLARIFICATION', 'AMBIGUITY_CLARIFY']);
// Pages that are empty for a reason the shopper has to hear, or that did not finish. Their own words stay.
const OWN_REASON = new Set(['buyer_market_has_no_pricing_currency']);

const isObj = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The page asks a question, sends the shopper back to search, or gives a canned sentence. */
function plainMiss(body, query) {
  if (!plainEmptyPage() || !isObj(body) || !Array.isArray(body.products) || body.products.length || body.results?.length) return body;
  const metadata = isObj(body.metadata) ? body.metadata : {};
  const decision = isObj(metadata.search_decision) ? metadata.search_decision : {};
  const ordinaryMiss = metadata.failure_class === 'beauty_mainline_empty' && !body.error;
  if (!ordinaryMiss && (body.error || body.success === false || !['', 'success', 'ok'].includes(String(body.status || '').toLowerCase()))) return body;
  if (metadata.primary_recall_degraded === true || metadata.partial === true || metadata.degraded_reason || OWN_REASON.has(decision.decision_lock_reason)) return body;
  if (typeof body.reply !== 'string' && !body.clarification) return body;
  if (!namesSomething(query)) return body;
  const { clarification, follow_up_questions: questions, ...rest } = body;
  const ambiguity = isObj(body.intent) && isObj(body.intent.ambiguity) ? body.intent.ambiguity : null;
  return {
    ...rest,
    reply: /\p{Script=Han}/u.test(query) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query) ? NO_MATCH_ZH : NO_MATCH,
    ...(Array.isArray(body.reason_codes) ? { reason_codes: body.reason_codes.filter((code) => !ASKING.has(code)) } : {}),
    ...(ambiguity ? { intent: { ...body.intent, ambiguity: { ...ambiguity, needs_clarification: false, clarifying_questions: [] } } } : {}),
    metadata: { ...metadata, search_decision: { ...decision, final_decision: DECISION, clarify_triggered: false } },
  };
}

module.exports = { FLAG, DECISION, NO_MATCH, NO_MATCH_ZH, plainEmptyPage, plainMiss };
