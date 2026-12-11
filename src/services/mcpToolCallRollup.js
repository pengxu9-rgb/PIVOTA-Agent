'use strict';

/*
 * mcpToolCallRollup.js — a durable hourly count of MCP partner-door tool calls, for the staff Rails page.
 *
 * WHY. The only record of an MCP tools/call is the `mcp tools/call complete` log line (src/server.js,
 * logMcpToolCallOnFinish), and logs are not a durable store: the page needs the last 24 hours of calls in
 * total and per partner, distinct partners, errors, the slowest tool's p95 latency and failures by reason.
 * The same constraint that produced services/auroraSurfaceAuthRollup.js applies, so this copies its shape:
 * a small rollup in `commerce_kv`, merged server-side, which the backend reads straight from the shared
 * Postgres. There is deliberately NO read route here.
 *
 * SHAPE (a contract: the backend reads it as written). One row per UTC HOUR:
 *
 *     ns = 'mcp_tool_call_rollup'
 *     k  = '2026-12-11T07'                     the UTC hour, 'YYYY-MM-DDTHH'
 *     v  = { schema: 1, total, synthetic, buckets: { "<key>": n }, first_seen, last_seen }
 *
 * `total` counts every NON-synthetic call; `synthetic` counts our own eval client's calls (the log line's
 * `synthetic: true`), which add nothing to `buckets`. Two key families share the ONE flat bucket map, so
 * the single-level jsonb merge below works unchanged:
 *
 *     c|<tool>|<door>|<outcome>|<error_code>|<caller>    call counts
 *     l|<tool>|<edge>                                    latency histogram per tool (le_<ms> | inf)
 *
 * FLAG. MCP_TOOL_CALL_ROLLUP_ENABLED must be exactly 'true' to count or to start the flush timer; anything
 * else makes record() a no-op and nothing touches the database. Turning it on in prod is its own decision.
 *
 * INSTRUMENTATION MUST NEVER BREAK A REQUEST. record() is synchronous, in-memory only, and swallows every
 * error. A timer flushes to Postgres; every failure is swallowed after a throttled warn and the delta is
 * put back for the next flush. The same known gap as the aurora rollup applies: up to one flush interval of
 * counts is lost on a process exit (see that file for why no SIGTERM handler is added).
 */

const DEFAULT_NS = 'mcp_tool_call_rollup';
const DEFAULT_FLUSH_MS = 15_000;
const FLAG = 'MCP_TOOL_CALL_ROLLUP_ENABLED';
const SCHEMA_VERSION = 1;

// Per process and per UTC hour, the number of distinct callers that get their own bucket key.
const MAX_CALLERS_PER_HOUR = 200;
const MAX_AGENT_CALLERS_PER_HOUR = 1000;
const OVERFLOW_CALLER = 'overflow';
const OVERFLOW_AGENT_CALLER = 'overflow_agent';
// The tiers mcpCallerTier (src/observability/mcpToolCallOutcome.js) can return, plus callerLabel's fallback.
// A fixed set, so these callers need no cap; any other tier: value still counts against the 200.
const KNOWN_TIER_CALLERS = new Set(
  ['public', 'unauthenticated', 'first_party', 'authenticated', 'unknown'].map((t) => `tier:${t}`),
);
const PRUNE_AFTER_DAYS = 40;

// The doors that call logMcpToolCallOnFinish (src/server.js): the public read tier, the commerce door's
// default label, the branded-host commerce door, /mcp, and /ucp/mcp. Anything else is 'other'.
const KNOWN_DOORS = Object.freeze(['public_mcp', 'commerce_mcp', 'host_commerce_mcp', 'mcp', 'ucp_mcp']);
const KNOWN_DOOR_SET = new Set(KNOWN_DOORS);

// The recorder's outcomes (src/observability/mcpToolCallOutcome.js). Anything else is 'unknown'.
const KNOWN_OUTCOMES = Object.freeze(['ok', 'tool_error', 'rpc_error', 'internal_error', 'refused', 'shed', 'unknown']);
const KNOWN_OUTCOME_SET = new Set(KNOWN_OUTCOMES);

const ERROR_CODE = /^[A-Z0-9_]{1,48}$/;
const LATENCY_EDGES_MS = Object.freeze([25, 50, 100, 200, 400, 800, 1600, 3200, 6400, 12800, 25600]);

function isEnabled(env = process.env) {
  return env[FLAG] === 'true';
}

/** 'YYYY-MM-DDTHH', the UTC hour of `ms`. */
function utcHour(ms) {
  return new Date(ms).toISOString().slice(0, 13);
}

// '|' separates key components, so it never appears inside one.
function part(value, max) {
  return String(value).replace(/\|/g, '').slice(0, max);
}

function doorLabel(door) {
  return typeof door === 'string' && KNOWN_DOOR_SET.has(door) ? door : 'other';
}

function outcomeLabel(outcome) {
  return typeof outcome === 'string' && KNOWN_OUTCOME_SET.has(outcome) ? outcome : 'unknown';
}

function errorCodeLabel(code) {
  if (code === null || code === undefined || code === '') return '-';
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : 'OTHER';
}

function toolLabel(tool) {
  const t = typeof tool === 'string' ? part(tool, 64) : '';
  return t || 'other';
}

/**
 * The caller as the log line names it: its agent, else its OAuth client, else its tier. Uncapped.
 * @param {{ caller_agent_id?: unknown, caller_oauth_client_id?: unknown, tier?: unknown }} [fields]
 */
function callerLabel(fields = {}) {
  const { caller_agent_id: agentId, caller_oauth_client_id: clientId, tier } = fields || {};
  const agent = typeof agentId === 'string' ? part(agentId, 256) : '';
  if (agent) return `agent:${agent}`;
  const client = typeof clientId === 'string' ? part(clientId, 256) : '';
  if (client) return `oauth:${client}`;
  const t = typeof tier === 'string' ? part(tier, 32) : '';
  return `tier:${t || 'unknown'}`;
}

/** 'le_<n>' for the first edge with latency <= n, else 'inf'; null when latency is not a number. */
function latencyEdge(latencyMs) {
  const ms = Number(latencyMs);
  if (latencyMs === null || latencyMs === undefined || latencyMs === '' || !Number.isFinite(ms)) return null;
  for (const edge of LATENCY_EDGES_MS) if (ms <= edge) return `le_${edge}`;
  return 'inf';
}

function callBucketKey({ tool, door, outcome, errorCode, caller }) {
  return `c|${toolLabel(tool)}|${doorLabel(door)}|${outcomeLabel(outcome)}|${errorCodeLabel(errorCode)}|${caller}`;
}

function latencyBucketKey(tool, edge) {
  return `l|${toolLabel(tool)}|${edge}`;
}

/*
 * THE CALLER CAP BOUNDS THE DATABASE ROW, not just memory, and that is why the set is NOT cleared on flush.
 *
 * Agent ids are real agents, but an OAuth client id may be creatable by anyone (dynamic client
 * registration), so a caller can mint a fresh `oauth:<id>` per call. The in-memory bucket map is cleared on
 * every flush, so a cap on IT would bound only one 15-second window: each window would admit a new batch of
 * ids, and every batch would accumulate in the same hour's jsonb row (the aurora rollup measured exactly
 * this growth on real PG: 60,000 keys, a 287KB row and 237ms merges after 120 windows, linear). The
 * distinct-caller Set here lives for the whole UTC hour, and the hour IS the row: once 200 callers have a
 * key in this process's hour, every new caller is counted under 'overflow'. Each process admits at most
 * 200 distinct callers into a row, so a row holds at most (instances x 200) + 1 callers, and its c| keys
 * are at most that x tools x doors x outcomes x error codes (tools come from the registered tool lists,
 * doors and outcomes are fixed sets, error codes are the doors' own codes, cut to 48 characters). The l|
 * keys are tools x 12. Rows older than 40 days are pruned, so the table is bounded too.
 *
 * `total` still counts every call: the cap changes only which key a call lands under, never whether it is
 * counted.
 *
 * TWO CAPS, so throwaway callers cannot push a real one out. `agent:` callers are agents with an API key we
 * issued; `oauth:` and `tier:` callers may be minted by anyone. Each class has its own hourly set: 200
 * `oauth:`/`tier:` callers (then 'overflow'), 1000 `agent:` callers (then 'overflow_agent'). A burst of
 * dynamically registered OAuth clients fills only its own cap, and a verified agent is still counted under
 * its own key. Both overflow labels are "over the caller cap", never "no key" (the backend reports them
 * apart). The known `tier:` callers (no key: public, unauthenticated, first_party, authenticated, unknown)
 * are a fixed set of five and take no cap, so an OAuth burst never moves a no-key call into 'overflow'.
 */

/**
 * @param {object}   [deps]
 * @param {Function} [deps.now]        clock override for tests
 * @param {Function} [deps.query]      async (sql, params) => { rows }; absent = count in memory only
 * @param {Function} [deps.enabled]    () => boolean; defaults to MCP_TOOL_CALL_ROLLUP_ENABLED === 'true'
 * @param {object}   [deps.logger]
 * @param {string}   [deps.ns]         commerce_kv namespace (default 'mcp_tool_call_rollup')
 * @param {number}   [deps.maxCallers] distinct oauth:/tier: callers per process per hour (default 200)
 * @param {number}   [deps.maxAgentCallers] distinct agent: callers per process per hour (default 1000)
 */
function createMcpToolCallRollup(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const enabled = typeof deps.enabled === 'function' ? deps.enabled : () => isEnabled();
  const logger = deps.logger || { warn() {}, info() {} };
  const ns = deps.ns || DEFAULT_NS;
  const maxCallers = Number.isInteger(deps.maxCallers) && deps.maxCallers > 0 ? deps.maxCallers : MAX_CALLERS_PER_HOUR;
  const maxAgentCallers = Number.isInteger(deps.maxAgentCallers) && deps.maxAgentCallers > 0
    ? deps.maxAgentCallers : MAX_AGENT_CALLERS_PER_HOUR;

  // hour -> { total, synthetic, buckets: Map, firstSeen, lastSeen }; cleared by flush.
  const pending = new Map();
  // hour -> { agent: Set, other: Set } of callers that have a key this hour; NOT cleared by flush (see above).
  const callersByHour = new Map();
  let timer = null;
  let flushing = null;
  let consecutiveFailures = 0;
  let lastPruneHour = null;
  let consecutivePruneFailures = 0;

  function hourState(hour) {
    let st = pending.get(hour);
    if (!st) {
      st = { total: 0, synthetic: 0, buckets: new Map(), firstSeen: null, lastSeen: null };
      pending.set(hour, st);
    }
    return st;
  }

  function admitCaller(hour, caller) {
    let sets = callersByHour.get(hour);
    if (!sets) {
      // record() only ever writes the current hour, so an earlier hour's sets can never be needed again.
      callersByHour.clear();
      sets = { agent: new Set(), other: new Set() };
      callersByHour.set(hour, sets);
    }
    if (KNOWN_TIER_CALLERS.has(caller)) return caller;
    const isAgent = caller.startsWith('agent:');
    const seen = isAgent ? sets.agent : sets.other;
    if (seen.has(caller)) return caller;
    if (seen.size >= (isAgent ? maxAgentCallers : maxCallers)) return isAgent ? OVERFLOW_AGENT_CALLER : OVERFLOW_CALLER;
    seen.add(caller);
    return caller;
  }

  function bump(map, key) {
    map.set(key, (map.get(key) || 0) + 1);
  }

  /**
   * Count one finished tools/call, from the fields its completion log line carries (door, tool, tier,
   * latency_ms, outcome, error_code, caller_agent_id, caller_oauth_client_id, synthetic). Synchronous,
   * in-memory, never throws, and a no-op unless the flag is on AND there is a database to flush to: with no
   * query there would be no flush, and the hour state would only ever grow.
   */
  function record(fields) {
    try {
      if (!deps.query || !enabled()) return;
      const f = fields && typeof fields === 'object' ? fields : {};
      const t = now();
      const hour = utcHour(t);
      const st = hourState(hour);
      const iso = new Date(t).toISOString();
      if (!st.firstSeen) st.firstSeen = iso;
      st.lastSeen = iso;

      if (f.synthetic === true) {
        st.synthetic += 1;
        return;
      }
      st.total += 1;

      const caller = admitCaller(hour, callerLabel(f));
      bump(st.buckets, callBucketKey({
        tool: f.tool, door: f.door, outcome: f.outcome, errorCode: f.error_code, caller,
      }));
      const edge = latencyEdge(f.latency_ms);
      if (edge) bump(st.buckets, latencyBucketKey(f.tool, edge));
    } catch {
      /* a counter must never break a request */
    }
  }

  function toRow(st) {
    return {
      schema: SCHEMA_VERSION,
      total: st.total,
      synthetic: st.synthetic,
      buckets: Object.fromEntries(st.buckets),
      first_seen: st.firstSeen,
      last_seen: st.lastSeen,
    };
  }

  function snapshot() {
    const out = {};
    for (const [hour, st] of pending) out[hour] = toRow(st);
    return out;
  }

  async function prune() {
    const hour = utcHour(now());
    if (lastPruneHour === hour) return;
    // Set BEFORE the await: at most one attempt per hour per process, failed or not.
    lastPruneHour = hour;
    const cutoff = utcHour(now() - PRUNE_AFTER_DAYS * 24 * 3600 * 1000);
    try {
      // COLLATE "C": a byte comparison of 'YYYY-MM-DDTHH', whatever the database's default collation.
      await deps.query(
        'DELETE FROM commerce_kv WHERE ns = $1 AND k COLLATE "C" < $2',
        [ns, cutoff],
      );
      consecutivePruneFailures = 0;
    } catch (err) {
      consecutivePruneFailures += 1;
      if (consecutivePruneFailures <= 3 || consecutivePruneFailures % 24 === 0) {
        logger.warn(
          { err: err?.message || String(err), consecutive_failures: consecutivePruneFailures },
          'mcp tool call rollup prune failed',
        );
      }
    }
  }

  /**
   * Merge the in-memory deltas into Postgres and clear them. The merge happens server-side (jsonb), so
   * concurrent instances add up rather than clobbering each other.
   */
  async function flush() {
    if (!deps.query || !enabled()) return { flushed: 0, skipped: pending.size };
    let flushed = 0;
    for (const hour of [...pending.keys()]) {
      const st = pending.get(hour);
      if (!st || (st.total === 0 && st.synthetic === 0)) { pending.delete(hour); continue; }
      // Take the delta out FIRST, so counts recorded during the await are neither lost nor double-counted.
      pending.delete(hour);
      const delta = toRow(st);
      try {
        await deps.query(
          `INSERT INTO commerce_kv (ns, k, v)
           VALUES ($1, $2, $3::jsonb)
           ON CONFLICT (ns, k) DO UPDATE SET v = jsonb_build_object(
             'schema',     ${SCHEMA_VERSION},
             'total',      COALESCE((commerce_kv.v->>'total')::bigint, 0) + COALESCE(($3::jsonb->>'total')::bigint, 0),
             'synthetic',  COALESCE((commerce_kv.v->>'synthetic')::bigint, 0) + COALESCE(($3::jsonb->>'synthetic')::bigint, 0),
             'buckets',    COALESCE(commerce_kv.v->'buckets', '{}'::jsonb) || (
                             SELECT COALESCE(jsonb_object_agg(kk, COALESCE((commerce_kv.v->'buckets'->>kk)::bigint, 0) + vv::bigint), '{}'::jsonb)
                             FROM jsonb_each_text($3::jsonb->'buckets') AS t(kk, vv)
                           ),
             'first_seen', LEAST(COALESCE(commerce_kv.v->>'first_seen', $3::jsonb->>'first_seen'), $3::jsonb->>'first_seen'),
             'last_seen',  GREATEST(COALESCE(commerce_kv.v->>'last_seen', $3::jsonb->>'last_seen'), $3::jsonb->>'last_seen')
           )`,
          [ns, hour, JSON.stringify(delta)],
        );
        flushed += 1;
        consecutiveFailures = 0;
      } catch (err) {
        // Put the delta back so the next flush retries it rather than dropping the counts.
        const back = hourState(hour);
        back.total += delta.total;
        back.synthetic += delta.synthetic;
        for (const [k, v] of Object.entries(delta.buckets)) back.buckets.set(k, (back.buckets.get(k) || 0) + v);
        back.firstSeen = back.firstSeen && back.firstSeen < delta.first_seen ? back.firstSeen : delta.first_seen;
        back.lastSeen = back.lastSeen && back.lastSeen > delta.last_seen ? back.lastSeen : delta.last_seen;
        consecutiveFailures += 1;
        // First three, then every 40th (~10 minutes at the default interval).
        if (consecutiveFailures <= 3 || consecutiveFailures % 40 === 0) {
          logger.warn(
            { err: err?.message || String(err), hour, consecutive_failures: consecutiveFailures },
            'mcp tool call rollup flush failed',
          );
        }
      }
    }
    await prune();
    return { flushed };
  }

  /** One timer tick: a flush, unless the last one is still running (a slow database must not stack flushes on the
   * shared pool; the skipped tick's counts stay pending and go with the next one). */
  function tick() {
    if (flushing) return flushing;
    flushing = flush().catch(() => {}).finally(() => { flushing = null; });
    return flushing;
  }

  function start(intervalMs = DEFAULT_FLUSH_MS) {
    if (timer || !deps.query || !enabled()) return;
    timer = setInterval(() => { tick(); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref(); // never hold the process open
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { record, flush, tick, snapshot, start, stop };
}

// The process's rollup, set by the wiring in src/server.js. The completion handler reads it through
// recordMcpToolCall, so a call before the wiring runs (or with no wiring at all) is a no-op, never a
// temporal-dead-zone ReferenceError.
let active = null;

function setActiveMcpToolCallRollup(rollup) {
  active = rollup || null;
}

function activeMcpToolCallRollup() {
  return active;
}

/** Never throws. */
function recordMcpToolCall(fields) {
  try {
    if (active) active.record(fields);
  } catch {
    /* never into the request */
  }
}

module.exports = {
  createMcpToolCallRollup,
  setActiveMcpToolCallRollup,
  activeMcpToolCallRollup,
  recordMcpToolCall,
  isEnabled,
  utcHour,
  callerLabel,
  callBucketKey,
  latencyBucketKey,
  latencyEdge,
  errorCodeLabel,
  DEFAULT_NS,
  FLAG,
  KNOWN_DOORS,
  KNOWN_OUTCOMES,
  LATENCY_EDGES_MS,
  MAX_CALLERS_PER_HOUR,
  MAX_AGENT_CALLERS_PER_HOUR,
  OVERFLOW_AGENT_CALLER,
  KNOWN_TIER_CALLERS,
  OVERFLOW_CALLER,
  PRUNE_AFTER_DAYS,
};
