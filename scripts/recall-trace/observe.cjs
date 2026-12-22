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
  return {
    refused: { writes: 0, network: 0, hosts: {} },
    start(product) { current = { is: target(product), steps: [] }; },
    stop() { const steps = current?.steps || []; current = null; return steps; },
    active: () => Boolean(current),
    add(step, rows, extra = {}) {
      if (!current) return;
      current.steps.push({ step, rows: Array.isArray(rows) ? rows.length : null,
        position: positionIn(rows, current.is), ...extra });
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

// Reads only. A data change inside WITH counts as a write.
function isRead(sql) {
  const text = String(sql).replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:[^']|'')*'/g, "''").trim();
  return /^(?:select|with|show|set|reset|begin|commit|rollback|discard)\b/i.test(text) &&
    !/\b(?:insert\s+into|delete\s+from|merge\s+into|truncate|copy|alter|create|drop|grant|nextval|setval)\b/i.test(text) &&
    !/\bupdate\s+(?:only\s+)?[\w."]+\s+(?:as\s+\w+\s+|\w+\s+)?set\b/i.test(text) &&
    !/\bfor\s+(?:no\s+key\s+)?update\b/i.test(text) && !/;\s*\S/.test(text) &&
    !/^(?:set|begin)\b[\s\S]*read\s+write/i.test(text) && !/^(?:set|reset)\b[\s\S]*read_only/i.test(text);
}

function watchDatabase(pg, observer) {
  const real = pg.Client.prototype.query, primed = new WeakSet();
  pg.Client.prototype.query = function (config, values, callback) {
    const sql = typeof config === 'string' ? config : config?.text;
    if (typeof sql !== 'string' || typeof config?.submit === 'function') {
      observer.refused.writes++;
      throw new Error('recall trace: only plain statements are allowed');
    }
    // The server refuses writes too, should one get past isRead.
    if (!primed.has(this)) { primed.add(this); real.call(this, 'SET default_transaction_read_only = on').catch(() => {}); }
    const params = typeof values === 'function' ? undefined : values ?? config.values;
    const done = [callback, values].find(f => typeof f === 'function') || config.callback;
    if (!isRead(sql)) {
      observer.refused.writes++;
      const empty = { rows: [], rowCount: 0, fields: [], command: '' };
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
  return () => { pg.Client.prototype.query = real; };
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

// One gate for every outgoing connection, whichever client opens it.
function fenceNetwork(observer, allowed) {
  const real = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof first === 'object' ? first?.path ? null : first?.host || 'localhost'
      : typeof first === 'number' || /^\d+$/.test(first) ? typeof args[1] === 'string' ? args[1] : 'localhost' : null;
    if (host !== null && !allowed().has(String(host).toLowerCase())) {
      observer.refused.network++;
      observer.refused.hosts[host] = (observer.refused.hosts[host] || 0) + 1;
      process.nextTick(() => this.destroy(Object.assign(new Error('recall trace: host not allowed'), { code: 'ECONNREFUSED' })));
      return this;
    }
    return real.apply(this, args);
  };
  return () => { net.Socket.prototype.connect = real; };
}

module.exports = { createObserver, fenceNetwork, isRead, pageOf, positionIn, sourceOf, target, watchDatabase, watchHttp, watchPolicy };
