'use strict';

// NO TEXT AN AGENT OR A BUYER CAN READ NAMES THE PAYMENT PARTNER. Tool descriptions, checkout messages, refusals and
// recoveries say "our payment partner"; a partner-visible answer never says which provider runs a purchase.
//
// Identifiers that still carry the name are a different thing: a caller sends them back, or other code matches them, so
// renaming one is a contract change with its own decision. They are listed ONE BY ONE below and may only shrink.
//
//   1. the published tool lists, over every dial combination that changes their text: once the listed identifiers are
//      taken out, nothing names the partner, and the identifiers published are exactly the listed ones;
//   2. every string in the modules that write agent- and buyer-facing answers (all of them, not a list of messages, so
//      a sentence added tomorrow is read too);
//   3. the extension schema to be hosted, and the script files the buyer's page is served (comments included).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const { createAgenpasLinkMinter } = require('../src/agenpas/link');

const ROOT = path.join(__dirname, '..');

// The name as a word of its own or as one part of an identifier, not inside another word ("reapply", "reaper").
const PARTNER_NAME = /(?<![a-z])(?:reap|prava)(?![a-z])|\b(?:Reap|Prava)(?![a-z])/i;
// One identifier-shaped run of characters that contains the name.
const IDENTIFIER = /[A-Za-z0-9_$][A-Za-z0-9_.$/#:-]*/g;

// What the tool lists may still publish, and why each cannot simply be reworded.
const PUBLISHED_IDENTIFIERS = Object.freeze([
  'cc.pivota.reap_seller', // the UCP vendor capability id (/.well-known/ucp)
  'checkout.reap.expected_merchant_domain', // the request member `checkout.reap`
  'reap', // the same member's key, and start_purchase's payment_preference.rail value
  'reap-agentic-v1', // the example buyer consent_version, stored with a purchase
  'reap.available_with_consent', // message codes (messages[].code) a platform may branch on
  'reap.merchant_domain',
  'reap.merchant_id',
  'reap_', // the prefix of a checkout id
  'reap_variant', // checkout.reap.item_source value
]);
// What a sentence (a description or a message) may quote: the same, and three more that only messages quote. Never the
// bare `reap`: in a sentence that is the name.
const MESSAGE_IDENTIFIERS = Object.freeze([
  ...PUBLISHED_IDENTIFIERS.filter((id) => id !== 'reap'),
  'checkout.reap',
  'reap.contact_reentry_needed',
  'reap.contact_reentry_unavailable',
]);
// Whole sentences read as they are: a refusal quoting the `rail` values a caller may send, and two server log labels.
const EXACT_TEXTS = Object.freeze(['must be reap, a2a or shop_pay', 'reap agentic lane', 'reap agentic backend call']);

const namedTokens = (text) => (String(text).match(IDENTIFIER) || [])
  .map((token) => token.replace(/[.:/-]+$/, ''))
  .filter((token) => PARTNER_NAME.test(token));
const isName = (token) => /^(?:Reap|REAP|Prava|PRAVA)$/.test(token);
/** The tokens of a text that name the partner and are not one of the allowed identifiers. */
const offending = (text, allowed) => namedTokens(text).filter((token) => isName(token) || !allowed.includes(token));

/** Every string of a JSON value: keys, and values. A key or a value without a space is an identifier, not a sentence. */
function jsonStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => jsonStrings(item, out));
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) { out.push(key); jsonStrings(item, out); }
  return out;
}
const offendingIn = (value, identifiers) => jsonStrings(value)
  .flatMap((text) => offending(text, /\s/.test(text) ? MESSAGE_IDENTIFIERS : identifiers).map((token) => `${token}: ${text.slice(0, 120)}`));

async function withEnv(vars, fn) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('the check itself: it sees the name in prose, and not in a listed identifier or another word', () => {
  for (const text of [
    'fulfilled through the Reap payment partner', "on Reap's own pages", 'its payment partner (Reap) names', 'a Reap checkout.',
    'the reap route', 'opened at Prava', 'send `checkout.reap.something_new`', 'through Reap: the answer', 'a non-Reap one',
  ]) assert.notDeepEqual(offending(text, MESSAGE_IDENTIFIERS), [], text);
  for (const text of [
    'send `checkout.reap.expected_merchant_domain` (vendor extension cc.pivota.reap_seller): if any', 'whose id starts `reap_`; poll',
    'info messages `reap.merchant_domain` and `reap.merchant_id`.', '(e.g. "reap-agentic-v1")', 'reapply after 4 hours', 'our payment partner',
  ]) assert.deepEqual(offending(text, MESSAGE_IDENTIFIERS), [], text);
});

test('no published tool list names the payment partner, whatever the dials', async () => {
  const { createCommerceToolSurface, ucpDialectSurface, AGENPAS_UCP_REAP_CONSENT_SENTENCE } = await import('../mcp-server/src/commerceToolSurface.js');
  const ALL = {
    // The lane, its offer codes and its pause.
    REAP_AGENTIC_LANE_ENABLED: undefined, REAP_AGENTIC_CART_LINK_LANE_ENABLED: undefined, REAP_AGENTIC_CREATE_ENABLED: undefined,
    // Storefront discount codes.
    AGENT_CHECKOUT_UCP_ESCALATION_ENABLED: undefined, AGENT_CHECKOUT_UCP_MERCHANT_PRICING_ENABLED: undefined,
    AGENT_CHECKOUT_UCP_SELLER_DISCOUNT_CODES_ENABLED: undefined,
    // The buyer's page and its consent step; start_purchase.
    AGENPAS_ENABLED: undefined, AGENPAS_LINK_SECRET: undefined, AGENPAS_PUBLIC_BASE_URL: undefined, AGENPAS_CONSENT_ENABLED: undefined,
    AGENPAS_RAILS: undefined, ORCHESTRATED_PURCHASE_TOOL_ENABLED: undefined, AGENT_PURCHASE_ORDER_READ_ENABLED: undefined, AGENT_PURCHASE_LINK_ENABLED: undefined,
    UCP_GET_PRODUCT_FORWARD_MARKET: undefined,
  };
  const LANES = {
    off: {},
    lane: { REAP_AGENTIC_LANE_ENABLED: '1' },
    paused: { REAP_AGENTIC_LANE_ENABLED: '1', REAP_AGENTIC_CREATE_ENABLED: '0' },
    armed: { REAP_AGENTIC_LANE_ENABLED: '1', REAP_AGENTIC_CART_LINK_LANE_ENABLED: '1' },
  };
  const CODES = { off: {}, storefront_codes: {
    AGENT_CHECKOUT_UCP_ESCALATION_ENABLED: '1', AGENT_CHECKOUT_UCP_MERCHANT_PRICING_ENABLED: '1', AGENT_CHECKOUT_UCP_SELLER_DISCOUNT_CODES_ENABLED: '1',
  } };
  const PAGE = {
    off: {},
    page: {
      AGENPAS_ENABLED: '1', AGENPAS_LINK_SECRET: 'partner-name-text-test-secret-0123456789', AGENPAS_PUBLIC_BASE_URL: 'https://agenpas.example',
      AGENPAS_CONSENT_ENABLED: '1', AGENPAS_RAILS: 'a2a,reap', ORCHESTRATED_PURCHASE_TOOL_ENABLED: '1', AGENT_PURCHASE_ORDER_READ_ENABLED: '1',
      AGENT_PURCHASE_LINK_ENABLED: '1', UCP_GET_PRODUCT_FORWARD_MARKET: '1',
    },
  };
  const never = async () => { throw new Error('a tool list calls nothing'); };
  const client = { hasCallerCredentials: () => true, startPurchase: never, getPurchase: never };
  const native = createCommerceToolSurface({ execute: never }, {
    cache: false, reapAgentic: { client }, orchestratedPurchase: { client, createClient: client, readClient: client, agenpasLink: createAgenpasLinkMinter() },
  });
  const ucp = ucpDialectSurface(native);

  const published = new Set();
  const names = new Set();
  const lists = new Set();
  let consentSentences = 0;
  for (const [lane, laneEnv] of Object.entries(LANES)) for (const [codes, codesEnv] of Object.entries(CODES)) for (const [page, pageEnv] of Object.entries(PAGE)) {
    await withEnv({ ...ALL, ...laneEnv, ...codesEnv, ...pageEnv }, () => {
      for (const [door, surface] of [['native', native], ['ucp', ucp]]) {
        const tools = surface.tools;
        const text = JSON.stringify(tools);
        lists.add(text);
        for (const tool of tools) {
          names.add(tool.name);
          assert.deepEqual(offendingIn(tool, PUBLISHED_IDENTIFIERS), [], `${door} ${tool.name} (lane ${lane}, codes ${codes}, page ${page})`);
        }
        for (const token of namedTokens(text)) published.add(token);
        if (text.includes(JSON.stringify(AGENPAS_UCP_REAP_CONSENT_SENTENCE).slice(1, -1))) consentSentences += 1;
      }
    });
  }
  // The dials really moved the lists, so the pass above is not over one list read many times.
  assert.ok(lists.size >= 10, `${lists.size} distinct lists`);
  assert.ok(consentSentences > 0, 'the consent sentence was published');
  for (const name of ['create_checkout', 'update_checkout', 'recover_checkout', 'resume_checkout', 'prepare_checkout', 'start_purchase']) {
    assert.ok(names.has(name), `${name} was read`);
  }
  // Exactly the listed identifiers: a new one, or a removed one still listed here, fails.
  assert.deepEqual([...published].sort(), [...PUBLISHED_IDENTIFIERS].sort());
});

/** Every string literal and template part of a file, with its line; module paths left out. */
function stringsOf(file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const out = [];
  (function walk(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      out.push({ text: node.text, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    }
    ts.forEachChild(node, walk);
  }(source));
  return out;
}
function sourceFiles(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(rel);
    return /\.(?:c|m)?js$/.test(entry.name) ? [rel] : [];
  });
}

test('no message, refusal or description names the payment partner in its prose', () => {
  const files = ['mcp-server/src', 'safety-kernel/src', 'src/agenpas', 'src/basket', 'src/services'].flatMap(sourceFiles);
  for (const file of ['mcp-server/src/commerceToolSurface.js', 'mcp-server/src/ucpArgumentAdapter.js', 'mcp-server/src/ucpReapAgenticLane.js', 'src/agenpas/view.js']) {
    assert.ok(files.includes(file), `${file} is read`);
  }
  const found = [];
  for (const file of files) {
    for (const { text, line } of stringsOf(path.join(ROOT, file))) {
      // Prose has a space in it. A literal without one is an identifier in code, unless it is the bare name.
      if (!/\s/.test(text) && !isName(text)) continue;
      if (EXACT_TEXTS.includes(text)) continue;
      const bad = offending(text, MESSAGE_IDENTIFIERS);
      if (bad.length) found.push(`${file}:${line} ${bad.join(', ')}: ${text.slice(0, 120)}`);
    }
  }
  assert.deepEqual(found, []);
});

test('the hosted extension schema and the files the buyer page is served do not name the payment partner', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/ucp/reap_seller.json'), 'utf8'));
  assert.deepEqual(offendingIn(schema, [...PUBLISHED_IDENTIFIERS, 'reap_object', '$defs/reap_object', 'https://pivota.cc/ucp/schemas/reap_seller.json']), []);
  for (const dir of ['src/agenpas/assets', 'src/basket/assets']) {
    const served = fs.readdirSync(path.join(ROOT, dir)).filter((name) => /\.(?:js|css|html|svg)$/.test(name));
    assert.ok(served.length, dir);
    for (const name of served) assert.deepEqual(offending(fs.readFileSync(path.join(ROOT, dir, name), 'utf8'), []), [], `${dir}/${name}`);
  }
});
