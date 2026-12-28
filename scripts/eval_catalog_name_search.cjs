#!/usr/bin/env node
'use strict';

// Deterministic CLI runner for `src/services/catalogNameSearchEval.js`.
//
// Usage:
//   node scripts/eval_catalog_name_search.cjs [--json] [--suite all|unseen_100|exact_beauty_64|exact_non_beauty_45]
//                                             [--fixture <path>] [--top-k 10] [--assert-thresholds] [--live-db]

const fs = require('node:fs');
const path = require('node:path');
const {
  SUITE_NAMES,
  DEFAULT_TOP_K,
  runCatalogNameSearchEval,
} = require('../src/services/catalogNameSearchEval');

const DEFAULT_FIXTURE_PATH = path.join(__dirname, '../tests/fixtures/catalog_name_search_eval_v1.json');

function printUsage() {
  process.stdout.write([
    'Usage: node scripts/eval_catalog_name_search.cjs [options]',
    '',
    'Options:',
    '  --suite <name>        all | unseen_100 | exact_beauty_64 | exact_non_beauty_45 (default: all)',
    '  --fixture <path>      fixture JSON path (default: tests/fixtures/catalog_name_search_eval_v1.json)',
    '  --top-k <n>           evaluate top-K results per query (default: 10)',
    '  --json                emit deterministic JSON report to stdout',
    '  --assert-thresholds   exit non-zero if Step 6 or suite invariant thresholds fail',
    '  --live-db             opt-in strictly read-only run against DATABASE_URL via queryWithBudget',
    '  --help                show this message',
    '',
  ].join('\n'));
}

function parseArgs(argv) {
  const args = {
    suite: 'all',
    fixturePath: DEFAULT_FIXTURE_PATH,
    topK: DEFAULT_TOP_K,
    json: false,
    assertThresholds: false,
    liveDb: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') args.help = true;
    else if (token === '--json') args.json = true;
    else if (token === '--assert-thresholds') args.assertThresholds = true;
    else if (token === '--live-db') args.liveDb = true;
    else if (token === '--suite') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('--suite requires a value');
      args.suite = next;
      i += 1;
    } else if (token === '--fixture') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('--fixture requires a value');
      args.fixturePath = path.resolve(next);
      i += 1;
    } else if (token === '--top-k') {
      const next = Number(argv[i + 1]);
      if (!Number.isInteger(next) || next < 1 || next > 50) throw new Error('--top-k must be an integer between 1 and 50');
      args.topK = next;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${token}`);
    }
  }
  if (args.suite !== 'all' && !SUITE_NAMES.includes(args.suite)) {
    throw new Error(`Invalid --suite '${args.suite}'; expected one of: all, ${SUITE_NAMES.join(', ')}`);
  }
  return args;
}

function formatPercent(ratio) {
  return `${(ratio * 100).toFixed(2)}%`;
}

function formatTextReport(report) {
  const lines = [
    `Catalog Name Search Eval (${report.schema_version}, mode=${report.mode}, top_k=${report.top_k})`,
    '',
  ];

  for (const [suiteName, s] of Object.entries(report.suites)) {
    const isExactSuite = s.exact_queries_total === s.searches_total && s.exact_queries_total > 0;
    const shareLabel = isExactSuite ? 'non_exact_tail_share' : 'wrong_share';
    lines.push(`[${suiteName}] total=${s.searches_total} 3+_right=${s.searches_with_3plus_right} 1+_right=${s.searches_with_1plus_right} empty=${s.empty_pages} right=${s.right_products}/${s.shown_products} ${shareLabel}=${formatPercent(s.wrong_share)}`);
    if (s.exact_queries_total > 0) {
      lines.push(`  exact: top1=${s.exact_top1_hits}/${s.exact_queries_total} (${formatPercent(s.exact_top1_rate)}) top3=${s.exact_top3_hits}/${s.exact_queries_total} (${formatPercent(s.exact_top3_rate)}) seed_only_top3=${s.seed_only_exact_top3_hits}/${s.seed_only_exact_total}`);
    }
    lines.push(`  invariants: traps=${s.trap_leak_count} (desc=${s.description_trap_leaks} retinoid=${s.retinoid_exclusion_leaks} accessory=${s.accessory_trap_leaks} negated=${s.negated_title_trap_leaks}) conn_order=${s.connected_store_ordering_violations} dup_pages=${s.duplicate_page_violations} currency=${s.market_currency_violations} degraded=${s.degraded_queries}`);
    if (s.latency) {
      lines.push(`  latency: p50=${s.latency.p50_ms}ms p95=${s.latency.p95_ms}ms max=${s.latency.max_ms}ms`);
    }
    for (const [vertical, v] of Object.entries(s.by_vertical)) {
      lines.push(`  vertical:${vertical} total=${v.searches_total} 3+_right=${v.searches_with_3plus_right} empty=${v.empty_pages} ${shareLabel}=${formatPercent(v.wrong_share)} traps=${v.trap_leak_count}`);
    }
    const check = report.thresholds?.suites?.[suiteName];
    if (check) {
      if (check.step6) {
        lines.push(`  step6_gate: ${check.step6.passed ? 'PASS' : 'FAIL'} (arm=${check.step6.matched_arm || 'none'}; ${check.step6.reasons.join('; ')})`);
      }
      lines.push(`  thresholds: ${check.passed ? 'PASS' : `FAIL (${check.failures.join('; ')})`}`);
    }
    lines.push('');
  }

  if (report.thresholds) {
    lines.push(`OVERALL_THRESHOLDS: ${report.thresholds.passed ? 'PASS' : 'FAIL'}`);
  } else if (report.unlabeled_live_db) {
    lines.push('NOTE: live-db mode is strictly read-only and unlabeled; judge relevance offline before claiming Step 6.');
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return 0;
  }

  const fixture = JSON.parse(fs.readFileSync(args.fixturePath, 'utf8'));
  let liveDbModule = null;
  let queryWithBudget = null;

  try {
    if (args.liveDb) {
      if (!process.env.DATABASE_URL) {
        throw new Error('--live-db requires DATABASE_URL to be configured');
      }
      liveDbModule = require('../src/db');
      queryWithBudget = liveDbModule.queryWithBudget;
    }

    const report = await runCatalogNameSearchEval({
      fixture,
      suite: args.suite,
      topK: args.topK,
      liveDb: args.liveDb,
      queryWithBudget,
      env: args.liveDb ? process.env : {},
    });

    if (args.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatTextReport(report));
    }

    if (args.assertThresholds) {
      if (args.liveDb) {
        process.stderr.write('Error: --assert-thresholds is only supported in offline fixture mode (live-db results are unlabeled).\n');
        return 2;
      }
      if (!report.thresholds?.passed) return 1;
    }
    return 0;
  } finally {
    if (liveDbModule && typeof liveDbModule.closePool === 'function') {
      await liveDbModule.closePool();
    }
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => {
    process.stderr.write(`Error: ${err?.message || String(err)}\n`);
    process.exitCode = 2;
  },
);
