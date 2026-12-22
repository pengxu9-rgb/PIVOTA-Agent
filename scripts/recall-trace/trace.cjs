'use strict';

// Recall measurement. Sends each known product's queries through the real
// search doors in this process, and names the stage that lost each miss.
// See docs/recall-measurement.md. Reads only: writes and unlisted hosts are refused.
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const { addressOf, createObserver, fenceNetwork, positionIn, requireReadOnly, target, watchDatabase, watchHttp, watchPolicy } = require('./observe.cjs');
const { STAGES, classify, summarize, verdict } = require('./classify.cjs');

const DOORS = { partner: '/mcp', public: '/public/mcp' };
const sleep = ms => new Promise(done => setTimeout(done, ms));

function parseRuns(text = 'partner:20,partner:5,public:20') {
  return text.split(',').map(part => {
    const [door, size] = part.split(':');
    if (!DOORS[door] || !(Number(size) >= 1 && Number(size) <= 20)) throw new Error('unknown run ' + part);
    return { door, page_size: Number(size) };
  });
}

// Everything else, including every search flag, comes from the caller's
// environment. The report prints the search flags it ran with.
function settings(env) {
  const secret = () => randomBytes(24).toString('hex');
  return { AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', PUBLIC_READ_MCP_ENABLED: '1',
    PUBLIC_READ_MCP_RPM: '100000', PUBLIC_READ_MCP_BURST: '100000', COMMERCE_READ_CACHE_ENABLED: '0',
    // The server logs its queries.
    LOG_LEVEL: 'silent',
    // Rerank only reorders, costs money and sends rows to a model vendor.
    FIND_PRODUCTS_MULTI_LLM_ENABLED: 'false', ADMIN_API_KEY: secret(),
    CONFIRMATION_SECRET: env.CONFIRMATION_SECRET || secret(), PAYMENT_WEBHOOK_SECRET: env.PAYMENT_WEBHOOK_SECRET || secret() };
}

const PROXY = /^(?:npm_config_)?(?:(?:https?|all|no|grpc|wss?|socks5?|ftp)_)?proxy$/i;
const FLAG = /^(?:FPM_|FIND_PRODUCTS|SEARCH_|MCP_GENERAL|MCP_FEDERATED|RECALL_|PIVOT_BEAUTY|CANONICAL_|SHOPPING_|PUBLIC_READ_FIRST|SHOPIFY_GLOBAL_CATALOG)/;
const SECRETISH = /KEY|SECRET|TOKEN|PASSWORD|URL|AGENT_IDS|HOSTS/;

async function boot(env = process.env) {
  if (!env.PIVOTA_API_BASE) throw new Error('PIVOTA_API_BASE is required');
  // A proxy would answer for hosts the gate never sees. The gate refuses one
  // too; clearing the settings lets the backend be reached directly.
  for (const name of Object.keys(env)) if (PROXY.test(name)) delete env[name];
  Object.assign(env, settings(env));
  const observer = createObserver(), undo = [];
  const pg = require('pg'), backend = new URL(env.PIVOTA_API_BASE);
  const allowed = new Set([addressOf(backend.hostname, backend.port || (backend.protocol === 'https:' ? 443 : 80))]);
  if (env.DATABASE_URL) {
    const { host, port } = new pg.Client({ connectionString: env.DATABASE_URL });
    allowed.add(addressOf(host.startsWith('/') ? `${host}/.s.PGSQL.${port}` : host, port));
  }
  undo.push(fenceNetwork(observer, allowed), watchDatabase(pg, observer));
  const query = env.DATABASE_URL ? require('../../src/db').query : null;
  if (query) try { await requireReadOnly(query); } catch (error) { for (const f of undo) f(); throw error; }
  watchPolicy(require('../../src/findProductsMulti/policy'), observer);
  watchHttp(require('axios'), observer, { backend: env.PIVOTA_API_BASE.replace(/\/+$/, ''), self: () => env.SELF_INVOKE_BASE });
  const app = require('../../src/server');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  env.SELF_INVOKE_BASE = 'http://127.0.0.1:' + server.address().port;
  allowed.add(addressOf('127.0.0.1', server.address().port));
  return { observer, base: env.SELF_INVOKE_BASE, adminKey: env.ADMIN_API_KEY, agentKey: env.RECALL_TRACE_AGENT_KEY,
    query,
    async close() { server.close(); server.closeAllConnections(); for (const f of undo) f(); } };
}

async function ask(ctx, door, query, page_size, market) {
  const response = await fetch(ctx.base + DOORS[door], { method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(door === 'partner' && ctx.agentKey ? { 'x-api-key': ctx.agentKey } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: { query, market, page_size } } }) });
  ctx.commit ||= response.headers.get('x-service-commit');
  const text = await response.text();
  const body = JSON.parse(text.startsWith('{') ? text : text.split('\n').filter(l => l.startsWith('data:')).pop().slice(5));
  if (body.error) return { error: String(body.error.data?.code || body.error.code || body.error) };
  let page = body.result?.structuredContent;
  if (!page) try { page = JSON.parse(body.result.content[0].text); } catch { page = {}; }
  if (body.result?.isError) return { error: String(page.error?.code || page.code || page.error || 'tool_error').slice(0, 60) };
  return { products: Array.isArray(page.products) ? page.products : [], note: page.empty_reason || page.note || null };
}

// Runs the same recall statement with a deeper cut and asks where the product
// sits. Only a cut passed as its own parameter can be raised; any other read
// stays unchecked, and then "does not match" is not claimed.
const DEEP = 5000, KEYS = { listings: 'external_product_id', catalog: 'product_key', connected: 'platform_product_id' };
function deeper({ sql, params }, column) {
  const cuts = [...new Set([...sql.matchAll(/\blimit\s+\$(\d+)/gi)].map(m => Number(m[1])))];
  const uses = (n, before = '') => (sql.match(new RegExp(before + '\\$' + n + '(?!\\d)', 'gi')) || []).length;
  if (!cuts.length || !cuts.every(n => uses(n) === uses(n, '\\blimit\\s+'))) return null;
  return { sql: `SELECT min(q.pos)::int AS pos FROM (SELECT row_number() OVER () AS pos, s.${column} AS key
    FROM (${sql.trim().replace(/;$/, '')}) s) q WHERE q.key::text = ANY($${params.length + 1}::text[])`,
  params: params.map((value, i) => (cuts.includes(i + 1) ? DEEP : value)) };
}

async function probe(ctx, steps, product) {
  const reads = [];
  for (const { step, rows, error, statement } of steps) {
    if (!step.startsWith('read:') || error || !statement) continue;
    const from = step.slice(5), read = { from, rows, position: null };
    reads.push(read);
    const deep = statement.params && deeper(statement, KEYS[from]);
    try { if (deep) read.position = (await ctx.query(deep.sql, [...deep.params, product.ids])).rows[0]?.pos || 0; }
    catch (error) { read.error = String(error.code || error.message).slice(0, 60); }
  }
  const hits = reads.filter(r => r.position > 0).map(r => r.position);
  return { checked: reads.length > 0 && reads.every(r => r.position !== null), position: hits.length ? Math.min(...hits) : 0, reads };
}

// The server's own per-product check. It names a rejection only when asked by
// the id the row is served under, so a vaguer answer keeps looking.
async function diagnose(ctx, query, product, market) {
  let vague = null;
  for (const id of product.ids) {
    const r = await fetch(`${ctx.base}/api/admin/find-products-prompt-test?${new URLSearchParams({ q: query, product_id: id, market, limit: '20' })}`,
      { headers: { 'x-admin-key': ctx.adminKey }, signal: AbortSignal.timeout(60000) }).catch(() => null);
    const body = r?.ok ? await r.json() : null;
    if (!body?.ok || ['unknown', 'not_recalled'].includes(body.diagnosis)) continue;
    const found = { verdict: body.diagnosis, reasons: body.inspect?.rejection_reasons || null, rank: body.inspect?.display_rank ?? null };
    if (found.verdict !== 'recalled_not_served') return found;
    vague = found;
  }
  return vague;
}

async function traceOne(ctx, product, kind, run, { market = 'US', deep = true } = {}) {
  const query = product.queries[kind], started = Date.now();
  ctx.observer.start(product);
  let answer;
  try { answer = await ask(ctx, run.door, query, run.page_size, market); }
  catch (error) { answer = { error: error.name === 'TimeoutError' ? 'timeout' : String(error.code || error.message).slice(0, 60) }; }
  const { steps, guard } = ctx.observer.stop();
  const ms = Date.now() - started;
  const products = answer.products || [], rank = positionIn(products, target(product));
  const known = { held: product.held, servable: product.servable, steps, final: { rank, returned: products.length, error: answer.error } };
  let stage = classify(known), diagnosis = null, depth = null;
  if (stage === 'lane_filter' && steps.some(s => /beauty/.test(s.source || ''))) {
    stage = classify({ ...known, diagnosis: diagnosis = await diagnose(ctx, query, product, market) });
  }
  if (deep && stage === 'not_recalled' && ctx.query) stage = classify({ ...known, probe: depth = await probe(ctx, steps, product) });
  const sent = steps.map(s => s.request?.body?.query).find(q => q && q !== query);
  return { product: product.id, group: product.group, source: product.source, kind, query, ...(sent ? { reworded: sent } : {}), door: run.door, page_size: run.page_size,
    ...verdict(stage, guard), rank, returned: products.length, ms, ...(answer.error ? { error: answer.error } : {}), ...(guard ? { guard } : {}), ...(diagnosis ? { diagnosis } : {}),
    ...(depth ? { probe: depth } : {}), steps: steps.map(({ statement, ...s }) => s) };
}

async function measure(ctx, products, { runs = parseRuns(), kinds, pause = 250, onRow = () => {}, ...options } = {}) {
  const rows = [];
  // By query kind first, so one product's searches are never back to back.
  for (const run of runs) for (const kind of kinds || ['title', 'brand_type', 'describe']) for (const product of products) {
    if (!product.queries?.[kind]) continue;
    const row = await traceOne(ctx, product, kind, run, options);
    rows.push(row);
    onRow(row);
    if (pause) await sleep(pause);
  }
  return rows;
}

function report(ctx, products, rows, env = process.env) {
  const count = (list, f) => list.reduce((o, x) => ({ ...o, [f(x)]: (o[f(x)] || 0) + 1 }), {});
  const { hosts, ...refused } = ctx.observer.refused;
  return { event: 'recall_trace_summary', gateway_commit: ctx.commit || 'unknown', products: products.length, by_group: count(products, p => p.group), by_source: count(products, p => p.source),
    searches: rows.length, table: summarize(rows), stages: STAGES, refused: { ...refused, hosts: Object.keys(hosts).length }, // names stay in the rows
    flags: Object.fromEntries(Object.entries(env).filter(([k]) => FLAG.test(k)).map(([k, v]) => [k, SECRETISH.test(k) ? '(set)' : v]).sort()) };
}

// Errors reach the screen, so they never quote a product, a query or an answer.
function parseSet(text) {
  return text.split('\n').flatMap((line, i) => {
    if (!line) return [];
    try { return [JSON.parse(line)]; } catch { throw new Error(`line ${i + 1} of the set is not valid JSON`); }
  });
}

// A bad key or address fails every search the same way.
function stopEarly(rows) {
  if (rows.length === 10 && rows.every(r => r.error)) throw new Error('the first 10 searches all failed; the rows file says how');
}

async function main(argv) {
  const { values: o } = require('node:util').parseArgs({ args: argv, options: {
    set: { type: 'string' }, sample: { type: 'string' }, seed: { type: 'string', default: 'recall-1' }, market: { type: 'string', default: 'US' },
    'set-out': { type: 'string' }, runs: { type: 'string' }, kinds: { type: 'string' }, pause: { type: 'string', default: '250' },
    out: { type: 'string' }, shallow: { type: 'boolean', default: false }, 'max-minutes': { type: 'string', default: '60' } } });
  if (!o.set === !o.sample) throw new Error('give --set <file> or --sample <count>');
  if (!o.out) throw new Error('give --out <file>: the rows hold queries, so they are never printed');
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) console[name] = () => {};
  const ctx = await boot();
  try {
    const products = o.set ? parseSet(fs.readFileSync(o.set, 'utf8'))
      : await require('./known-products.cjs').sample(ctx.query, { market: o.market, seed: o.seed, total: Number(o.sample) });
    if (o['set-out']) fs.writeFileSync(o['set-out'], products.map(p => JSON.stringify(p) + '\n').join(''), { mode: 0o600 });
    fs.writeFileSync(o.out, '', { mode: 0o600 });
    const write = line => fs.appendFileSync(o.out, line + '\n');
    const stopAt = Date.now() + Number(o['max-minutes']) * 60000;
    const rows = [], late = new Error('out of time');
    try {
      await measure(ctx, products, { runs: parseRuns(o.runs), kinds: o.kinds?.split(','), pause: Number(o.pause), market: o.market, deep: !o.shallow,
        onRow(row) {
          rows.push(row);
          write(JSON.stringify(row));
          stopEarly(rows);
          if (Date.now() > stopAt) throw late;
        } });
    } catch (error) { if (error !== late) throw error; }
    process.stdout.write('RECALL_SUMMARY ' + JSON.stringify({ ...report(ctx, products, rows), complete: Date.now() <= stopAt }) + '\n');
  } finally { await ctx.close(); }
}

module.exports = { boot, deeper, main, measure, parseRuns, parseSet, probe, report, stopEarly, traceOne };
if (require.main === module) main(process.argv.slice(2)).then(() => process.exit(0), error => { process.stderr.write('RECALL_FAILED ' + error.message + '\n'); process.exit(1); });
