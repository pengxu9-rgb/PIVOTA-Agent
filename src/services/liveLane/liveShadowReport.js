'use strict';

/*
 * THE PASS REPORT of the five-stage shadow: text made from its LOG LINES' counts and from nothing else (how many stores
 * were visited, never which). PURE: the lines' fields in, a string out. Run by a person over exported lines; no runtime
 * module uses it.
 */

const { STAGES, EVENT } = require('./getOffersLiveShadow');

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The nearest-rank percentile of `values`, or null for none. */
function percentile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((q / 100) * sorted.length) - 1)];
}

function msLine(name, lines) {
  const values = lines.map((l) => l[name]).filter((v) => typeof v === 'number');
  return `${name}: n=${values.length} p50=${percentile(values, 50)} p95=${percentile(values, 95)} max=${percentile(values, 100)}`;
}

/** The sum of one count over every line, or of each key of a map of counts. Only fixed-code keys are ever printed. */
const sumOf = (lines, name) => lines.reduce((n, l) => n + num(l[name]), 0);
function sumMap(lines, name) {
  const out = {};
  for (const l of lines) {
    for (const [k, v] of Object.entries(l[name] || {})) {
      const key = /^[A-Za-z0-9_:]{1,100}$/.test(k) ? k : 'other';
      out[key] = num(out[key]) + num(v);
    }
  }
  return Object.keys(out).sort().map((k) => `${k}=${out[k]}`).join(' ') || 'none';
}
function tally(lines, name) {
  return sumMap(lines.map((l) => ({ t: typeof l[name] === 'string' ? { [l[name]]: 1 } : {} })), 't');
}

const SUMS = Object.freeze(['door_visits', 'door_requests', 'door_stopped_429_403', 'door_stopped_5xx', 'pointers_calls', 'pointers_blocked', 'judge_sent',
  'verdict_confirmed', 'verdict_likely', 'verdict_not_shown', 'verdict_invalid', 'verdict_missing', 'admission_calls',
  'admission_sellers_stopped', 'admission_sellers_would_show', 'candidates_found', 'candidates_accepted', 'door_brand_absent_passed']);
const MAPS = Object.freeze(['refused', 'door_link_host', 'door_link_host_passed', 'door_not_visited', 'door_skips', 'door_http', 'door_pairs', 'verdict_reasons', 'admission_outcomes',
  'admission_reasons', 'admission_modes', 'catalog_product_id_shapes', 'catalog_variant_id_shapes', 'door_product_id_shapes', 'verdicts_brand_absent']);

/** @param {object[]} logFields  the fields of exported log lines; any other event is ignored */
function passReport(logFields) {
  const lines = (Array.isArray(logFields) ? logFields : []).filter((l) => l && l.event === EVENT);
  return [
    'brand_search_time: not_measured',
    `runs: ${lines.length}`,
    `outcomes: ${tally(lines, 'outcome')}`,
    `reasons: ${tally(lines, 'reason')}`,
    `anchors: ${tally(lines, 'anchor_kind')}`,
    `pointers_skipped: ${tally(lines, 'pointers_skipped')}`,
    `admission_mode_read: ${tally(lines, 'admission_mode_read')}`,
    `page_link_rule: ${tally(lines, 'page_link_rule')}`,
    ...STAGES.map((s) => msLine(`${s}_ms`, lines)),
    // The door stage is read store after store; beside its sum, the same runs with their stores read in parallel.
    msLine('door_store_max_ms', lines),
    msLine('would_add_ms', lines),
    msLine('would_add_parallel_ms', lines),
    ...SUMS.map((name) => `${name}: ${sumOf(lines, name)}`),
    ...MAPS.map((name) => `${name}: ${sumMap(lines, name)}`),
  ].join('\n');
}

module.exports = { passReport, percentile };
