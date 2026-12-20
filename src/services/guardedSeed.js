'use strict';

// Budgeted responses explicitly identify incomplete work. Plain timeout
// markers alone predate the new contract and retain the legacy wire rules.
function guardedSeed(meta) {
  return [meta, meta?.route_health].some(v => v?.external_seed_incomplete === true ||
    Boolean(v?.external_seed_budget_reason) ||
    ['overloaded', 'build_incomplete', 'source_unavailable'].includes(v?.external_seed_skip_reason));
}

module.exports = { guardedSeed };
