'use strict';

// Only anonymous phase measurements belong in the search completion log.
// Expansion and broadening are inclusive spans. Never sum the values.
const phases = ['pool', 'setup', 'title_sql', 'page_sql', 'count_sql', 'title_match',
  'expansion', 'broadening', 'build', 'filter'];
const timeoutPhases = new Set([...phases, 'deadline']);

function readTiming(metadata) {
  const out = {};
  const spans = {};
  for (const source of [metadata, metadata?.route_health]) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    const raw = source.external_seed_timing_ms;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const phase of phases) {
        const ms = raw[phase];
        if (Number.isSafeInteger(ms) && ms >= 0 && ms <= 60000) spans[phase] = ms;
      }
    }
    if (timeoutPhases.has(source.external_seed_timeout_phase)) {
      out.external_seed_timeout_phase = source.external_seed_timeout_phase;
    }
    if (source.external_seed_expansion_skipped_equivalent === true) {
      out.external_seed_expansion_skipped_equivalent = true;
    }
  }
  if (Object.keys(spans).length) out.external_seed_timing_ms = spans;
  return out;
}

function recordTiming(metadata, logger) {
  try {
    const primary = readTiming(metadata);
    const secondary = readTiming(metadata?.route_health?.external_seed_secondary);
    if (!Object.keys(primary).length && !Object.keys(secondary).length) return;
    logger.info({ event: 'catalog_read_timing', primary, secondary }, 'catalog read timing');
  } catch { /* A diagnostic must never alter a catalog response. */ }
}

module.exports = { readTiming, recordTiming };
