'use strict';

// Deterministic, secret-free gateway environment variable auditor
// (merchpaz_architecture_review_2026_12_25.md §B "62 of 489 gateway settings are read by no code").
//
// Reads ONLY tracked configuration/doc files (never raw `.env`, `.env.local`, or secret values)
// and extracts ONLY environment variable identifier names.
//
// Scans declared/configured/documented names across:
//   - `.env.example`, `.env.sample`, `.env.template`
//   - `render.yaml` / `render.*.yaml`
//   - `Dockerfile*`
//   - `.github/workflows/*.yml` / `*.yaml`
//   - `config/`
//   - `docs/`
//
// Scans actual code reads (`process.env.X`, `env.X`, `env[...]`) across:
//   - Runtime roots: `src/`, `mcp-server/`, `safety-kernel/`, `scripts/`
//   - Test/CI roots: `tests/`, `.github/workflows/`
//
// Classifies every declared variable into exactly one bucket:
//   - `read_by_runtime`
//   - `test_or_ci_only`
//   - `unread_by_runtime`
//
// Usage:
//   node scripts/audit_gateway_env_settings.cjs --json
//   node scripts/audit_gateway_env_settings.cjs --markdown
//   node scripts/audit_gateway_env_settings.cjs --root /path/to/repo --json

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SCHEMA_VERSION = 'gateway_env_audit.v1';
const RUNTIME_ROOTS = Object.freeze(['src', 'mcp-server', 'safety-kernel', 'scripts']);
const TEST_ROOTS = Object.freeze(['tests']);
const CODE_EXT_RE = /\.(?:js|cjs|mjs|ts|tsx|jsx|py|sh)$/i;
const DOC_EXT_RE = /\.(?:md|mdx|txt)$/i;
const CONFIG_EXT_RE = /\.(?:json|ya?ml|toml|ini|conf|env)$/i;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,}$/;
const ENV_NAME_WITH_UNDERSCORE_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

const KNOWN_GATEWAY_ENV_PREFIX_RE =
  /^(?:DISCOVERY|FIND_PRODUCTS|CATALOG|PIVOTA|SHOP|AGENT|CREATOR|AURORA|RECOMMEND|SEARCH|MCP|UCP|LIVE_LANE|OFFER|PDP|EXTERNAL_SEED|DB|DATABASE|REDIS|OPENAI|GEMINI|ANTHROPIC|SHOPIFY|CAFE24|ADOBE|RECALL|SELLER|CHECKOUT|PAYMENT|STRIPE|ADYEN|LOG|NODE|API|PORT|HOST|CORS|RATE_LIMIT|SESSION|JWT|AUTH|WEBHOOK|SENTRY|OTEL|METRICS|PROMETHEUS|GCS|GCP|CLOUD|RENDER|RAILWAY|VERCEL|NEXT_PUBLIC|VITE|FEATURE|KILL_SWITCH|RECO|BEAUTY|INGREDIENT|BRAND|CANONICAL|BUYER|MARKET|CURRENCY|TRAVEL|PLANS)_/;
const KNOWN_GATEWAY_ENV_SUFFIX_RE =
  /(?:_ENABLED|_DISABLED|_MODE|_FLAG|_TTL_MS|_TIMEOUT_MS|_BUDGET_MS|_MAX_CALLS|_LIMIT|_BASE_URL|_API_KEY|_SECRET|_TOKEN|_URL|_PORT|_HOST|_BUCKET|_PROJECT|_REGION|_MARKET|_MARKETS|_CURRENCY|_ORIGINS|_ALLOWLIST|_DENYLIST|_THRESHOLD|_PERCENT|_PCT|_RATIO|_RETRIES|_DELAY_MS|_JITTER_MS|_INTERVAL_MS|_COOLDOWN_MS|_ATTEMPTS|_VERSION)$/;
const IGNORED_IDENTIFIERS = new Set([
  'GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'HTTP', 'HTTPS', 'JSON', 'YAML',
  'HTML', 'CSS', 'URL', 'URI', 'USD', 'SGD', 'EUR', 'GBP', 'JPY', 'KRW', 'CNY', 'AUD', 'CAD',
  'TRUE', 'FALSE', 'NULL', 'NONE', 'AUTO', 'INFO', 'WARN', 'ERROR', 'DEBUG', 'TRACE', 'TODO',
  'FIXME', 'NOTE', 'IMPORTANT', 'WARNING', 'CAUTION', 'README', 'SHA', 'UUID', 'ASCII', 'UTF',
  'UTF8', 'SQL', 'CSV', 'PDF', 'PNG', 'SVG', 'API', 'SDK', 'CLI', 'CPU', 'RAM', 'TTL', 'SLA',
  'SLO', 'KPI', 'ROI', 'OK', 'ID', 'IDS', 'KEY', 'KEYS', 'ENV', 'SRC', 'EOF', 'AND', 'NOT',
  'FOR', 'WITH', 'FROM', 'SELECT', 'WHERE', 'INSERT', 'UPDATE', 'LIMIT', 'ORDER', 'GROUP',
  'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'ASC',
  'DESC', 'LIKE', 'ILIKE', 'EXISTS', 'DISTINCT', 'COALESCE', 'NULLIF', 'DEFAULT', 'EXAMPLE',
  'REQUIRED', 'OPTIONAL', 'REDACTED', 'SECRET', 'TOKEN', 'VALUE', 'STRING', 'NUMBER', 'BOOLEAN',
  'OBJECT', 'ARRAY', 'SET', 'MAP', 'RUN', 'JOB', 'STEP', 'IF', 'ON', 'AS', 'IN', 'IS', 'BY',
  'OR', 'NO', 'YES', 'OFF', 'MAX', 'MIN', 'SUM', 'AVG', 'COUNT', 'ALL', 'ANY',
]);

// Explicitly allow only template/example .env files — NEVER read real `.env` or secret files.
function isSafeEnvTemplateFile(relPath) {
  const base = path.posix.basename(relPath);
  return /^\.env\.(?:example|sample|template)(?:\..+)?$/i.test(base);
}

function isSecretOrBlockedFile(relPath) {
  const base = path.posix.basename(relPath);
  if (/^\.env/i.test(base) && !isSafeEnvTemplateFile(relPath)) return true;
  if (/\.(?:pem|key|p12|pfx|crt|cer|keystore)$/i.test(base)) return true;
  if (/credentials|secrets?\.(?:json|ya?ml|env)$/i.test(base)) return true;
  return false;
}

function isValidEnvName(name) {
  if (!name || !ENV_NAME_RE.test(name)) return false;
  if (IGNORED_IDENTIFIERS.has(name)) return false;
  return true;
}

function isLikelyDocEnvName(name) {
  if (!isValidEnvName(name) || !ENV_NAME_WITH_UNDERSCORE_RE.test(name)) return false;
  return KNOWN_GATEWAY_ENV_PREFIX_RE.test(name) || KNOWN_GATEWAY_ENV_SUFFIX_RE.test(name);
}

function isContainedRegularFile(absRoot, realRoot, relPath) {
  try {
    const full = path.resolve(absRoot, relPath);
    if (full !== absRoot && !full.startsWith(absRoot + path.sep)) return false;
    const lstat = fs.lstatSync(full);
    if (!lstat.isFile() || lstat.isSymbolicLink()) return false;
    const realFull = fs.realpathSync(full);
    if (realFull !== realRoot && !realFull.startsWith(realRoot + path.sep)) return false;
    return true;
  } catch {
    return false;
  }
}

function listFiles(rootDir) {
  const absRoot = path.resolve(rootDir);
  let realRoot = absRoot;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch {
    realRoot = absRoot;
  }
  const gitDir = path.join(absRoot, '.git');
  if (fs.existsSync(gitDir)) {
    try {
      const stdout = execFileSync('git', ['-C', absRoot, 'ls-files', '-z'], {
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      });
      return stdout
        .split('\0')
        .map((p) => p.replace(/\\/g, '/').trim())
        .filter(Boolean)
        .filter((p) => !isSecretOrBlockedFile(p))
        .filter((p) => isContainedRegularFile(absRoot, realRoot, p))
        .sort();
    } catch {
      // Fallback to bounded directory walk for synthetic test trees without git init.
    }
  }

  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(absRoot, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && !isSecretOrBlockedFile(rel) && isContainedRegularFile(absRoot, realRoot, rel)) {
        out.push(rel);
      }
    }
  };
  walk(absRoot);
  return out.sort();
}

function addEntry(map, name, sourceTag) {
  if (!isValidEnvName(name)) return;
  let set = map.get(name);
  if (!set) {
    set = new Set();
    map.set(name, set);
  }
  set.add(sourceTag);
}

function extractStringConstMap(text) {
  const consts = new Map();
  const re = /\b(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*['"]([A-Z][A-Z0-9_]{1,})['"]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (isValidEnvName(m[2])) {
      consts.set(m[1], m[2]);
    }
  }
  return consts;
}

function extractCodeEnvReads(text) {
  const names = new Set();
  let dynamicAccessCount = 0;
  const constMap = extractStringConstMap(text);

  // 1. Direct property access: process.env.FOO_BAR, env.FOO_BAR, or env?.FOO_BAR
  const dotRe = /(?:process\.env|(?<![A-Za-z0-9_$])env)(?:\?\.|\.)([A-Z][A-Z0-9_]{1,})\b/g;
  let m;
  while ((m = dotRe.exec(text)) !== null) {
    if (isValidEnvName(m[1])) names.add(m[1]);
  }

  // 2. Bracket literal access: process.env['FOO_BAR'], env?.["FOO_BAR"]
  const bracketLitRe = /(?:process\.env|(?<![A-Za-z0-9_$])env)(?:\?\.)?\[\s*['"]([A-Z][A-Z0-9_]{1,})['"]\s*\]/g;
  while ((m = bracketLitRe.exec(text)) !== null) {
    if (isValidEnvName(m[1])) names.add(m[1]);
  }

  // 3. Bracket identifier access: process.env[FLAG_NAME] or env?.[FLAG_NAME]
  const bracketIdRe = /(?:process\.env|(?<![A-Za-z0-9_$])env)(?:\?\.)?\[\s*([A-Za-z_][A-Za-z0-9_]*)\s*\]/g;
  while ((m = bracketIdRe.exec(text)) !== null) {
    const resolved = constMap.get(m[1]);
    if (resolved) {
      names.add(resolved);
    } else {
      dynamicAccessCount += 1;
    }
  }

  // 4. Optional chaining / destructuring: const { FOO_BAR, BAZ_QUX = ... } = process.env (or env)
  const destructRe = /\{([^{}]{1,800})\}\s*=\s*(?:process\.env|(?<![A-Za-z0-9_$])env)(?:\s*\|\|\s*\{\})?(?=[;\n,)\]}])/g;
  while ((m = destructRe.exec(text)) !== null) {
    for (const part of m[1].split(',')) {
      const keyMatch = /^\s*([A-Z][A-Z0-9_]{1,})\b/.exec(part);
      if (keyMatch && isValidEnvName(keyMatch[1])) names.add(keyMatch[1]);
    }
  }

  // 5. Common env-reader helper calls: fn(env, 'FOO_BAR'), fn(process.env, 'FOO_BAR'),
  //    or readEnv/getEnv/envBool/envFlag/envInt/envString('FOO_BAR').
  const envArgHelperRe = /\b[A-Za-z_$][A-Za-z0-9_$]*\(\s*(?:process\.env|(?<![A-Za-z0-9_$])env)\s*,\s*['"]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)['"]/g;
  while ((m = envArgHelperRe.exec(text)) !== null) {
    if (isValidEnvName(m[1])) names.add(m[1]);
  }
  const envNameHelperRe = /\b(?:read|get|parse|resolve|is)?[Ee]nv(?:Flag|Bool|Boolean|Int|Number|String|List|Array|Value|Var|FirstNonEmpty|NonEmpty)?\(\s*['"]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)['"]/g;
  while ((m = envNameHelperRe.exec(text)) !== null) {
    if (isValidEnvName(m[1])) names.add(m[1]);
  }
  // Also catch `const ENV_KEYS = ['FOO_BAR', 'BAZ_QUX']` when passed to env readers via identifier.
  const arrayReadRe = /\b(?:readFirstNonEmptyEnv|resolveEnv|firstEnv|getEnvList|pickEnv)\(\s*(?:(?:process\.env|(?<![A-Za-z0-9_$])env)\s*,\s*)?\[([^\]]{1,600})\]/g;
  while ((m = arrayReadRe.exec(text)) !== null) {
    const litRe = /['"]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)['"]/g;
    let lm;
    while ((lm = litRe.exec(m[1])) !== null) {
      if (isValidEnvName(lm[1])) names.add(lm[1]);
    }
  }

  // 6. Python os.environ / os.getenv in scripts/ or safety-kernel/
  const pyRe = /\bos\.(?:getenv\(\s*['"]([A-Z][A-Z0-9_]{1,})['"]|environ(?:\.get\(\s*['"]([A-Z][A-Z0-9_]{1,})['"]|\[\s*['"]([A-Z][A-Z0-9_]{1,})['"]\s*\]))/g;
  while ((m = pyRe.exec(text)) !== null) {
    const name = m[1] || m[2] || m[3];
    if (isValidEnvName(name)) names.add(name);
  }

  // 6. Shell variable references in `.sh` scripts (e.g. `${FOO_BAR:-default}` or `$FOO_BAR`).
  return { names, dynamicAccessCount };
}

function extractShellEnvReads(text) {
  const names = new Set();
  const re = /\$\{?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (isValidEnvName(m[1])) names.add(m[1]);
  }
  return names;
}

function extractDeclaredFromEnvTemplate(text) {
  const names = new Set();
  for (const line of text.split(/\r?\n/)) {
    // Only take identifier names before `=`. Never read or retain any value.
    const m = /^\s*(?:#\s*)?(?:export\s+)?([A-Z][A-Z0-9_]{1,})\s*=/.exec(line);
    if (m && isValidEnvName(m[1])) names.add(m[1]);
  }
  return names;
}

function extractDeclaredFromDockerfile(text) {
  const names = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:ENV|ARG)\s+(.+)$/i.exec(line);
    if (!m) continue;
    const rest = m[1].trim();
    if (/^([A-Z][A-Z0-9_]{1,})\s*$/.test(rest)) {
      const single = /^([A-Z][A-Z0-9_]{1,})\s*$/.exec(rest)[1];
      if (isValidEnvName(single)) names.add(single);
      continue;
    }
    const assignRe = /(?:^|\s)([A-Z][A-Z0-9_]{1,})=/g;
    let am;
    while ((am = assignRe.exec(rest)) !== null) {
      if (isValidEnvName(am[1])) names.add(am[1]);
    }
    const spaceKey = /^([A-Z][A-Z0-9_]{1,})\s+\S/.exec(rest);
    if (spaceKey && !rest.includes('=') && isValidEnvName(spaceKey[1])) {
      names.add(spaceKey[1]);
    }
  }
  return names;
}

function extractDeclaredAndReadFromYaml(text) {
  const declared = new Set();
  const ciReads = new Set();
  const lines = text.split(/\r?\n/);

  // Track indentation stacks for `env:` and `envVars:` blocks.
  const blockStack = [];
  for (const rawLine of lines) {
    const line = rawLine.replace(/\t/g, '  ');
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    while (blockStack.length > 0 && indent <= blockStack[blockStack.length - 1].indent) {
      blockStack.pop();
    }

    if (/^(?:-\s+)?(?:env|envVars)\s*:\s*$/.test(trimmed)) {
      blockStack.push({ indent, kind: trimmed.includes('envVars') ? 'envVars' : 'env' });
      continue;
    }

    const active = blockStack[blockStack.length - 1];
    if (active) {
      if (active.kind === 'env') {
        const keyMatch = /^([A-Z][A-Z0-9_]{1,})\s*:/.exec(trimmed);
        if (keyMatch && isValidEnvName(keyMatch[1])) declared.add(keyMatch[1]);
      } else if (active.kind === 'envVars') {
        const renderKeyMatch = /^-\s*key\s*:\s*['"]?([A-Z][A-Z0-9_]{1,})['"]?\s*$/.exec(trimmed);
        if (renderKeyMatch && isValidEnvName(renderKeyMatch[1])) declared.add(renderKeyMatch[1]);
        const keyMatch = /^key\s*:\s*['"]?([A-Z][A-Z0-9_]{1,})['"]?\s*$/.exec(trimmed);
        if (keyMatch && isValidEnvName(keyMatch[1])) declared.add(keyMatch[1]);
      }
    }

    // Cloud Run / CLI env flags inside workflow lines (never extract values!).
    if (/--(?:set|update)-env-vars|--set-secrets/.test(line)) {
      const flagAssignRe = /(?:^|[\s,"'=])([A-Z][A-Z0-9_]{1,})=/g;
      let fm;
      while ((fm = flagAssignRe.exec(line)) !== null) {
        if (isValidEnvName(fm[1])) declared.add(fm[1]);
      }
    }

    // Workflow expression & shell reads.
    const exprRe = /\benv\.([A-Z][A-Z0-9_]{1,})\b/g;
    let em;
    while ((em = exprRe.exec(line)) !== null) {
      if (isValidEnvName(em[1])) ciReads.add(em[1]);
    }
    const shellRe = /\$\{?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g;
    let sm;
    while ((sm = shellRe.exec(line)) !== null) {
      if (isValidEnvName(sm[1])) ciReads.add(sm[1]);
    }
  }

  return { declared, ciReads };
}

function extractDeclaredFromConfig(text) {
  const names = new Set();
  const re = /['"]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)['"]\s*:|^\s*([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\s*[:=]/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    const candidate = m[1] || m[2];
    if (isLikelyDocEnvName(candidate)) names.add(candidate);
  }
  return names;
}

function extractDeclaredFromDocs(text) {
  const names = new Set();
  // Explicit env reads in docs/code snippets.
  const readRe = /(?:process\.env\.|(?<![A-Za-z0-9_$])env\.)([A-Z][A-Z0-9_]{1,})\b/g;
  let m;
  while ((m = readRe.exec(text)) !== null) {
    if (isValidEnvName(m[1])) names.add(m[1]);
  }
  // Explicit assignments in docs (e.g. `FOO_BAR=1`, `export FOO_BAR=`).
  const assignRe = /(?:^|[\s`])(?:export\s+)?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)=/gm;
  while ((m = assignRe.exec(text)) !== null) {
    if (isLikelyDocEnvName(m[1])) names.add(m[1]);
  }
  // Backticked env identifiers with gateway prefix or env suffix.
  const tickRe = /`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)`/g;
  while ((m = tickRe.exec(text)) !== null) {
    if (isLikelyDocEnvName(m[1])) names.add(m[1]);
  }
  return names;
}

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function mapToSortedObjectEntries(map) {
  return [...map.entries()]
    .sort(([a], [b]) => compareAscii(a, b))
    .map(([name, sources]) => ({ name, sources: [...sources].sort(compareAscii) }));
}

function auditGatewayEnvSettings(rootDir) {
  const absRoot = path.resolve(rootDir);
  let realRoot = absRoot;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch {
    realRoot = absRoot;
  }
  const files = listFiles(absRoot);

  const declared = new Map();
  const runtimeReads = new Map();
  const testOrCiReads = new Map();
  const dynamicAccessSites = [];

  const readTextSafe = (rel) => {
    try {
      if (!isContainedRegularFile(absRoot, realRoot, rel)) return null;
      const full = path.resolve(absRoot, rel);
      const lstat = fs.lstatSync(full);
      if (lstat.size > 16 * 1024 * 1024) return null;
      return fs.readFileSync(fs.realpathSync(full), 'utf8');
    } catch {
      return null;
    }
  };

  for (const rel of files) {
    const base = path.posix.basename(rel);
    const topDir = rel.split('/')[0];

    // 1. Declared/configured/documented variable names (never values!).
    if (isSafeEnvTemplateFile(rel)) {
      const text = readTextSafe(rel);
      if (text !== null) {
        for (const name of extractDeclaredFromEnvTemplate(text)) addEntry(declared, name, rel);
      }
      continue;
    }

    if (/^render(?:\.[^.]+)?\.ya?ml$/i.test(base)) {
      const text = readTextSafe(rel);
      if (text !== null) {
        const { declared: names } = extractDeclaredAndReadFromYaml(text);
        for (const name of names) addEntry(declared, name, rel);
      }
      continue;
    }

    if (/^Dockerfile(?:\..+)?$/i.test(base)) {
      const text = readTextSafe(rel);
      if (text !== null) {
        for (const name of extractDeclaredFromDockerfile(text)) addEntry(declared, name, rel);
      }
      continue;
    }

    if (rel.startsWith('.github/workflows/') && /\.ya?ml$/i.test(rel)) {
      const text = readTextSafe(rel);
      if (text !== null) {
        const { declared: names, ciReads } = extractDeclaredAndReadFromYaml(text);
        for (const name of names) addEntry(declared, name, rel);
        for (const name of ciReads) addEntry(testOrCiReads, name, rel);
      }
      continue;
    }

    if (topDir === 'config' && CONFIG_EXT_RE.test(rel)) {
      const text = readTextSafe(rel);
      if (text !== null) {
        for (const name of extractDeclaredFromConfig(text)) addEntry(declared, name, rel);
      }
      continue;
    }

    if (topDir === 'docs' && DOC_EXT_RE.test(rel)) {
      const text = readTextSafe(rel);
      if (text !== null) {
        for (const name of extractDeclaredFromDocs(text)) addEntry(declared, name, rel);
      }
      continue;
    }

    // 2. Runtime code reads (src/, mcp-server/, safety-kernel/, scripts/).
    if (RUNTIME_ROOTS.includes(topDir) && CODE_EXT_RE.test(rel)) {
      const text = readTextSafe(rel);
      if (text !== null) {
        const { names, dynamicAccessCount } = extractCodeEnvReads(text);
        for (const name of names) addEntry(runtimeReads, name, rel);
        if (/\.sh$/i.test(rel)) {
          for (const name of extractShellEnvReads(text)) addEntry(runtimeReads, name, rel);
        }
        if (dynamicAccessCount > 0) {
          dynamicAccessSites.push({ file: rel, count: dynamicAccessCount });
        }
      }
      continue;
    }

    // 3. Test code reads (tests/).
    if (TEST_ROOTS.includes(topDir) && CODE_EXT_RE.test(rel)) {
      const text = readTextSafe(rel);
      if (text !== null) {
        const { names } = extractCodeEnvReads(text);
        for (const name of names) addEntry(testOrCiReads, name, rel);
        if (/\.sh$/i.test(rel)) {
          for (const name of extractShellEnvReads(text)) addEntry(testOrCiReads, name, rel);
        }
      }
    }
  }

  const readByRuntime = [];
  const testOrCiOnly = [];
  const unreadByRuntime = [];

  for (const name of [...declared.keys()].sort(compareAscii)) {
    const entry = {
      name,
      declared_in: [...declared.get(name)].sort(compareAscii),
      read_in: runtimeReads.has(name) ? [...runtimeReads.get(name)].sort(compareAscii) : [],
      test_or_ci_in: testOrCiReads.has(name) ? [...testOrCiReads.get(name)].sort(compareAscii) : [],
    };
    if (entry.read_in.length > 0) {
      readByRuntime.push(entry);
    } else if (entry.test_or_ci_in.length > 0) {
      testOrCiOnly.push(entry);
    } else {
      unreadByRuntime.push(entry);
    }
  }

  dynamicAccessSites.sort((a, b) => compareAscii(a.file, b.file));
  const dynamicEnvAccessCount = dynamicAccessSites.reduce((sum, site) => sum + site.count, 0);

  return {
    schema_version: SCHEMA_VERSION,
    repo_root_name: path.basename(absRoot),
    secret_free: true,
    scanned_roots: {
      runtime: [...RUNTIME_ROOTS],
      test: [...TEST_ROOTS],
      config_and_docs: ['.env.{example,sample,template}', 'render*.yaml', 'Dockerfile*', '.github/workflows/*.yml', 'config/', 'docs/'],
    },
    summary: {
      files_scanned: files.length,
      total_declared: declared.size,
      total_runtime_reads: runtimeReads.size,
      read_by_runtime_count: readByRuntime.length,
      test_or_ci_only_count: testOrCiOnly.length,
      unread_by_runtime_count: unreadByRuntime.length,
      dynamic_env_access_count: dynamicEnvAccessCount,
    },
    classified: {
      read_by_runtime: readByRuntime,
      test_or_ci_only: testOrCiOnly,
      unread_by_runtime: unreadByRuntime,
    },
    runtime_reads_summary: mapToSortedObjectEntries(runtimeReads).length,
    dynamic_env_access_sites: dynamicAccessSites,
  };
}

function formatMarkdownReport(report) {
  const lines = [
    '# Gateway Environment Variable Audit',
    '',
    `- Schema: \`${report.schema_version}\``,
    `- Repository: \`${report.repo_root_name}\``,
    `- Secret-free: \`${report.secret_free}\` (variable names only; raw \`.env\` files and values are never read)`,
    '',
    '## Summary',
    '',
    '| Metric | Count |',
    '| --- | ---: |',
    `| Files scanned | ${report.summary.files_scanned} |`,
    `| Declared/configured/documented settings | ${report.summary.total_declared} |`,
    `| Unique runtime-read identifiers | ${report.summary.total_runtime_reads} |`,
    `| \`read_by_runtime\` | ${report.summary.read_by_runtime_count} |`,
    `| \`test_or_ci_only\` | ${report.summary.test_or_ci_only_count} |`,
    `| \`unread_by_runtime\` | ${report.summary.unread_by_runtime_count} |`,
    `| Dynamic env access sites | ${report.summary.dynamic_env_access_count} |`,
    '',
    `## Unread by Runtime (${report.summary.unread_by_runtime_count})`,
    '',
  ];

  if (report.classified.unread_by_runtime.length === 0) {
    lines.push('_None._', '');
  } else {
    lines.push('| Variable | Declared In |', '| --- | --- |');
    for (const item of report.classified.unread_by_runtime) {
      lines.push(`| \`${item.name}\` | ${item.declared_in.map((p) => `\`${p}\``).join(', ')} |`);
    }
    lines.push('');
  }

  lines.push(`## Test or CI Only (${report.summary.test_or_ci_only_count})`, '');
  if (report.classified.test_or_ci_only.length === 0) {
    lines.push('_None._', '');
  } else {
    lines.push('| Variable | Declared In | Referenced In |', '| --- | --- | --- |');
    for (const item of report.classified.test_or_ci_only) {
      lines.push(
        `| \`${item.name}\` | ${item.declared_in.map((p) => `\`${p}\``).join(', ')} | ${item.test_or_ci_in.map((p) => `\`${p}\``).join(', ')} |`,
      );
    }
    lines.push('');
  }

  lines.push(`## Read by Runtime (${report.summary.read_by_runtime_count})`, '');
  if (report.classified.read_by_runtime.length === 0) {
    lines.push('_None._', '');
  } else {
    lines.push('| Variable | Declared In | Runtime Read Count |', '| --- | --- | ---: |');
    for (const item of report.classified.read_by_runtime) {
      lines.push(`| \`${item.name}\` | ${item.declared_in.map((p) => `\`${p}\``).join(', ')} | ${item.read_in.length} |`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

function parseArgs(argv) {
  let rootDir = path.resolve(__dirname, '..');
  let format = 'markdown';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      format = 'json';
    } else if (arg === '--markdown' || arg === '--md') {
      format = 'markdown';
    } else if (arg === '--root' && argv[i + 1]) {
      rootDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { rootDir, format };
}

if (require.main === module) {
  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') process.exit(0);
    throw err;
  });
  const { rootDir, format } = parseArgs(process.argv.slice(2));
  const report = auditGatewayEnvSettings(rootDir);
  if (format === 'json') {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatMarkdownReport(report));
  }
}

module.exports = {
  SCHEMA_VERSION,
  auditGatewayEnvSettings,
  formatMarkdownReport,
  _internals: {
    isSafeEnvTemplateFile,
    isSecretOrBlockedFile,
    isValidEnvName,
    extractCodeEnvReads,
    extractDeclaredFromEnvTemplate,
    extractDeclaredFromDockerfile,
    extractDeclaredAndReadFromYaml,
    extractDeclaredFromConfig,
    extractDeclaredFromDocs,
  },
};
