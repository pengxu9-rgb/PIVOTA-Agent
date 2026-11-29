'use strict';

/**
 * ADR-033 S6 ("Every writer is listed"): the gateway's writer ratchet for the three tables the
 * seller-admission database rule guards: external_product_seeds, catalog_offers and catalog_products.
 * The backend holds the same ratchet for its own files (tests/test_seller_admission_writer_ratchet.py).
 *
 * The rule rejects (enforce) or logs (report) a row whose seller is not admitted, so any file that
 * INSERTs or UPDATEs these tables is a writer the rule can trip. This file holds the exact list of
 * those files, per table, and fails both ways:
 *
 *   - a file that writes one of the tables and is not listed fails (a new writer is reviewed against
 *     the rule before it reaches production);
 *   - a listed file that no longer writes the table fails (the list shrinks in the same change).
 *
 * What is read: every TRACKED .js/.cjs/.mjs/.ts/.tsx/.jsx/.mts/.cts/.sql/.py/.sh file (`git ls-files`;
 * a filesystem walk only when git is not available), outside the top-level tests/ directory. A writer
 * under a test-named directory elsewhere (src/test/, mcp-server/test/) still counts. Untracked local
 * one-offs never count, so a laptop and CI see the same list. That covers src (and src/db/migrations),
 * scripts, mcp-server/src, db and reports/: unlike the external_seed literal ratchet, reports/ is
 * read, because one-off apply scripts under reports/markato_expansion_status_20260524/ write these
 * tables. Migrations are their own group (MIGRATION_BASELINE): a new migration that writes these
 * tables is a writer too, and must still pass once the ADR-033 rule is enforced.
 *
 * SQL comments (`/* ... *\/` and `-- ...`) are stripped inside SQL text first: inside JS/TS string and
 * template literals (a small lexer; code and JS comments are untouched), in .sql files, and in .sh/.py
 * files (there only a `--` standing alone, so command-line flags stay). A write commented out inside a
 * SQL string is therefore not a write. Then the text is whitespace-collapsed (with `\n`/`\t`/`\r`
 * escapes), so a statement split over lines, or a table name on the line after INSERT INTO / UPDATE,
 * is one string.
 *
 * Write styles caught:
 *
 *   1. INSERT INTO [schema.]table ...  (ON CONFLICT ... DO UPDATE upserts are part of it)
 *   2. UPDATE [ONLY] [schema.]table [[AS] alias] SET ...; string pieces joined with + between the
 *      table and SET are allowed. SET is required, so prose ("we UPDATE catalog_products rows") does
 *      not count.
 *   3. Template or concatenated table names: `${NAME}` that resolves to exactly one table string (a
 *      binding in the file, or a destructured require of a relative module) is read as that table. A
 *      name bound more than once to different values, or also bound as a parameter, loop variable,
 *      destructured name or non-literal, does not resolve. A table position that does not resolve
 *      (`INSERT INTO ${table}`, `'UPDATE ' + t + ' SET'`) is classified by hand in
 *      DYNAMIC_TABLE_WRITES; every unresolved dynamic write in the repo must be listed there.
 *
 * Known blind spots (a write in one of these shapes is NOT seen):
 *
 *   - mixed-case SQL keywords (`Insert Into`, `Update ... Set`): matching is upper or lower case only,
 *     so mixed-case prose stays out;
 *   - a keyword split from its table across joined pieces (`'UPDATE ' + 'catalog_offers SET'`,
 *     `'INSERT ' + 'INTO catalog_offers'`);
 *   - table names passed as strings to a helper (`upsertRow(client, 'catalog_offers', row)`); the
 *     helper's own file is seen only if it writes in a shape above;
 *   - COPY ... FROM (pg-copy-streams) and query builders;
 *   - plpgsql `EXECUTE format(...)` inside SQL;
 *   - DELETE and TRUNCATE, out of scope by design (the rule guards rows entering or changing);
 *   - the list is per FILE: callers of a listed helper are not listed.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TABLES = ['external_product_seeds', 'catalog_offers', 'catalog_products'];
const SOURCE_EXT = /\.(?:js|cjs|mjs|ts|tsx|jsx|mts|cts|sql|py|sh)$/;
const JS_EXT = /\.(?:js|cjs|mjs|ts|tsx|jsx|mts|cts)$/;
const SKIPPED_TOP_LEVEL = 'tests';
const MIGRATION_PREFIXES = ['src/db/migrations/', 'safety-kernel/migrations/'];
// Only for the filesystem fallback (no git): directories that are never source.
const WALK_SKIPPED = new Set(['.git', 'node_modules']);

// ── today's writers (2026-11-29), per table ──────────────────────────────────────────────────────────

const REPORTS = 'reports/markato_expansion_status_20260524';

const BASELINE = {
  external_product_seeds: [
    `${REPORTS}/wave12_apiceuticals_batch_20260525/apply_wave12_category_path_repair.cjs`,
    `${REPORTS}/wave12_apiceuticals_batch_20260525/apply_wave12_recall_doc_repair.cjs`,
    `${REPORTS}/wave13_direct_pdp_recovery_20260525/apply_wave13_masami_snapshot_gallery_repair.cjs`,
    `${REPORTS}/wave14_khuskhus_direct_pdp_20260525/apply_wave14_public_description_repair.cjs`,
    `${REPORTS}/wave15_7journeys_direct_pdp_20260525/apply_wave15_public_description_repair.cjs`,
    `${REPORTS}/wave19_direct_source_probe_20260525/patch_seed_data_from_manifest.cjs`,
    `${REPORTS}/wave67_markato_scoped_rollup_20260530/apply_wave67_baie_howto_patch.cjs`,
    `${REPORTS}/wave80_786_sorrento_category_repair_20260530/apply_sorrento_commerce_facts_price_patch.cjs`,
    'scripts/apply-codex-bundle-corrections.cjs',
    'scripts/apply-external-seed-image-health-prune.cjs',
    'scripts/apply-reviewed-external-seed-active-ingredients.cjs',
    'scripts/apply-reviewed-external-seed-brand-surface-patch.cjs',
    'scripts/apply-reviewed-external-seed-category-patch.cjs',
    'scripts/apply-reviewed-external-seed-gallery-patch.cjs',
    'scripts/apply-reviewed-external-seed-pdp-content-patch.cjs',
    'scripts/apply_aurora_external_seed_creation_manifest.cjs',
    'scripts/backfill-external-product-seeds-catalog.js',
    'scripts/backfill-external-seed-bundle-component-refs.cjs',
    'scripts/backfill-external-seed-channel-pdp-fields.cjs',
    'scripts/backfill-external-seed-image-cache.cjs',
    'scripts/backfill-external-seed-locality-facts.cjs',
    'scripts/backfill-external-seed-official-html-pdp-fields.cjs',
    'scripts/backfill-external-seed-recall-docs.js',
    'scripts/backfill-external-seed-reviewed-content-inheritance.cjs',
    'scripts/backfill-external-seed-same-canonical-pdp-fields.cjs',
    'scripts/backfill-external-seed-source-variant-fields.cjs',
    'scripts/backfill-reviewed-external-seed-product-specs.cjs',
    'scripts/backfill-seed-discovered-via.cjs',
    'scripts/backfill-source-backed-shade-swatches.cjs',
    'scripts/build_aurora_external_seed_insert_sql.cjs', // emits INSERT SQL for a later apply
    'scripts/clear-external-seed-content-evidence-hold.cjs',
    'scripts/force-fill-sig-pdp-content.cjs',
    'scripts/mark-external-seed-content-evidence-hold.cjs',
    'scripts/mark-external-seed-inci-not-applicable.cjs',
    'scripts/mark-external-seed-ingredient-remediation.cjs',
    'scripts/mark-external-seed-non-merch-terminal-hold.cjs',
    'scripts/mark-external-seed-source-unavailable.cjs',
    'scripts/mark-external-seed-transaction-terminal-hold.cjs',
    'scripts/mark-kbeauty-strict-pdp-source-blockers.cjs',
    'scripts/migrate-external-seed-snapshot-variants.cjs',
    'scripts/quarantine-synthetic-review-summaries.cjs',
    'scripts/repair-external-seed-mirror-attachments.cjs',
    'scripts/repair-external-seed-url-fields.cjs',
    'scripts/retire-demo-electronics-cohort.cjs',
    'scripts/sync-external-seed-ingredient-fields.cjs',
    'scripts/sync-external-seeds-to-catalog.cjs',
    'scripts/sync-source-backed-review-summaries-to-serving.cjs',
    'scripts/sync-ulta-external-seeds-to-catalog.cjs',
    'src/services/externalSeedCorrection.js', // the one run-time service writer
  ],
  catalog_offers: [
    'scripts/backfill_offer_type_seller_identity.cjs',
    'scripts/mark-external-seed-non-merch-terminal-hold.cjs',
    'scripts/mark-external-seed-source-unavailable.cjs',
    'scripts/mark-external-seed-transaction-terminal-hold.cjs',
    'scripts/retire-demo-electronics-cohort.cjs',
    'scripts/retire-demo-fixtures-and-stores.cjs',
    'scripts/sync-external-seeds-to-catalog.cjs',
    'scripts/sync-ulta-external-seeds-to-catalog.cjs',
  ],
  catalog_products: [
    `${REPORTS}/wave12_apiceuticals_batch_20260525/apply_wave12_category_path_repair.cjs`,
    `${REPORTS}/wave13_direct_pdp_recovery_20260525/apply_wave13_masami_snapshot_gallery_repair.cjs`,
    `${REPORTS}/wave67_markato_scoped_rollup_20260530/apply_wave67_baie_howto_patch.cjs`,
    'scripts/align-external-seed-identity-to-catalog-sig.cjs',
    'scripts/apply-external-seed-image-health-prune.cjs',
    'scripts/apply-fashion-size-fit-chart.cjs',
    'scripts/apply-reviewed-external-seed-active-ingredients.cjs',
    'scripts/apply-reviewed-external-seed-brand-surface-patch.cjs',
    'scripts/apply-reviewed-external-seed-category-patch.cjs',
    'scripts/apply-reviewed-external-seed-gallery-patch.cjs',
    'scripts/apply-reviewed-external-seed-pdp-content-patch.cjs',
    'scripts/archive-stranded-external-seed-mirrors.cjs',
    'scripts/backfill-catalog-product-family.cjs',
    'scripts/backfill-external-seed-channel-pdp-fields.cjs',
    'scripts/backfill-external-seed-official-html-pdp-fields.cjs',
    'scripts/backfill-external-seed-same-canonical-pdp-fields.cjs',
    'scripts/backfill-external-seed-source-variant-fields.cjs',
    'scripts/backfill-survivor-canonical-url.cjs',
    'scripts/force-fill-sig-pdp-content.cjs',
    'scripts/mark-external-seed-content-evidence-hold.cjs',
    'scripts/mark-external-seed-inci-not-applicable.cjs',
    'scripts/mark-external-seed-ingredient-remediation.cjs',
    'scripts/mark-external-seed-non-merch-terminal-hold.cjs',
    'scripts/mark-external-seed-source-unavailable.cjs',
    'scripts/mark-external-seed-transaction-terminal-hold.cjs',
    'scripts/quarantine-synthetic-review-summaries.cjs',
    'scripts/reconcile-catalog-category-taxonomy.cjs',
    'scripts/reconcile-catalog-recall-doc.cjs',
    'scripts/reconcile-retailer-offers-into-d2c.cjs',
    'scripts/reconcile-retired-merchant-catalog-rows.cjs',
    'scripts/retire-demo-electronics-cohort.cjs',
    'scripts/retire-demo-fixtures-and-stores.cjs',
    'scripts/sync-external-seeds-to-catalog.cjs',
    'scripts/sync-source-backed-review-summaries-to-serving.cjs',
    'scripts/sync-ulta-external-seeds-to-catalog.cjs',
  ],
};

// Migrations that write the tables: their own group. A new migration that writes one of these tables
// is a writer too: it is listed here, and it must still pass once the ADR-033 rule is enforced (a
// backfill that touches the rows of a seller nobody admitted is refused like any other write).
const MIGRATION_BASELINE = {
  external_product_seeds: ['src/db/migrations/057_eps_search_text_column.sql'],
  catalog_offers: [],
  catalog_products: [],
};

// Every file with an INSERT or UPDATE whose table name does not resolve from the source, and which of
// the three tables it can reach (read by hand; [] for none). A new unresolved dynamic write fails until
// it is classified here; an entry whose dynamic write is gone fails until it is removed.
const DYNAMIC_TABLE_WRITES = {
  'src/auroraBff/relationshipGraphRunScopedTable.js': [], // a run-scoped TEMP table
  'src/telemetry/outcomeStore.js': [], // tableForMarket(): outcome_samples_us / outcome_samples_jp
};

// ── the scan ─────────────────────────────────────────────────────────────────────────────────────────

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SCHEMA_PREFIX = String.raw`(?:(?:\w+|"\w+"|\$?\{[^{}]*\})\s*\.\s*)?`;
// A table position that is not a literal name: ${expr} / {expr}, or a string closed and concatenated.
const PLACEHOLDER = String.raw`(?:\$?\{[^{}]*\}|['"\x60]\s*\+\s*[\w.\[\]'"]+)`;
const UPDATE_TAIL_UPPER = String.raw`(?:\s+(?:AS\s+)?(?!SET\b)[A-Za-z_]\w*)?[\s'"\x60+]*SET\b`;
const UPDATE_TAIL_LOWER = String.raw`(?:\s+(?:as\s+)?(?!set\b)[A-Za-z_]\w*)?[\s'"\x60+]*set\b`;
const WRITE_WORD = /insert|update|upsert/i;
const DYNAMIC_HINT = /(?:INSERT\s+INTO|insert\s+into|UPDATE|update)\s+(?:\/\*[^*]*\*\/\s*)*(?:[\w"{}$]+\s*\.\s*)?(?:\$?\{|['"\x60]\s*\+)/;

function sqlTargetPatterns(target) {
  return [
    new RegExp(String.raw`INSERT\s+INTO\s+` + target),
    new RegExp(String.raw`(?<![\w.])insert\s+into\s+` + target),
    new RegExp(String.raw`(?<![\w.])UPDATE\s+(?:ONLY\s+)?` + target + UPDATE_TAIL_UPPER),
    new RegExp(String.raw`(?<![\w.])update\s+(?:only\s+)?` + target + UPDATE_TAIL_LOWER),
  ];
}

const TABLE_PATTERNS = Object.fromEntries(
  TABLES.map((t) => [t, sqlTargetPatterns(SCHEMA_PREFIX + `"?${esc(t)}"?\\b`)]),
);
const DYNAMIC_PATTERNS = sqlTargetPatterns(SCHEMA_PREFIX + `(?<table>${PLACEHOLDER})(?!\\s*\\.)`)
  .map((re) => new RegExp(re.source, 'g'));
const SIMPLE_PLACEHOLDER = /^\$?\{\s*([A-Za-z_$][\w$]*)\s*\}$/;
const REQUIRE_RE = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*(['"])(\.{1,2}\/[^'"]+)\2\s*\)/g;

// ── SQL comments ──

const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
const LINE_COMMENT = /--[^\n]*/g;
// inside a JS string: up to a real newline or a `\n` escape, whichever comes first
const LINE_COMMENT_IN_STRING = /--(?:(?!\\n)[^\n])*/g;
// in a shell or Python file: only a `--` standing alone, so `psql --dbname ...` keeps its flags
const LINE_COMMENT_STANDALONE = /(?<!\S)--(?=\s|$)[^\n]*/gm;

const stripSql = (text, line = LINE_COMMENT) => text.replace(BLOCK_COMMENT, ' ').replace(line, ' ');
const stripInString = (seg) => stripSql(seg, LINE_COMMENT_IN_STRING);

const REGEX_PRECEDERS = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'void', 'yield', 'await', 'delete', 'instanceof', 'new', 'throw']);

/**
 * The source with SQL comments removed from inside each string and template literal. Code and JS
 * comments are copied as they are. Quoted strings end at a newline, so a misread regex literal can
 * only affect its own line.
 */
function stripSqlInJsStrings(src) {
  if (!src.includes('--') && !src.includes('/*')) return src;
  const n = src.length;
  let out = '';
  let i = 0;
  let depth = 0;
  const stack = [];
  let last = '';
  let word = '';
  const readTemplate = (from) => {
    let j = from;
    while (j < n && src[j] !== '`' && !(src[j] === '$' && src[j + 1] === '{')) j += src[j] === '\\' ? 2 : 1;
    out += stripInString(src.slice(from, Math.min(j, n)));
    if (j >= n) return n;
    last = src[j];
    word = '';
    if (src[j] === '`') { out += '`'; return j + 1; }
    out += '${';
    stack.push(depth);
    depth += 1;
    last = '{';
    return j + 2;
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      let j = src.indexOf('\n', i);
      if (j < 0) j = n;
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if (c === '/' && d === '*') {
      let j = src.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      out += c + stripInString(src.slice(i + 1, Math.min(j, n)));
      if (j < n && src[j] === c) { out += c; j += 1; }
      i = j;
      last = c;
      word = '';
      continue;
    }
    if (c === '`') {
      out += '`';
      i = readTemplate(i + 1);
      continue;
    }
    if (c === '/' && (REGEX_PRECEDERS.has(last) || (/[\w$]/.test(last) && REGEX_KEYWORDS.has(word)))) {
      let j = i + 1;
      let cls = false;
      while (j < n && src[j] !== '\n') {
        const ch = src[j];
        if (ch === '\\') { j += 2; continue; }
        if (ch === '[') cls = true;
        else if (ch === ']') cls = false;
        else if (ch === '/' && !cls) break;
        j += 1;
      }
      if (j < n && src[j] === '/') {
        j += 1;
        while (j < n && /[a-z]/i.test(src[j])) j += 1;
        out += src.slice(i, j);
        i = j;
        last = '/';
        word = '';
        continue;
      }
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (stack.length && stack[stack.length - 1] === depth) {
        stack.pop();
        out += '}';
        i = readTemplate(i + 1);
        continue;
      }
    }
    if (/[\w$]/.test(c)) word = (/[\w$]/.test(last) ? word : '') + c;
    else if (!/\s/.test(c)) word = '';
    if (!/\s/.test(c)) last = c;
    out += c;
    i += 1;
  }
  return out;
}

function prepare(rel, source) {
  if (rel.endsWith('.sql')) return stripSql(source);
  if (JS_EXT.test(rel)) return stripSqlInJsStrings(source);
  return stripSql(source, LINE_COMMENT_STANDALONE);
}

// Whitespace, and the \n / \t / \r escapes written inside string literals, become one space.
const collapse = (s) => s.replace(/(?:\s|\\[nrt])+/g, ' ');
const bareTable = (v) => v.split('.').pop().replace(/"/g, '');

// ── names ──

/** { values: Set<string literal>, other: bool } for every way `name` is bound in this file. */
function bindings(name, source) {
  const n = esc(name);
  const values = new Set();
  let other = false;
  for (const m of source.matchAll(new RegExp(String.raw`(?<![\w$.])${n}\s*=(?![=>])([^\n]*)`, 'g'))) {
    const lit = /^\s*(['"`])([\w.]+)\1\s*(?:[;,)\]}]|\/\/|$)/.exec(m[1]);
    if (lit) values.add(lit[2]);
    else other = true;
  }
  const word = new RegExp(String.raw`(?<![\w$.])${n}(?![\w$])`);
  const paramLists = [
    /\bfunction\b\s*\*?\s*[\w$]*\s*\(([^)]*)\)/g, // function f(a, b)
    /\(([^()]*)\)\s*=>/g, // (a, b) =>
    /^\s*(?:async\s+)?(?:static\s+)?(?!(?:if|for|while|switch|catch|with|return)\b)[\w$]+\s*\(([^)]*)\)\s*\{/gm, // method(a, b) {
    /\bcatch\s*\(([^)]*)\)/g,
    /\bfor\s*\(\s*(?:const|let|var)?\s*([^;]*?)\s+(?:of|in)\b/g, // for (const x of ...)
    /(?:const|let|var)\s*([{[][^=]*[}\]])\s*=(?!\s*require\()/g, // destructuring
  ];
  for (const re of paramLists) {
    for (const m of source.matchAll(re)) if (word.test(m[1])) other = true;
  }
  if (new RegExp(String.raw`(?<![\w$.])${n}\s*=>`).test(source)) other = true; // x => ...
  return { values, other };
}

function resolveModule(fromRel, spec, sources) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  for (const cand of [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}.ts`, `${base}/index.js`]) {
    if (Object.prototype.hasOwnProperty.call(sources, cand)) return { rel: cand, source: sources[cand] };
  }
  return null;
}

/** The one string `name` stands for, or null when it does not resolve to exactly one value. */
function resolveConstant(name, rel, source, sources, depth = 0) {
  const { values, other } = bindings(name, source);
  let ambiguous = other;
  for (const m of source.matchAll(REQUIRE_RE)) {
    for (const part of m[1].split(',')) {
      const [orig, alias] = part.split(':').map((x) => x && x.trim());
      if (!orig || (alias || orig) !== name) continue;
      const mod = depth < 2 ? resolveModule(rel, m[3], sources) : null;
      const value = mod ? resolveConstant(orig, mod.rel, mod.source, sources, depth + 1) : null;
      if (value == null) ambiguous = true;
      else values.add(value);
    }
  }
  if (ambiguous || values.size !== 1) return null;
  return [...values][0];
}

/** { written: Set<table>, unresolved: boolean } for one file. */
function scanSource(rel, source, sources = {}) {
  const none = { written: new Set(), unresolved: false };
  if (!WRITE_WORD.test(source)) return none;
  // Only a file that names a table can match a static pattern; only one with a placeholder after
  // INSERT INTO / UPDATE can hold a dynamic write. The rest are not lexed (speed).
  const mentioned = TABLES.filter((t) => source.includes(t));
  if (!mentioned.length && !DYNAMIC_HINT.test(source)) return none;
  const prepared = prepare(rel, source);
  const text = collapse(prepared);
  const written = new Set();
  for (const table of mentioned) {
    if (TABLE_PATTERNS[table].some((re) => re.test(text))) written.add(table);
  }
  let unresolved = false;
  const resolvable = JS_EXT.test(rel);
  for (const re of DYNAMIC_PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const simple = SIMPLE_PLACEHOLDER.exec(m.groups.table);
      const resolved = simple && resolvable ? resolveConstant(simple[1], rel, prepared, sources) : null;
      if (resolved == null) unresolved = true;
      else if (TABLES.includes(bareTable(resolved))) written.add(bareTable(resolved));
    }
  }
  return { written, unresolved };
}

function trackedFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const files = out.toString('utf8').split('\0').filter(Boolean);
    return files.length ? files : null;
  } catch {
    return null;
  }
}

function walkedFiles(dir = ROOT, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (WALK_SKIPPED.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkedFiles(p, out);
    else if (e.isFile()) out.push(path.relative(ROOT, p).split(path.sep).join('/'));
  }
  return out;
}

const inScope = (rel) => SOURCE_EXT.test(rel) && rel.split('/')[0] !== SKIPPED_TOP_LEVEL;

function repoSources() {
  const out = {};
  for (const rel of trackedFiles() || walkedFiles()) {
    if (!inScope(rel)) continue;
    const abs = path.join(ROOT, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) out[rel] = fs.readFileSync(abs, 'utf8');
  }
  return out;
}

/** { writers: {table: Set<file>}, dynamicFiles: Set<file> } */
function scan(sources, dynamic = DYNAMIC_TABLE_WRITES) {
  const writers = Object.fromEntries(TABLES.map((t) => [t, new Set()]));
  const dynamicFiles = new Set();
  for (const [rel, source] of Object.entries(sources)) {
    const { written, unresolved } = scanSource(rel, source, sources);
    if (unresolved) {
      dynamicFiles.add(rel);
      for (const t of dynamic[rel] || []) written.add(t);
    }
    for (const t of written) writers[t].add(rel);
  }
  return { writers, dynamicFiles };
}

const expectedWriters = () => Object.fromEntries(
  TABLES.map((t) => [t, new Set([...BASELINE[t], ...MIGRATION_BASELINE[t]])]),
);

/** { added: {table: [files]}, gone: {table: [files]} }, empty tables dropped. */
function drift(writers, expected = expectedWriters()) {
  const added = {};
  const gone = {};
  for (const t of TABLES) {
    const base = expected[t];
    const a = [...writers[t]].filter((f) => !base.has(f)).sort();
    const g = [...base].filter((f) => !writers[t].has(f)).sort();
    if (a.length) added[t] = a;
    if (g.length) gone[t] = g;
  }
  return { added, gone };
}

let cached = null;
const repoScan = () => (cached ||= scan(repoSources()));

// ── the ratchet ──────────────────────────────────────────────────────────────────────────────────────

test('every writer of the three tables is listed, and every listed file still writes it', () => {
  const { added, gone } = drift(repoScan().writers);
  assert.deepStrictEqual(added, {},
    'New writer(s) of an ADR-033 guarded table. The seller-admission database rule (S6) applies to every '
    + 'INSERT and UPDATE of these tables; review the write against it, then add the file to BASELINE '
    + '(or MIGRATION_BASELINE for a migration).');
  assert.deepStrictEqual(gone, {},
    'Listed file(s) no longer write the table. Remove them from BASELINE / MIGRATION_BASELINE in this change.');
});

test('every unresolved dynamic write is classified', () => {
  const { dynamicFiles } = repoScan();
  const listed = new Set(Object.keys(DYNAMIC_TABLE_WRITES));
  assert.deepStrictEqual([...dynamicFiles].filter((f) => !listed.has(f)).sort(), [],
    'INSERT/UPDATE with a table name the scan cannot resolve: add each file to DYNAMIC_TABLE_WRITES with '
    + 'the guarded tables it can reach ([] for none).');
  assert.deepStrictEqual([...listed].filter((f) => !dynamicFiles.has(f)).sort(), [],
    'DYNAMIC_TABLE_WRITES entries with no dynamic write left');
});

test('the lists are sorted, have no duplicates, keep migrations apart, and name tracked files in scope', () => {
  const isMigration = (rel) => MIGRATION_PREFIXES.some((p) => rel.startsWith(p));
  for (const t of TABLES) {
    for (const list of [BASELINE[t], MIGRATION_BASELINE[t]]) {
      assert.deepStrictEqual(list, [...new Set(list)].sort(), t);
      for (const rel of list) {
        assert.ok(fs.statSync(path.join(ROOT, rel)).isFile(), rel);
        assert.ok(inScope(rel), rel);
      }
    }
    assert.ok(MIGRATION_BASELINE[t].every(isMigration), t);
    assert.ok(!BASELINE[t].some(isMigration), t);
  }
  const expected = expectedWriters();
  for (const [rel, tables] of Object.entries(DYNAMIC_TABLE_WRITES)) {
    for (const t of tables) {
      assert.ok(TABLES.includes(t), `${rel}: ${t}`);
      assert.ok(expected[t].has(rel), `${rel}: ${t}`);
    }
  }
});

test('the lists cover src/db/migrations and the eight reports/ apply scripts', () => {
  const all = new Set(TABLES.flatMap((t) => [...expectedWriters()[t]]));
  assert.ok([...all].some((f) => f.startsWith('src/db/migrations/')));
  assert.strictEqual([...all].filter((f) => f.startsWith(`${REPORTS}/`)).length, 8);
});

test('only the top-level tests/ directory is skipped, and only tracked files are read', () => {
  assert.ok(!inScope('tests/x.node.test.cjs'));
  for (const rel of ['src/test/x.js', 'mcp-server/test/x.test.js', 'src/a.tsx', 'src/a.jsx', 'src/a.mts', 'src/a.cts', 'ops/x.sh']) {
    assert.ok(inScope(rel), rel);
  }
  assert.ok(!inScope('src/a.md'));
  const tracked = trackedFiles();
  if (fs.existsSync(path.join(ROOT, '.git'))) assert.ok(tracked, 'git ls-files failed in a git checkout');
  if (tracked) {
    assert.ok(tracked.includes('src/services/externalSeedCorrection.js'));
    const read = repoSources();
    assert.ok(Object.keys(read).every((rel) => tracked.includes(rel)));
  }
});

// ── the ratchet bites both ways (built from the lists, so a real drift fails only the test above) ────

test('a new writer file fails the ratchet', () => {
  const grown = expectedWriters();
  const extra = scan({ 'src/services/newWriter.js': "await query('UPDATE catalog_offers SET price = $1 WHERE offer_id = $2', p);" });
  for (const t of TABLES) for (const f of extra.writers[t]) grown[t].add(f);
  assert.deepStrictEqual(drift(grown), { added: { catalog_offers: ['src/services/newWriter.js'] }, gone: {} });
});

test('a listed file that stops writing fails the ratchet', () => {
  const shrunk = expectedWriters();
  shrunk.external_product_seeds.delete('src/services/externalSeedCorrection.js');
  assert.deepStrictEqual(drift(shrunk), { added: {}, gone: { external_product_seeds: ['src/services/externalSeedCorrection.js'] } });
});

test('an unclassified dynamic write is reported, and its classification adds the tables', () => {
  const sources = { 'scripts/x.cjs': 'for (const table of TABLES) await q(`UPDATE ${table} SET a = 1`);' };
  assert.deepStrictEqual([...scan(sources, {}).dynamicFiles], ['scripts/x.cjs']);
  assert.deepStrictEqual([...scan(sources, { 'scripts/x.cjs': ['catalog_offers'] }).writers.catalog_offers], ['scripts/x.cjs']);
});

// ── guard tests: each write style is still caught (and prose and reads are not) ────────────────────

const STYLE_CASES = [
  // INSERT: one line, lower case, schema prefix, quoted, table on the next line, template literal
  ["await q('INSERT INTO external_product_seeds (id) VALUES ($1)', [id]);", 'external_product_seeds'],
  ["await q('insert into catalog_offers (offer_id) values ($1)', [id]);", 'catalog_offers'],
  ["await q('INSERT INTO public.catalog_products (product_key) VALUES ($1)', [k]);", 'catalog_products'],
  ['await q(\'INSERT INTO "catalog_offers" (offer_id) VALUES ($1)\', [id]);', 'catalog_offers'],
  ['await q(`\n  INSERT INTO\n    external_product_seeds\n    (id) VALUES ($1)`, [id]);', 'external_product_seeds'],
  ["await q('INSERT INTO\\n  catalog_offers (offer_id)\\nVALUES ($1)', [id]);", 'catalog_offers'],
  ['await q(`INSERT INTO ${schema}.catalog_offers (offer_id) VALUES ($1)`, [id]);', 'catalog_offers'],
  // upsert / ON CONFLICT
  ['await q(`INSERT INTO catalog_products (product_key) VALUES ($1)\n  ON CONFLICT (product_key) DO UPDATE SET title = EXCLUDED.title`);',
    'catalog_products'],
  // UPDATE: one line, multi-line, alias, AS alias, lower case, ONLY, concatenated pieces, CTE
  ["await q('UPDATE catalog_products SET title = $2 WHERE product_key = $1', p);", 'catalog_products'],
  ['await q(`\n  UPDATE\n    external_product_seeds\n  SET seed_data = $2::jsonb`);', 'external_product_seeds'],
  ["await q('UPDATE catalog_offers o SET price = 1 WHERE o.offer_id = $1');", 'catalog_offers'],
  ["await q('UPDATE public.external_product_seeds AS s SET seed_data = $1');", 'external_product_seeds'],
  ["await q('update catalog_products set title = $1');", 'catalog_products'],
  ["await q('UPDATE ONLY catalog_offers SET price = 1');", 'catalog_offers'],
  ["await q('UPDATE catalog_offers ' +\n  '   SET price = $1 ' +\n  'WHERE offer_id = $2');", 'catalog_offers'],
  ["await q('WITH u AS (UPDATE catalog_offers SET price = 1 RETURNING offer_id) SELECT 1');", 'catalog_offers'],
  // SQL comments between the parts of a statement
  ["await q('UPDATE /* why */ catalog_offers SET price = 1');", 'catalog_offers'],
  ['await q(`UPDATE catalog_products -- the title only\n  SET title = $1`);', 'catalog_products'],
  ["await q('UPDATE external_product_seeds -- the status\\n SET status = $1');", 'external_product_seeds'],
  ['const re = /[\'"]/g; await q(`UPDATE catalog_offers -- why\n SET a = 1`);', 'catalog_offers'], // a regex with quotes
  ['x = a / b; y = c / d; await q(`UPDATE catalog_products SET a = 1`);', 'catalog_products'], // division
  ['await q(`UPDATE ${"x"} catalog_offers`); await q(`UPDATE catalog_offers SET a = ${v} -- n\n WHERE 1`);', 'catalog_offers'],
  // template table names that resolve to one constant
  ["const SEEDS = 'external_product_seeds';\nawait q(`UPDATE ${SEEDS} SET status = 'inactive'`);", 'external_product_seeds'],
  ["const TABLE = 'public.catalog_offers';\nawait q(`INSERT INTO ${TABLE} (offer_id) VALUES ($1)`);", 'catalog_offers'],
  // TypeScript / JSX sources
  ["export async function f(db: Db): Promise<void> { await db.query('UPDATE catalog_products SET a = 1'); }", 'catalog_products'],
];

for (const [source, table] of STYLE_CASES) {
  test(`style: ${source.slice(0, 70).replace(/\n/g, ' ')}`, () => {
    const { written, unresolved } = scanSource('src/x.ts', source);
    assert.deepStrictEqual([...written], [table]);
    assert.strictEqual(unresolved, false);
  });
}

test('a constant required from another module resolves', () => {
  const sources = {
    'src/services/tables.js': "const OFFERS_TABLE = 'catalog_offers';\nmodule.exports = { OFFERS_TABLE };\n",
    'scripts/y.cjs': "const { OFFERS_TABLE: T } = require('../src/services/tables');\nawait q(`UPDATE ${T} SET price = 1`);\n",
  };
  const { writers, dynamicFiles } = scan(sources, {});
  assert.deepStrictEqual([...writers.catalog_offers], ['scripts/y.cjs']);
  assert.strictEqual(dynamicFiles.size, 0);
});

test('an if condition is not a parameter list', () => {
  const source = "const TABLE = 'reco_cache';\nif (t !== TABLE) {\n  x();\n}\nq(`INSERT INTO ${TABLE} (a) VALUES (1)`);";
  assert.deepStrictEqual(scanSource('src/x.js', source), { written: new Set(), unresolved: false });
});

test('a constant naming another table is neither a writer nor dynamic', () => {
  const { written, unresolved } = scanSource('src/x.js', "const TABLE = 'reco_cache';\nawait q(`INSERT INTO ${TABLE} (a) VALUES (1)`);");
  assert.strictEqual(written.size, 0);
  assert.strictEqual(unresolved, false);
});

for (const source of [
  // two values in one file: neither is "the" value
  "function a() { const TABLE = 'catalog_offers'; return q(`UPDATE ${TABLE} SET a = 1`); }\n"
    + "function b() { const TABLE = 'reco_cache'; return q(`UPDATE ${TABLE} SET a = 1`); }",
  // a literal and a parameter of the same name
  "const table = 'reco_cache';\nfunction f(table) { return q(`UPDATE ${table} SET a = 1`); }",
  "const table = 'reco_cache';\nconst f = (db, table) => q(`UPDATE ${table} SET a = 1`);",
  "const table = 'reco_cache';\nclass C {\n  async write(db, table) { return q(`UPDATE ${table} SET a = 1`); }\n}",
  // a literal and a loop variable
  "let table = 'reco_cache';\nfor (const table of TABLES) q(`UPDATE ${table} SET a = 1`);",
  // a literal and a non-literal value
  "let TABLE = 'reco_cache';\nTABLE = pick();\nq(`UPDATE ${TABLE} SET a = 1`);",
  // a literal and a destructured name
  "const TABLE = 'reco_cache';\nconst { TABLE: t2, other } = opts;\nfunction g({ TABLE }) {}\nconst [TABLE2] = x;\nq(`UPDATE ${TABLE} SET a = 1`); const { TABLE } = y;",
]) {
  test(`a name bound more than one way does not resolve: ${source.slice(0, 60).replace(/\n/g, ' ')}`, () => {
    const { written, unresolved } = scanSource('src/x.js', source);
    assert.strictEqual(unresolved, true);
    assert.strictEqual(written.size, 0);
  });
}

for (const source of [
  'await q(`UPDATE ${table} SET a = 1`);',
  'await q(`INSERT INTO ${schema}.${table} (a) VALUES (1)`);',
  "await q('UPDATE ' + table + ' SET a = 1');",
  "await q('INSERT INTO ' + tableName + ' (a) VALUES (1)');",
  'await q(`INSERT INTO ${spec.table} (a) VALUES (1)`);',
  'await q(`UPDATE /* x */ ${table} SET a = 1`);',
]) {
  test(`an unresolved table name is flagged dynamic: ${source}`, () => {
    const { written, unresolved } = scanSource('src/x.js', source);
    assert.strictEqual(unresolved, true);
    assert.strictEqual(written.size, 0);
  });
}

test('.sql files are read without their comments', () => {
  const sql = (s) => [...scanSource('src/db/migrations/900_x.sql', s).written];
  assert.deepStrictEqual(sql('UPDATE catalog_products SET a = 1;'), ['catalog_products']);
  assert.deepStrictEqual(sql('-- UPDATE catalog_products SET a = 1\nSELECT 1;'), []);
  assert.deepStrictEqual(sql('/* UPDATE catalog_products\n SET a = 1 */ SELECT 1;'), []);
  assert.deepStrictEqual(sql('UPDATE catalog_offers\n-- why\nSET a = 1;'), ['catalog_offers']);
});

test('a shell flag is not a comment, but a standalone -- is', () => {
  assert.deepStrictEqual([...scanSource('ops/x.sh', 'psql --no-psqlrc -c "UPDATE catalog_products SET a = 1"').written], ['catalog_products']);
  assert.deepStrictEqual([...scanSource('ops/x.sh', 'psql <<SQL\n-- UPDATE catalog_offers SET a = 1;\nSQL\n').written], []);
});

for (const source of [
  '// The sync does INSERT into catalog_products through the door.', // mixed-case prose
  '/* it never UPDATEs external_product_seeds.seed_data directly */',
  '// 45 code paths INSERT/UPDATE catalog_products, most of them scripts.',
  "await q('SELECT * FROM catalog_offers WHERE offer_id = $1');",
  "await q('INSERT INTO catalog_offers_staging (a) VALUES (1)');", // another table
  "await q('UPDATE catalog_products_claim_state SET a = 1');", // another table
  "await q('INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = EXCLUDED.a');",
  'console.log(`About to UPDATE ${count} catalog_products rows`);',
  // a write commented out inside the SQL string
  'await q(`SELECT 1;\n-- UPDATE catalog_offers SET price = 1\n`);',
  "await q('SELECT 1 /* UPDATE catalog_products SET title = 1 */');",
  "await q('SELECT 1 -- UPDATE external_product_seeds SET a = 1');",
]) {
  test(`reads, prose and commented-out writes are not writes: ${source.slice(0, 60).replace(/\n/g, ' ')}`, () => {
    const { written, unresolved } = scanSource('src/x.js', source);
    assert.strictEqual(written.size, 0);
    assert.strictEqual(unresolved, false);
  });
}
