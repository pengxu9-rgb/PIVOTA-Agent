'use strict';

// A boolean from upstream JSON can never attest to the loopback's own
// classification. Keep only a private fact on the native decision. The
// fact grants no source rights and is deliberately absent from JSON.
const HEADER = 'x-pivota-literal-beauty-page';
const stamp = require('node:crypto').randomUUID();

function send(res) {
  res.setHeader(HEADER, stamp);
}
const literal = new WeakSet();
const decisionOf = body => body?.metadata?.search_decision;
const has = body => literal.has(decisionOf(body));

function remember(body) {
  const decision = decisionOf(body);
  if (decision && typeof decision === 'object' && !Array.isArray(decision)) literal.add(decision);
}

function receive(body, headers, selfSearch) {
  if (selfSearch && headers?.[HEADER] === stamp) remember(body);
  return body;
}

function copy(from, to) {
  if (has(from)) remember(to);
  return to;
}

function strip(body) {
  const decision = decisionOf(body);
  if (!decision || !Object.hasOwn(decision, 'literal_beauty_page')) return body;
  const { literal_beauty_page, ...rest } = decision;
  return { ...body, metadata: { ...body.metadata, search_decision: rest } };
}

module.exports = { send, receive, copy, has, strip };
