'use strict';

// Compare today's catalog decision with one made from evidence alone, on a
// page that was already served. Never changes a result, reads a source or
// logs a query, title, URL or identifier. Off unless a sample rate is set.
//
// catalogDecision still depends on exactProductRank and its lists of shades,
// sizes, finishes and formats. evidenceDecision has none of them. The logged
// disagreements show what removing the old ranker would change.
const discovery = require('./catalogDiscovery');
const evidence = require('./catalogOptionEvidence');

const EVENT = 'catalog_match_comparison';
const DECISIONS = ['named', 'parent', 'other'];
const MAX_ROWS = 20;
const SOURCES = new Set(['external_seed', 'shopify', 'woocommerce', 'shopline', 'shoplazza', 'magento', 'bigcommerce']);

const titleOf = row => row.title || row.canonical_title || row.name;
const sorted = list => [...list].sort().join(' ');

// A product name can itself carry a shade, amount or size. Compare it with
// each row by structure: printed codes, like units, standard size letters, and
// a label that only partly agrees with the name. No color or finish words.
const units = /(?:^| )(?:(us|eu|uk) (\d+(?:\.\d+)?)|(\d+(?:\.\d+)?) ?(ml|l|g|kg|fl oz|oz|lbs?|cm|mm))(?= |$)/g;
const amounts = text => [...text.matchAll(units)].map(m => [m[1] || m[4], Number(m[2] || m[3])]);
const codesOf = text => (String(text).normalize('NFKC').match(/#\s?\d+[\p{L}\p{N}]*/gu) || []).map(c => c.replace(/\s/g, '').toLowerCase());
const letters = { small: 's', medium: 'm', large: 'l' };
const sizeAt = words => {
  let i = words.length - 1, size = letters[words[i]] || words[i] || '';
  if (!/^x*[sl]$|^m$/.test(size)) return null;
  while (size !== 'm' && /^(?:x+|extra)$/.test(words[i - 1] || '')) size = (words[--i] === 'extra' ? 'x' : words[i]) + size;
  return size;
};

function rowAgainstName(title, v) {
  const attrs = v?.variant_attributes || v, options = attrs?.selected_options ?? v?.selected_options;
  const labels = Array.isArray(options) && options.length ? options : String(attrs?.title || v?.title || '')
    .split(/\s+\/\s+/).map(value => ({ value }));
  const name = discovery.terms(title), printed = codesOf(title), nameAmounts = amounts(name.join(' '));
  let state = 'agrees';
  for (const { name: role, value } of labels) {
    if (typeof value !== 'string' || !value || /^default title$/i.test(value)) continue;
    const words = discovery.terms(value), codes = codesOf(value);
    if (/^(?:number|code)$/i.test(role || '') && /^\d+$/.test(value)) codes.push('#' + value);
    if (printed.length && codes.length && !codes.some(c => printed.includes(c))) return 'conflicts';
    const same = amounts(words.join(' ')).filter(([unit]) => nameAmounts.some(([u]) => u === unit));
    if (same.length && !same.some(([unit, n]) => nameAmounts.some(([u, x]) => u === unit && x === n))) return 'conflicts';
    const asked = sizeAt(name), offered = sizeAt(words);
    if (asked && offered && asked !== offered) return 'conflicts';
    const sized = asked && asked === offered && (words.length === 1 || /^(?:x|extra)/.test(words[0]));
    if (!sized && !words.every(w => name.includes(w)) && (codes.length || words.some(w => !/^\d/.test(w) && name.includes(w)))) state = 'unclear';
  }
  return state;
}

// The best row decides, as another option on the product can be the one named.
function namedProduct(title, variants) {
  if (!Array.isArray(variants) || !variants.length) return 'named';
  const states = variants.slice(0, 100).map(v => rowAgainstName(title, v));
  return states.includes('agrees') ? 'named' : states.includes('unclear') ? 'parent' : 'other';
}

function evidenceDecision(query, row) {
  if (!discovery.eligibleCatalogRow(row)) return 'other';
  const title = titleOf(row), brand = row.brand || row.vendor;
  const result = evidence.assess(query, {
    title, brand, model: row.model, variants: row.variants, options: row.options,
    variant_count: row.variant_count, variants_page_info: row.variants_page_info,
  });
  if (result?.status === 'contradicted') return 'other';
  if (result?.status === 'unknown') return 'parent';
  if (result?.status === 'supported') {
    const v = result.choice;
    return v && evidence.coverage(row, { native: true }) === 'complete' &&
      ![v, v.variant_attributes].some(x => x && (x.available === false || x.in_stock === false ||
        x.available_for_sale === false || x.availability?.available === false)) &&
      !['sold_out', 'out_of_stock', 'outofstock'].includes(v.availability) ? 'named' : 'parent';
  }
  const asked = discovery.terms(query), name = discovery.terms(title), maker = discovery.terms(brand);
  if (!asked.length || !name.length) return 'other';
  // The whole product, with the maker before, after or omitted. Reordered
  // words must be equal as a multiset, so a repeated number still counts.
  if ([name, [...name, ...maker]].some(words => sorted(words) === sorted(asked))) return namedProduct(title, row.variants);
  // An option was named, but there are no rows to compare it with.
  return evidence.hasOptionRequest(query, { title, brand }) ? 'parent' : 'other';
}

const sourceOf = row => [row.source, row.platform].map(s => String(s || '').toLowerCase()).find(s => SOURCES.has(s)) || 'other';

function comparePage(query, products) {
  const totals = {}, sources = {};
  let compared = 0, disagreed = 0, currentNamed = false, evidenceNamed = false;
  for (const row of products.slice(0, MAX_ROWS)) {
    if (!row || typeof row !== 'object') continue;
    const current = discovery.catalogDecision(query, row), next = evidenceDecision(query, row);
    const key = current + '_' + next, source = sourceOf(row);
    totals[key] = (totals[key] || 0) + 1;
    const group = sources[source] ||= { rows: 0, disagreed: 0 };
    group.rows++;
    compared++;
    if (current !== next) { disagreed++; group.disagreed++; }
    currentNamed ||= current === 'named';
    evidenceNamed ||= next === 'named';
  }
  // A named row can end the search, so that change matters more than any one row.
  return { compared, disagreed, totals, sources, stop_changes: currentNamed !== evidenceNamed };
}

// One in N, 1 to 1000000. Anything else is off.
function sampleRate(env) {
  const raw = env.CATALOG_MATCH_COMPARISON_SAMPLE;
  return typeof raw === 'string' && /^[1-9]\d{0,6}$/.test(raw) && Number(raw) <= 1000000 ? Number(raw) : 0;
}

function createCatalogMatchComparison({ env = process.env, log, random = Math.random, defer = setImmediate, now = Date.now } = {}) {
  let busy = false;
  return function observe(body, search) {
    try {
      const rate = sampleRate(env);
      if (!rate || busy || !Array.isArray(body?.products) || !body.products.length ||
          typeof search?.query !== 'string' || !search.query.trim() || search.query.length > 200 ||
          !discovery.firstCatalogPage(search) || random() * rate >= 1) return;
      busy = true;
      const { query } = search, products = body.products.slice(0, MAX_ROWS);
      const market = /^[A-Z]{2}$/.test(search.market) ? search.market : 'unstated';
      // After the answer. This cannot delay or fail the shopper's search.
      defer(() => {
        try {
          const start = now(), result = comparePage(query, products);
          log.info({ event: EVENT, sample: rate, market, general: discovery.generalCatalogEnabled(),
            coded: /#\d/u.test(query), ...result, elapsed_ms: now() - start }, EVENT);
        } catch (err) {
          log.warn({ event: EVENT, error: err?.name || 'Error' }, EVENT);
        } finally { busy = false; }
      });
    } catch { busy = false; }
  };
}

module.exports = { DECISIONS, evidenceDecision, comparePage, sampleRate, createCatalogMatchComparison };
