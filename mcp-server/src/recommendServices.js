// Separate native MCP read. A traveler quote never enters the shared merchandise cache.
import { z } from "zod";
import platform from "../../src/config/platform.js";
import issuing from "../../src/attribution/issuingAgentAssertion.js";
import { IdentityRequiredError, UnknownToolError, ToolValidationError } from "./commerceToolSurface.js";

const NAME = "recommend_services";
const ROUTE = "/agent/v2/travel/rides/quotes";
const TIMEOUT_MS = 7000;
const MAX_BYTES = 16 * 1024;
const pickup = "JFK_T4";
const dropoff = "GRAND_CENTRAL_TERMINAL";
const zone = "America/New_York";
const pattern = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}-0[45]:00$";
const tool = {
  name: NAME,
  description: "Compare development quotes for a prebooked airport transfer from JFK Terminal 4 to Grand Central Terminal only. " +
    "Ask for missing trip details. Confirm the New York pickup time, group and bags. " +
    "Never send names, flight numbers, contact or payment details. Do not use for special requirements. " +
    "Explain in the traveler's language that these are test fares with unverified fees. No reservation or purchase.",
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      service_type: { type: "string", enum: ["airport_transfer"] },
      pickup: { type: "string", enum: [pickup] },
      dropoff: { type: "string", enum: [dropoff] },
      pickup_time: { type: "string", pattern, description: "Future New York time with UTC offset, e.g. 2027-05-12T15:00:00-04:00. Ask if ambiguous." },
      passenger_count: { type: "integer", minimum: 1, maximum: 64 },
      luggage_count: { type: "integer", minimum: 0, maximum: 128 },
    },
    required: ["service_type", "pickup", "dropoff", "pickup_time", "passenger_count", "luggage_count"],
  },
};

const seats = z.number().int().min(1).max(64);
const bags = z.number().int().min(0).max(128);
const epoch = z.number().int().positive();
const trip = {
  pickup: z.literal(pickup), dropoff: z.literal(dropoff), passenger_count: seats, luggage_count: bags,
};
const inputs = z.strictObject({
  ...trip, service_type: z.literal("airport_transfer"), pickup_time: z.string().length(25).regex(new RegExp(pattern)),
});
const offer = z.strictObject({
  vehicle_class: z.enum(["Sedan", "Comfort Sedan", "SUV", "MPV-5", "MPV-7", "Van", "Luxury"]),
  passenger_capacity: seats, luggage_capacity: bags, amount_minor: z.number().int().min(1).max(99_999_999_999),
  currency: z.literal("USD"), expires_at: epoch, expiry_source: z.enum(["local_limit", "supplier"]),
  fees_included: z.null(),
});
const responseSchema = z.strictObject({
  ...trip, pickup_time: epoch, source: z.literal("evonet_agenzo"), environment: z.literal("development"),
  quote_only: z.literal(true), checked_at: epoch, quotes: z.array(offer).max(5),
});

function unavailable() {
  return new ToolValidationError("No verified transfer quote is available right now.", "RIDE_UNAVAILABLE");
}

const local = new Intl.DateTimeFormat("en-US", {
  timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function tripOf(args, now) {
  const request = inputs.safeParse(args);
  if (!request.success) throw new ToolValidationError("Provide only the supported route, New York pickup time, passenger count and luggage count.");
  const { pickup_time, passenger_count, luggage_count } = request.data;
  const ms = Date.parse(pickup_time);
  // Round trip the wall clock to catch wrong DST offsets, nonexistent times and normalized invalid dates.
  if (Number.isFinite(ms) && ms > now && ms <= now + 365 * 86400_000) {
    const p = Object.fromEntries(local.formatToParts(ms).map(part => [part.type, part.value]));
    if ([p.year, p.month, p.day].join("-") + "T" + [p.hour, p.minute, p.second].join(":") === pickup_time.slice(0, 19)) {
      return { pickup, dropoff, pickup_time: ms / 1000, passenger_count, luggage_count };
    }
  }
  throw new ToolValidationError("Confirm a valid New York pickup time and UTC offset within the next 365 days.");
}

function recommendations(body, request, started, now) {
  const parsed = responseSchema.safeParse(body);
  if (!parsed.success) throw unavailable();
  const { data } = parsed;
  if (Object.keys(request).some(key => request[key] !== data[key]) ||
      data.checked_at < Math.floor(started / 1000) - 2 || data.checked_at > Math.floor(now / 1000) + 2 ||
      data.pickup_time * 1000 <= now) throw unavailable();

  const valid = data.quotes.filter(q =>
    q.passenger_capacity >= request.passenger_count && q.luggage_capacity >= request.luggage_count &&
    q.expires_at > data.checked_at && q.expires_at * 1000 > now &&
    q.expires_at <= Math.min(request.pickup_time, data.checked_at + 300));
  if (data.quotes.length && !valid.length) throw unavailable();
  valid.sort((a, b) => a.amount_minor - b.amount_minor || b.expires_at - a.expires_at ||
    a.vehicle_class.localeCompare(b.vehicle_class, "en"));
  return {
    // The private source is verified above. Expose only the travel supplier's display label.
    service_type: "airport_transfer", source: "T&L supplier E", environment: data.environment,
    quote_only: true, booking_available: false, pickup_timezone: zone, ...request,
    checked_at: data.checked_at, status: valid.length ? "test_quotes" : "no_matching_quotes",
    guidance: "Development quotes only. Sorted by quoted USD fare in cents for the group. " +
      "Fees are unverified. Expiry is a freshness limit. No vehicle is held. Do not offer booking or payment.",
    recommendations: valid,
  };
}

function validEndpoint(base) {
  try {
    const u = new URL(base);
    return u.protocol === "https:" && u.origin === base;
  } catch { return false; }
}

function pilotEnvironment(env) {
  if (env.GATEWAY_STORED_CATALOG_REHEARSAL === "1" || platform.isProduction(env) ||
      platform.isSandbox(env) || !["development", "test", "staging"].includes(env.PIVOTA_ENV)) return false;
  const projectKeys = ["GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "GCP_PROJECT_ID", "GCP_PROJECT",
    "PROJECT_ID", "PIVOTA_PROJECT_ID", "RAILWAY_PROJECT_ID"];
  if (projectKeys.some(k => env[k] && env[k] !== "pivota-staging")) return false;
  return !platform.isManagedPlatform(env) ||
    (env.PIVOTA_ENV === "staging" && env.GOOGLE_CLOUD_PROJECT === "pivota-staging");
}

function listed(ctx, env) {
  if (env.MERCHPAZ_RIDE_QUOTES_ENABLED !== "1" || !pilotEnvironment(env) ||
      !ctx?.ride_quote_headers || ctx.path !== "/mcp" || ctx.surface !== "mcp" || ctx.auth_mode !== "api_key" ||
      // The backend rechecks the exact active api_keys row even on a warm introspection result.
      !["api_keys", "cache_hit"].includes(ctx.introspect_auth_source) || !ctx.api_key || ctx.auth_degraded || ctx.auth_replayed ||
      ctx.ambiguous_credentials || ctx.dual_credentials || ctx.synthetic || ctx.oauth_client_id || ctx.oauth_issuer) return false;
  const ids = (env.MERCHPAZ_RIDE_QUOTE_AGENT_IDS || "").split(",").map(v => v.trim()).filter(Boolean);
  return ids.every(id => /^agent_[0-9a-f]{8,64}$/.test(id)) && ids.includes(ctx.agent_id) &&
    issuing.issuingSubjectFromInvokeContext(ctx, env)?.kind === "agent";
}

function verified(ctx, session, now) {
  const evidence = session?.identity_diagnostics;
  return session?.identity_source === "x_agent_user_jwt_federated" && session.agent_id === ctx.agent_id &&
    session.user_ref && evidence?.verified === true && evidence.issuer_binding?.agent_id === ctx.agent_id &&
    evidence.issuer_binding.iss && evidence.issuer_binding.iss === session.claims?.iss &&
    Number.isFinite(session.claims?.exp) && session.claims.exp * 1000 > now &&
    typeof ctx.agent_user_jwt === "string" && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(ctx.agent_user_jwt);
}

async function readJson(res) {
  if (res.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(res.headers.get("content-type")) ||
      Number(res.headers.get("content-length")) > MAX_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw unavailable();
  }
  let total = 0;
  const chunks = [];
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_BYTES) throw unavailable();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

// Only the native MCP adapter uses this view. No model argument can name
// a host, supplier, credential, alternate endpoint, or write operation.
export function recommendServicesSurface(surface, {
  env = process.env, invocation, baseUrl, hop, now = Date.now, fetchImpl = globalThis.fetch,
}) {
  const url = baseUrl + ROUTE;
  const active = ctx => validEndpoint(baseUrl) && (!hop.enabled || hop.accepts(url)) && listed(ctx, env);
  return {
    get tools() {
      const tools = surface.tools;
      return active(invocation()) ? [...tools, tool] : tools;
    },
    async callTool(name, ...args) {
      if (name !== NAME) return surface.callTool(name, ...args);
      const ctx = invocation();
      if (!active(ctx)) throw new UnknownToolError(name);
      const [params, session] = args;
      const started = now();
      if (!verified(ctx, session, started)) throw new IdentityRequiredError("A verified traveler session is required.");
      const request = tripOf(params, started);
      const { agent_id, api_key, agent_user_jwt } = ctx;
      const { user_ref, claims: { iss, exp } } = session;
      const controller = new AbortController();
      let timer;
      const allowed = () => {
        const current = invocation();
        return !controller.signal.aborted && active(current) && current === ctx &&
          current.agent_id === agent_id && current.api_key === api_key && current.agent_user_jwt === agent_user_jwt &&
          session.user_ref === user_ref && session.claims?.iss === iss && session.claims?.exp === exp &&
          verified(current, session, now()) && now() < started + TIMEOUT_MS && now() < request.pickup_time * 1000;
      };
      const run = async () => {
        // Cloud Run metadata lookup can outlive the caller's permission.
        const headers = await hop.headers(url, {
          "X-API-Key": api_key, "X-Agent-User-JWT": agent_user_jwt,
          "Content-Type": "application/json", Accept: "application/json",
        });
        if (!allowed()) throw unavailable();
        const res = await fetchImpl(url, {
          method: "POST", headers, body: JSON.stringify(request), cache: "no-store",
          redirect: "error", signal: controller.signal,
        });
        const body = await readJson(res);
        if (!allowed()) throw unavailable();
        return recommendations(body, request, started, now());
      };
      try {
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => reject(unavailable()), TIMEOUT_MS);
        });
        return await Promise.race([run(), deadline]);
      } catch {
        // Neither transport nor backend errors may reveal headers or traveler data.
        throw unavailable();
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },
  };
}
