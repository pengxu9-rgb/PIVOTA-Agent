// The private window grants no access. Callers must separately verify the
// authenticated search tester. Ranking must recheck at response time.
import { createHash } from "node:crypto";

function singleton(raw) {
  if (typeof raw !== "string" || raw.length > 512) return null;
  try {
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length !== 1 || !Array.isArray(rows[0]) || rows[0].length !== 4) return null;
    const [key, issued, expires, allowed] = rows[0];
    if (allowed !== true || typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key) ||
        !Number.isSafeInteger(issued) || issued < 0 || !Number.isSafeInteger(expires) ||
        expires <= issued || expires - issued > 7 * 86400) return null;
    // Match the backend's integer-only contract. JSON.parse alone would
    // admit integral decimal or exponent forms and rounded fractions.
    if (raw.replace(/[ \t\n\r]/g, "") !== JSON.stringify(rows)) return null;
    return rows[0];
  } catch { return null; }
}

function approval(env, nowMs) {
  if (!Number.isFinite(nowMs)) return null;
  const scope = singleton(env.SHOPIFY_HOSTED_TRIAL_SCOPE_JSON);
  if (!scope) return null;
  const [digest, issued, expires] = scope;
  if (nowMs / 1000 < issued || nowMs / 1000 >= expires) return null;
  const grant = singleton(env.MCP_CATALOG_TESTERS_JSON);
  if (!grant || grant[1] !== issued || grant[2] !== expires) return null;
  const expected = createHash("sha256").update(JSON.stringify([
    "shopify-hosted-scope-v1", grant[0], issued, expires,
  ])).digest("hex");
  return expected === digest ? digest : null;
}

// A preview can decline the optional cart even when ranking is disabled.
export function originalHostedScope(env, nowMs) {
  return approval(env, nowMs) !== null;
}

// Keep only a request-local predicate. Swapping both settings to another
// valid pair during the request must not authorize the in-flight result.
export function beginHostedRank(envOf, now) {
  const current = () => {
    const env = envOf();
    return env.SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK === "1" ? approval(env, now()) : null;
  };
  const original = current();
  return original ? () => current() === original : null;
}
