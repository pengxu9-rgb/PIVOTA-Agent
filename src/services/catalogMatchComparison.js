'use strict';

// Compare today's catalog decision with one made from evidence alone. The
// search policy hands over its whole rows and its own decisions, before that
// decision narrows the page. Never changes a result, reads a source or logs a
// query, title, URL or identifier. Off unless a sample rate is set.
//
// catalogDecision still depends on exactProductRank and its lists of shades,
// sizes, finishes and formats. evidenceDecision has none of them. The logged
// disagreements show what removing the old ranker would change.
const discovery = require('./catalogDiscovery');
const evidence = require('./catalogOptionEvidence');

const EVENT = 'catalog_match_comparison';
const DECISIONS = ['named', 'parent', 'other'];
const MAX_ROWS = 20;
// Limits on the work after an answer. A row over a limit is counted as
// skipped, never compared in part.
const MAX_VARIANTS = 100, MAX_LABEL = 300, MAX_ROW_TEXT = 20000, MAX_MS = 100;
const START_DELAY_MS = 2000;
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

const inStock = (row, v) => ![v, v.variant_attributes].some(x => x && (x.available === false || x.in_stock === false ||
    x.available_for_sale === false || x.availability?.available === false)) &&
  !['sold_out', 'out_of_stock', 'outofstock'].includes(v.availability) &&
  !(Array.isArray(row.offers) && row.offers.some(offer => offer?.variant_id === (v.variant_id ?? v.id) &&
    offer.availability?.in_stock === false));

function evidenceDecision(query, row) {
  if (!discovery.eligibleCatalogRow(row)) return 'other';
  const title = titleOf(row), brand = row.brand || row.vendor;
  // The shop's own option list is evidence too, as in catalogDecision.
  const listed = evidence.listedChoice(query, { ...row, title, brand });
  if (listed) return inStock(row, listed) ? 'named' : 'parent';
  const result = evidence.assess(query, {
    title, brand, model: row.model, variants: row.variants, options: row.options,
    variant_count: row.variant_count, variants_page_info: row.variants_page_info,
  });
  if (result?.status === 'contradicted') return 'other';
  if (result?.status === 'unknown') return 'parent';
  if (result?.status === 'supported') {
    const v = result.choice;
    return v && evidence.coverage(row, { native: true }) === 'complete' && inStock(row, v) ? 'named' : 'parent';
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

// Too much to compare quickly. A list where one text belongs also counts:
// turning a long one into text is slow, and no shop sends one.
function oversized(row) {
  const variants = Array.isArray(row.variants) ? row.variants : [];
  const listed = row.listed_options && typeof row.listed_options === 'object' ? row.listed_options : {};
  if (variants.length > MAX_VARIANTS) return true;
  let total = 0, long = false;
  const add = value => {
    const n = typeof value === 'string' ? value.length : 0;
    total += n || 1; // an empty value still has to be read
    long ||= n > MAX_LABEL || Array.isArray(value);
    return long || total > MAX_ROW_TEXT;
  };
  if ([row.title, row.canonical_title, row.name, row.brand, row.vendor, row.model, row.source, row.platform].some(add)) return true;
  for (const list of [row.options, row.offers]) if (Array.isArray(list)) total += list.length;
  for (const v of variants) for (const x of [v, v?.variant_attributes]) {
    if (!x || typeof x !== 'object') continue;
    if ([x.title, x.id, x.variant_id].some(Array.isArray)) return true;
    if (!Array.isArray(x.selected_options)) {
      if (Object.values(x).some(value => typeof value === 'string' && add(value))) return true;
    } else if (add(x.title) || x.selected_options.some(o => add(o?.name) || add(o?.value))) return true;
  }
  if (Array.isArray(listed.options) && listed.options.some(o => add(o?.name) || (Array.isArray(o?.values) && o.values.some(add)))) return true;
  // Last, as only this has to read every key before it can stop. The matcher
  // would read them all several times.
  let entries = 0;
  for (const _ in listed.variants && typeof listed.variants === 'object' ? listed.variants : {}) if (++entries > MAX_VARIANTS) return true;
  return total > MAX_ROW_TEXT;
}

const newPage = () => ({ compared: 0, skipped: 0, disagreed: 0, totals: {}, sources: {}, currentNamed: false, evidenceNamed: false });

// `decided` is what the policy concluded for this row, when it asked.
function compareRow(page, query, row, decided) {
  if (!row || typeof row !== 'object' || oversized(row)) { page.skipped++; return; }
  const current = decided ?? discovery.catalogDecision(query, row), next = evidenceDecision(query, row);
  const key = current + '_' + next, group = page.sources[sourceOf(row)] ||= { rows: 0, disagreed: 0 };
  page.totals[key] = (page.totals[key] || 0) + 1;
  group.rows++;
  page.compared++;
  if (current !== next) { page.disagreed++; group.disagreed++; }
  page.currentNamed ||= current === 'named';
  page.evidenceNamed ||= next === 'named';
}

// A named row can end the search, so that change matters more than any one
// row. Unknown when a skipped row could have settled it.
function pageResult({ currentNamed, evidenceNamed, ...counts }) {
  const stop_changes = currentNamed && evidenceNamed ? false : counts.skipped ? null : currentNamed !== evidenceNamed;
  return { ...counts, stop_changes };
}

function comparePage(query, rows, decisions = new Map()) {
  const page = newPage();
  rows.forEach((row, i) => i < MAX_ROWS ? compareRow(page, query, row, decisions.get(row)) : page.skipped++);
  return pageResult(page);
}

// One in N, 1 to 1000000. Anything else is off.
function sampleRate(env) {
  const raw = env.CATALOG_MATCH_COMPARISON_SAMPLE;
  return typeof raw === 'string' && /^[1-9]\d{0,6}$/.test(raw) && Number(raw) <= 1000000 ? Number(raw) : 0;
}

const later = (fn, ms) => { setTimeout(fn, ms).unref?.(); };

// `read` returns { query, search, rows, decisions, action } and is called only
// for a sampled search. Rows are copied one level deep, so a later step of the
// same search cannot change what is compared.
function createCatalogMatchComparison({ env = process.env, log, random = Math.random, defer = later, now = Date.now } = {}) {
  let busy = false;
  const write = (level, line) => { try { log[level]({ event: EVENT, ...line }, EVENT); } catch { /* a log failure stays here */ } };
  const failed = err => { busy = false; write('warn', { error: err instanceof Error ? err.name : 'Error' }); };
  return function observe(read) {
    try {
      const rate = sampleRate(env);
      if (!rate || busy || random() * rate >= 1) return;
      const { query, search, rows, decisions, action } = read() || {};
      if (!Array.isArray(rows) || !rows.length || typeof query !== 'string' || !query.trim() || query.length > 200 ||
          !discovery.firstCatalogPage(search)) return;
      busy = true;
      const queue = rows.slice(0, MAX_ROWS).map(row => [row && typeof row === 'object' ? { ...row } : row, decisions?.get(row)]);
      const page = newPage(), market = /^[A-Z]{2}$/.test(search.market) ? search.market : 'unstated';
      page.skipped = rows.length - queue.length;
      let spent = 0, slowest = 0;
      // Normally well after the answer. One row per turn, so other requests
      // wait for one row at most if this search is still running.
      const step = () => {
        try {
          const start = now();
          compareRow(page, query, ...queue.shift());
          const took = now() - start;
          spent += took;
          slowest = Math.max(slowest, took);
          if (queue.length && spent < MAX_MS) return defer(step, 0);
          page.skipped += queue.length;
          busy = false;
          write('info', { sample: rate, market, action, general: discovery.generalCatalogEnabled(),
            coded: /#\d/u.test(query), ...pageResult(page), elapsed_ms: spent, slowest_row_ms: slowest });
        } catch (err) { failed(err); }
      };
      defer(step, START_DELAY_MS);
    } catch (err) { failed(err); }
  };
}

module.exports = { DECISIONS, evidenceDecision, comparePage, sampleRate, createCatalogMatchComparison };
