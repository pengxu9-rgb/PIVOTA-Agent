'use strict';

// Watches one known product through the real search, without changing the
// search code. Each hook records a step: did the product appear, and where.
// Install before loading src/server, which copies these functions on load.
const net = require('node:net');

const ID_FIELDS = ['id', 'product_id', 'external_product_id', 'external_seed_id', 'external_seed_product_id',
  'platform_product_id', 'source_product_id', 'pivota_signature_id', 'signature_id', 'product_key',
  'catalog_product_key', 'attached_product_key', 'content_key', 'canonical_id'];
const URL_FIELDS = ['canonical_url', 'destination_url', 'url', 'product_url', 'pivota_url', 'pivota_canonical_url'];

// The page, without query, fragment, www or a trailing slash.
function pageOf(value) {
  try {
    const u = new URL(String(value));
    return u.hostname.toLowerCase().replace(/^www\./, '') + u.pathname.replace(/\/+$/, '');
  } catch { return ''; }
}

function target(product) {
  const ids = new Set((product.ids || []).filter(Boolean).map(x => String(x).trim()));
  const pages = new Set((product.urls || []).map(pageOf).filter(x => x.includes('/')));
  if (!ids.size && !pages.size) throw new Error('a known product needs an id or a page address');
  return row => {
    for (const r of [row, row?.product_ref, row?.product]) {
      if (!r || typeof r !== 'object') continue;
      if (ID_FIELDS.some(f => r[f] != null && ids.has(String(r[f]).trim()))) return true;
      if (pages.size && URL_FIELDS.some(f => typeof r[f] === 'string' && pages.has(pageOf(r[f])))) return true;
    }
    return false;
  };
}

const positionIn = (rows, is) => (Array.isArray(rows) ? rows.findIndex(is) + 1 : 0);

function createObserver() {
  let current = null;
  const refused = { writes: 0, counts_read: 0, network: 0, hosts: {} };
  return {
    refused,
    start(product) {
      // A lane that keeps failing stops trying, so an earlier refusal can shape a later search.
      current = { is: target(product), steps: [], guard: { hosts: [], statements: 0, earlier: refused.network > 0 } };
    },
    stop() {
      const { steps = [], guard } = current || {};
      current = null;
      return { steps, guard: guard && (guard.hosts.length || guard.statements || guard.earlier) ? guard : null };
    },
    active: () => Boolean(current),
    add(step, rows, extra = {}) {
      if (!current) return;
      current.steps.push({ step, rows: Array.isArray(rows) ? rows.length : null,
        position: positionIn(rows, current.is), ...extra });
    },
    refuseHost(address) {
      refused.network++;
      refused.hosts[address] = (refused.hosts[address] || 0) + 1;
      if (current && !current.guard.hosts.includes(address)) current.guard.hosts.push(address);
    },
    // Something took the row count of a refused write for an answer.
    readCount() {
      refused.counts_read++;
      if (current) current.guard.statements++;
    },
    // A plain write returns no rows, so search loses nothing by it. Anything else might have.
    refuseStatement(sql) {
      refused.writes++;
      if (current && (!/^\s*(?:insert|update|delete)\b/i.test(sql) || /\breturning\b/i.test(sql))) current.guard.statements++;
    },
  };
}

// Search reads these tables to find candidates. Later reads of the same row
// by id can only follow a hit, so they cannot turn a miss into a hit.
const SOURCES = { external_product_seeds: 'listings', products_cache: 'connected', catalog_products: 'catalog' };

// The table a statement lists rows from: the outermost FROM that names one.
// The others sit in subqueries that only look something up.
function sourceOf(sql) {
  let best = null, depth = 0, at = 0;
  for (const m of sql.matchAll(/\bfrom\s+(?:public\.)?(external_product_seeds|products_cache|catalog_products)\b/gi)) {
    for (; at < m.index; at++) depth += sql[at] === '(' ? 1 : sql[at] === ')' ? -1 : 0;
    if (!best || depth < best.depth) best = { depth, name: SOURCES[m[1].toLowerCase()] };
  }
  return best?.name;
}

// Reads only. A data change inside WITH counts as a write. The only settings a
// statement may change are timeouts, so nothing can lift the read-only mode.
const TIMEOUT = '(?:statement_timeout|lock_timeout|idle_in_transaction_session_timeout)';
const SESSION = new RegExp(`^(?:show\\s|commit\\b|rollback\\b|(?:begin|start\\s+transaction)\\b(?![\\s\\S]*\\bwrite\\b)|reset\\s+${TIMEOUT}\\s*;?$|set\\s+(?:local\\s+|session\\s+)?${TIMEOUT}\\s*(?:=|to\\b))`, 'i');
const QUOTED = /(?<![\w$])e'(?:\\[\s\S]|''|[^'\\])*'|'(?:[^']|'')*'|(?<![\w$])\$([a-z_]\w*)?\$[\s\S]*?\$\1\$|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//gi;
function isRead(sql) {
  // One pass over strings, quoted names and comments, so none of them can hide in another.
  const text = String(sql).replace(QUOTED, m => (m[0] === '"' ? m : /^(?:--|\/\*)/.test(m) ? ' ' : ' 0 ')).trim();
  // Whatever is still open was not read right: refuse it rather than guess.
  if (/'|\/\*|\*\/|\$\D*\$/.test(text.replace(/"(?:[^"]|"")*"/g, 'x'))) return false;
  if (/;\s*\S/.test(text)) return false;
  // A name spelled in escapes, U&"n\0065xtval", would not be recognised below.
  if (/\bu&"/i.test(text)) return false;
  if (!/^(?:select|with)\b/i.test(text)) return SESSION.test(text);
  return !/\b(?:into|delete\s+from|truncate|copy|alter|create|drop|grant)\b/i.test(text) &&
    !/\b(?:nextval|setval|set_config|pg_notify|pg_(?:try_)?advisory\w*|pg_(?:cancel|terminate)_backend|dblink\w*|lo_\w+)\b/i.test(text) &&
    !/\bupdate\s+(?:only\s+)?[\w."]+\s+(?:as\s+\w+\s+|\w+\s+)?set\b/i.test(text) &&
    !/\bfor\s+(?:no\s+key\s+update|update|key\s+share|share)\b/i.test(text);
}

// True when this role, or any role it may switch to, could change data here or
// run a program on the server. TEMP that every role has by default is not
// counted. The backend script asks the same.
const CAN_WRITE = `SELECT EXISTS (
  SELECT 1 FROM pg_roles r
  WHERE pg_has_role(r.oid, 'MEMBER') AND (
    r.rolsuper OR r.rolname IN ('pg_execute_server_program', 'pg_write_server_files')
    OR NOT pg_is_in_recovery() AND (
      r.rolcreaterole
      OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema' AND (c.relowner = r.oid OR CASE
                   WHEN c.relkind = 'S' THEN has_sequence_privilege(r.oid, c.oid, 'USAGE, UPDATE')
                   WHEN c.relkind IN ('r', 'p', 'v', 'f') THEN has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')
                     OR has_any_column_privilege(r.oid, c.oid, 'INSERT, UPDATE')
                   ELSE FALSE END))
      OR EXISTS (SELECT 1 FROM pg_namespace n WHERE left(n.nspname, 3) <> 'pg_' AND has_schema_privilege(r.oid, n.oid, 'CREATE'))
      OR has_database_privilege(r.oid, current_database(), 'CREATE')
      OR EXISTS (SELECT 1 FROM pg_database d, aclexplode(d.datacl) a
                 WHERE d.datname = current_database() AND a.grantee = r.oid AND a.privilege_type = 'TEMPORARY')))) AS can_write`;

async function requireReadOnly(query) {
  if ((await query('SHOW default_transaction_read_only')).rows[0]?.default_transaction_read_only !== 'on') {
    throw new Error('the database session is not read-only');
  }
  if ((await query(CAN_WRITE)).rows[0]?.can_write !== false) throw new Error('the database role can write; use one that can only read');
}

function watchDatabase(pg, observer) {
  const real = pg.Client.prototype.query, connect = pg.Client.prototype.connect;
  // The server refuses writes too, should one get past isRead. Asked for while
  // connecting, so RESET ALL returns to it and it never outlives the connection.
  pg.Client.prototype.connect = function (...args) {
    const how = this.connectionParameters;
    how.options = [how.options, '-c default_transaction_read_only=on'].filter(Boolean).join(' ');
    return connect.apply(this, args);
  };
  pg.Client.prototype.query = function (config, values, callback) {
    const sql = typeof config === 'string' ? config : config?.text;
    if (typeof sql !== 'string' || typeof config?.submit === 'function') {
      observer.refuseStatement('');
      throw new Error('recall trace: only plain statements are allowed');
    }
    const params = typeof values === 'function' ? undefined : values ?? config.values;
    const done = [callback, values].find(f => typeof f === 'function') || config.callback;
    if (!isRead(sql)) {
      observer.refuseStatement(sql);
      const empty = { rows: [], get rowCount() { observer.readCount(); return 0; }, fields: [], command: '' };
      if (done) { process.nextTick(done, null, empty); return undefined; }
      return Promise.resolve(empty);
    }
    const source = observer.active() && sourceOf(sql);
    const started = Date.now();
    const seen = (error, result) => {
      if (source) observer.add('read:' + source, result?.rows || [], { ms: Date.now() - started,
        ...(error ? { error: String(error.code || error.message).slice(0, 60) } : {}), statement: { sql, params } });
    };
    if (done) {
      return real.call(this, { ...(typeof config === 'object' ? config : {}), text: sql, values: params, callback: undefined },
        (error, result) => { seen(error, result); done(error, result); });
    }
    const sent = real.call(this, config, values);
    sent.then(result => seen(null, result), error => seen(error));
    return sent;
  };
  return () => { Object.assign(pg.Client.prototype, { query: real, connect }); };
}

function watchHttp(axios, observer, { backend, self }) {
  const where = config => {
    const url = String(config?.url || '');
    if (self() && url.startsWith(self())) return url.includes('/agent/shop/v1/invoke') ? 'gateway' : null;
    return url.startsWith(backend) && /\/(?:products\/search|shop\/v1\/invoke)(?:$|\?)/.test(url) ? 'backend' : null;
  };
  const body = value => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };
  const note = (response, error) => {
    const config = response?.config || error?.config, step = where(config);
    if (!step) return;
    const data = body(response?.data) || {}, meta = data.metadata || {}, sent = body(config.data);
    observer.add(step, data.products || data.data?.products, {
      status: response?.status ?? null, ...(error ? { error: String(error.code || 'http_error') } : {}),
      source: meta.query_source ?? meta.source ?? null, decision: meta.search_decision?.final_decision ?? null,
      empty_reason: meta.strict_empty_reason ?? null, reason_code: meta.reason_code ?? null,
      ...(meta.search_quality_failure_reasons ? { rejected: meta.search_quality_failure_reasons } : {}),
      total: meta.beauty_mainline_ranked_total_count ?? data.total ?? null,
      ...(step === 'backend' ? { request: { url: new URL(config.url).pathname, body: sent } } : {}),
    });
  };
  // The backend logs every search it answers. This label lets those rows be
  // told apart from real demand; it does not affect the search.
  axios.interceptors.request.use(config => {
    if (where(config) === 'backend' && config.data && typeof config.data === 'object' && !config.url.includes('/invoke')) {
      config.data = { ...config.data, request_context: { ...config.data.request_context, channel: 'recall-trace' } };
    }
    return config;
  });
  axios.interceptors.response.use(
    response => { note(response); return response; },
    error => { note(error?.response, error); return Promise.reject(error); });
}

function watchPolicy(policy, observer) {
  const real = policy.applyFindProductsMultiPolicy;
  policy.applyFindProductsMultiPolicy = args => {
    observer.add('policy_in', args?.response?.products);
    const out = real(args);
    const decision = out?.metadata?.search_decision || {};
    observer.add('policy_out', out?.products, { decision: decision.final_decision ?? null,
      query_class: decision.query_class ?? out?.metadata?.query_class ?? null,
      reasons: (out?.reason_codes || []).slice(0, 12) });
    return out;
  };
}

// Where a connection goes: host:port, or the path of a local socket.
const addressOf = (host, port) => (String(host).startsWith('/') ? String(host)
  : String(host || 'localhost').toLowerCase().replace(/^\[|\]$/g, '') + ':' + Number(port));

// One gate for every outgoing connection, whichever client opens it. The port
// counts: a proxy on this machine would otherwise carry a call anywhere.
function fenceNetwork(observer, allowed) {
  const real = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const to = first && typeof first === 'object' ? first
      : /^\d+$/.test(first) ? { port: first, host: typeof args[1] === 'string' ? args[1] : '' } : { path: String(first) };
    const address = to.path ? String(to.path) : addressOf(to.host, to.port);
    if (!allowed.has(address)) {
      observer.refuseHost(address);
      process.nextTick(() => this.destroy(Object.assign(new Error('recall trace: host not allowed'), { code: 'ECONNREFUSED' })));
      return this;
    }
    return real.apply(this, args);
  };
  return () => { net.Socket.prototype.connect = real; };
}

module.exports = { addressOf, createObserver, fenceNetwork, isRead, pageOf, positionIn, requireReadOnly, sourceOf, target, watchDatabase, watchHttp, watchPolicy };
