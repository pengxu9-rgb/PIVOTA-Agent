'use strict';

// Names the stage that lost a known product, from the steps one search left.
const STAGES = {
  found: 'On the page',
  error: 'The search failed',
  not_held: 'We do not hold the product',
  not_servable: 'Held, but not cleared to be shown',
  not_searched: 'Answered without looking',
  repeated: 'Same words as an earlier search, answered from its cached page',
  timeout: 'A source ran out of time or failed',
  outside_batch: 'Matched, but outside the batch that was read',
  no_match: 'The recall query does not match it',
  not_recalled: 'Not read; the reason was not checked',
  backend: 'Missing from the backend answer',
  relevance: 'Read, then judged not relevant',
  below_page: 'Ranked below the page',
  lane_filter: 'Read, then dropped before the answer',
  policy: 'Dropped by the policy step',
  clarify: 'Found, then replaced by a question',
  after_policy: 'Dropped after the policy step',
  door: 'Dropped by the public door',
  inconclusive: 'Missed while our own guard was refusing something search asked for',
};

function classify({ held, servable, steps = [], final, diagnosis = null, probe = null }) {
  if (final.rank > 0) return 'found';
  if (final.error) return 'error';
  if (held === false) return 'not_held';
  const seen = step => step.position > 0;
  const named = name => steps.filter(s => s.step === name);
  const reads = steps.filter(s => s.step.startsWith('read:'));
  if (named('gateway').some(seen)) return 'door';
  // Found, but at a place past the last row that was served.
  const served = named('gateway').at(-1)?.rows;
  const past = s => served > 0 && s.position > served;
  if (named('policy_out').some(seen)) return named('policy_out').filter(seen).every(past) ? 'below_page' : 'after_policy';
  const at = steps.findLastIndex(s => s.step === 'policy_in' && seen(s));
  if (at >= 0) {
    const out = steps.slice(at).find(s => s.step === 'policy_out');
    return out && !out.rows && /clarif/.test(out.decision || '') ? 'clarify' : 'policy';
  }
  if (named('backend').some(seen)) return 'lane_filter';
  if (reads.some(seen)) {
    return { ranked_below_page: 'below_page', recalled_but_rejected: 'relevance' }[diagnosis?.verdict] || 'lane_filter';
  }
  if (servable === false) return 'not_servable';
  if ([...reads, ...named('backend')].some(s => s.error || s.status >= 500)) return 'timeout';
  if (named('backend').length) return 'backend';
  if (!reads.length) return final.returned > 0 ? 'repeated' : 'not_searched';
  if (!probe) return 'not_recalled';
  return probe.position > 0 ? 'outside_batch' : probe.checked ? 'no_match' : 'not_recalled';
}

// A miss is not blamed on search when our own guard may have caused it.
const verdict = (stage, guard) => (guard && stage !== 'found' && stage !== 'not_held' ? { stage: 'inconclusive', seen_as: stage } : { stage });

const share = (n, of) => (of ? Math.round(1000 * n / of) / 10 : null);

// Counts only, so it is safe for a job log.
function summarize(rows) {
  const groups = new Map();
  for (const r of rows) {
    for (const key of [[r.door, r.page_size, r.kind, 'all'], [r.door, r.page_size, r.kind, r.group]]) {
      const id = key.join('|');
      if (!groups.has(id)) groups.set(id, { door: key[0], page_size: key[1], kind: key[2], group: key[3], searches: 0, top5: 0, on_page: 0, empty: 0, reworded: 0, guarded: 0, stages: {}, seen_as: {} });
      const g = groups.get(id);
      g.searches++;
      if (r.rank > 0 && r.rank <= 5) g.top5++;
      if (r.rank > 0) g.on_page++;
      if (!r.returned) g.empty++;
      if (r.reworded) g.reworded++;
      if (r.guard) g.guarded++;
      if (r.seen_as) g.seen_as[r.seen_as] = (g.seen_as[r.seen_as] || 0) + 1;
      g.stages[r.stage] = (g.stages[r.stage] || 0) + 1;
    }
  }
  return [...groups.values()].map(g => ({ ...g, top5_pct: share(g.top5, g.searches), on_page_pct: share(g.on_page, g.searches),
    empty_pct: share(g.empty, g.searches), stages: Object.fromEntries(Object.entries(g.stages).sort((a, b) => b[1] - a[1])) }));
}

module.exports = { STAGES, classify, summarize, verdict };
