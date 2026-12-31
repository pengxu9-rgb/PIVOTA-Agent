import { readSearchCountry } from "./ucpArgumentAdapter.js";
import { UNPRICED_MARKET_REASON } from "./partnerSearchAnswer.js";
import retailPrivacy from "../../src/services/retailInputPrivacy.js";
import { invalidSearchMarket, ToolValidationError, UnknownToolError, toToolError, toToolResult } from "./commerceToolSurface.js";
import { describeToolError, describeToolErrorReason, noteToolCall, resultCountOf, toolErrorFieldsOf } from "./toolCallOutcome.js";
import discovery from "../../src/services/catalogDiscovery.js";
import sandbox from "../../src/config/sandbox.js";

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

// Presentation only. A primary recall failure can have several causes, including a partial seed
// timeout. Do not label every 503 a timeout or turn it into an empty product page.
function hostedSearchFailure(name, error, eligible) {
  if (name !== "search_catalog" || typeof eligible !== "function") return null;
  try {
    if (error?.code !== "MERCHANT_UNAVAILABLE" || error.retriable !== true || eligible(error) !== true) return null;
    return Object.assign(new ToolValidationError("The catalog could not retrieve products. Try again after a short delay.",
      "CATALOG_RECALL_FAILED"), { retriable: true });
  } catch { return null; }
}

/**
 * Framework-neutral remote MCP JSON-RPC adapter over the canonical commerce surface.
 *
 * The adapter intentionally owns only protocol mechanics. The host must authenticate the HTTP request and
 * supply a server-verified session context via `resolveSessionContext`; tool arguments are passed through the
 * commerce surface, where identity fields are allowlist-stripped and user-scoped tools fail closed without
 * `{ user_ref, acp_session_id }`.
 *
 * @param {{ tools:Array, callTool:Function }} surface
 * @param {{
 *   authenticate?: (req:object)=>Promise<any>|any,
 *   isHostedRecallFailure?: (error:unknown)=>boolean,
 *   resolveSessionContext?: (req:object, authResult:any)=>Promise<object>|object,
 *   allowUnauthenticated?: boolean,
 *   serverInfo?: { name?:string, version?:string },
 *   protocolVersion?: string,
 * }} opts
 */
export function createRemoteMcpAdapter(surface, opts = {}) {
  const {
    authenticate,
    isHostedRecallFailure,
    resolveSessionContext,
    allowUnauthenticated = false,
    serverInfo = { name: "pivota-commerce-mcp", version: "0.1.0" },
    protocolVersion = DEFAULT_PROTOCOL_VERSION,
    supportedProtocolVersions,
    // Optional custom tool-result formatter: (value, toolName) => MCP tool result. Defaults to the commerce
    // text-only wrapper; the public read tier supplies one that adds `structuredContent` + a human summary.
    formatResult = toToolResult,
  } = opts;
  const supportedVersions =
    Array.isArray(supportedProtocolVersions) && supportedProtocolVersions.length > 0
      ? supportedProtocolVersions
      : [protocolVersion];

  if (!surface || !Array.isArray(surface.tools) || typeof surface.callTool !== "function") {
    throw new Error("createRemoteMcpAdapter requires a canonical commerce surface");
  }
  if (typeof authenticate !== "function" && allowUnauthenticated !== true) {
    throw new Error("createRemoteMcpAdapter requires authenticate() or allowUnauthenticated:true");
  }

  // A shared adapter may serve different authenticated registrations. The
  // optional second argument is supplied by the gateway, never the RPC body.
  async function handleJsonRpc(req, lifecycle) {
    let id = null;
    try {
      const rpc = parseJsonRpc(req);
      id = hasOwn(rpc, "id") ? rpc.id : null;
      const authResult = typeof authenticate === "function" ? await authenticate(req) : undefined;

      if (rpc.method === "ping" && lifecycle?.ping === true) return ok(id, {});

      if (rpc.method === "initialize") {
        // Version negotiation: echo the client's requested version when this adapter supports it; otherwise
        // answer with the default (per MCP spec, the server replies with its preferred supported version).
        const requested = isPlainObject(rpc.params) ? rpc.params.protocolVersion : undefined;
        const negotiated =
          typeof requested === "string" && (lifecycle?.versions ?? supportedVersions).includes(requested) ? requested : protocolVersion;
        return ok(id, {
          protocolVersion: negotiated,
          serverInfo,
          capabilities: { tools: {} },
        });
      }

      if (rpc.method === "tools/list") {
        return ok(id, { tools: surface.tools });
      }

      if (rpc.method === "tools/call") {
        const params = isPlainObject(rpc.params) ? rpc.params : {};
        if (typeof params.name !== "string" || params.name.trim() === "") {
          return jsonRpcError(id, -32602, "Invalid tools/call params.");
        }
        const sessionContext = typeof resolveSessionContext === "function"
          ? await resolveSessionContext(req, authResult)
          : defaultSessionContext(req, authResult);
        // `req.observe` (optional, measurement only): the host's sink for its tools/call completion line. It is
        // forwarded to the surface ONLY when present, so a host that passes none makes the exact call it always
        // made. What reaches it is the row count the caller receives, on failure the code the caller sees (and
        // the refusal's own reason when it is a listed label, never anything the caller sent), and
        // whether the surface recognised the tool name (so the host never has to label a line with a name the
        // caller made up).
        const observe = typeof req?.observe === "function" ? req.observe : null;
        const callArgs = [params.name, params.arguments ?? {}, sessionContext ?? {}];
        if (observe) callArgs.push({ observe: (fields) => noteToolCall(observe, fields) });
        // THE PARTNER SANDBOX MARK (decision 4), in the one place every MCP door's tools/call answers through:
        // under PIVOTA_ENV=sandbox the answer gets a top-level `sandbox: true` and the result `_meta.sandbox: true`
        // (src/config/sandbox.js). Read per call. Anywhere else `marked` is the identity and nothing changes.
        const inSandbox = sandbox.isSandbox();
        const marked = (result) => (inSandbox ? sandbox.markSandboxToolResult(result) : result);
        const withheld = retailPrivacy.privateRetailArgs(params.name, params.arguments);
        const privateResponse = withheld || retailPrivacy.ambiguousRetailTitle(params.name, params.arguments);
        try {
          // Runs outside all discovery wrappers, including hosted ranking, direct
          // name search and UCP. A rejected request never even reaches the cache.
          if (withheld) {
            const args = params.arguments;
            const market = args?.market;
            if (params.name === "search_catalog" && args?.catalog !== undefined) {
              // Preserve the country refusal without invoking a search wrapper.
              readSearchCountry(args.catalog?.context);
            }
            // A list of countries is unpriceable. Return the documented
            // empty page locally, without sending it to the catalog.
            if (params.name === "search_catalog" && args.catalog === undefined && typeof market === "string" &&
                /^[a-z]{2,3}(?:\s*,\s*[a-z]{2,3}){1,7}$/i.test(market.trim()) &&
                !retailPrivacy.privateRetailArgs(params.name, { ...args, market: undefined })) {
              const value = { status: "success", products: [], total: 0, has_more: false, empty_reason: "filtered_out",
                metadata: { search_decision: { decision_lock_reason: UNPRICED_MARKET_REASON } } };
              const reply = ok(id, marked(formatResult(inSandbox ? sandbox.markSandboxToolValue(value) : value, params.name)));
              reply.headers["cache-control"] = "private, no-store";
              return reply;
            }
            if (params.name === "search_catalog" && market != null && typeof market !== "string") {
              throw invalidSearchMarket(market);
            }
            // The capability is private to the native name-primary wrapper.
            // Never pass this request to callTool, a cache, or a supplier.
            if (params.name === "search_catalog" && typeof authenticate === "function" &&
                typeof surface[retailPrivacy.LOCAL_MODEL_SEARCH] === "function") {
              const local = await surface[retailPrivacy.LOCAL_MODEL_SEARCH](args, sessionContext);
              if (local) {
                noteToolCall(observe, () => ({ tool_registered: true, ...resultCountOf(local, params.name) }));
                const reply = ok(id, marked(formatResult(inSandbox ? sandbox.markSandboxToolValue(local) : local, params.name)));
                reply.headers["cache-control"] = "private, no-store";
                return reply;
              }
            }
            throw new ToolValidationError("Send only product details. Omit personal and itinerary information.");
          }
          if (params.name === "search_catalog" && params.arguments?.catalog !== undefined) {
            callArgs[1] = { ...params.arguments, catalog: retailPrivacy.projectCatalog(params.arguments.catalog) };
          }
          const value = await surface.callTool(...callArgs);
          noteToolCall(observe, () => ({ tool_registered: true, ...resultCountOf(value, params.name) }));
          const reply = ok(id, marked(formatResult(inSandbox ? sandbox.markSandboxToolValue(value) : value, params.name)));
          if (privateResponse) reply.headers["cache-control"] = "private, no-store";
          return reply;
        } catch (error) {
          const recall = hostedSearchFailure(params.name, error, isHostedRecallFailure);
          const reported = recall || error;
          const formatted = toToolError(reported);
          // Preserve typed catalog failures through hosts that otherwise
          // infer an invalid argument from a text-only tool error. Mirror only
          // the existing curated wire error, including its user-facing guidance.
          const fields = toolErrorFieldsOf(formatted);
          if (params.name === "search_catalog" && (recall || discovery.generalCatalogEnabled()) &&
              ["CATALOG_SEARCH_TIMEOUT", "CATALOG_BUSY", "CATALOG_INCOMPLETE", "CATALOG_RECALL_FAILED", "CATALOG_ACCESS_DENIED", "CATALOG_AUTH_UNAVAILABLE"].includes(fields.error_code)
              && typeof fields.error_retriable === "boolean") {
            formatted.structuredContent = {
              error_code: fields.error_code, retriable: fields.error_retriable,
              error: JSON.parse(formatted.content[0].text).error,
            };
          }
          const result = marked(formatted);
          noteToolCall(observe, () => ({
            tool_registered: !(error instanceof UnknownToolError),
            ...fields,
            ...describeToolError(reported),
            ...describeToolErrorReason(reported),
          }));
          const reply = ok(id, result);
          if (privateResponse) reply.headers["cache-control"] = "private, no-store";
          return reply;
        }
      }

      if (rpc.method === "notifications/initialized") {
        return { status: 202, headers: jsonHeaders(), body: null };
      }

      return jsonRpcError(id, -32601, "Method not found.");
    } catch (error) {
      if (error?.rpc === true) {
        return jsonRpcError(null, -32600, "Invalid JSON-RPC request.");
      }
      return jsonRpcError(id, -32001, "Authentication failed.");
    }
  }

  return { handleJsonRpc };
}

/** Mount the adapter on an Express-style app. A raw-body parser is optional for MCP; parsed JSON is fine. */
export function mountRemoteMcp(app, adapter, { path = "/mcp" } = {}) {
  if (!app || typeof app.post !== "function") throw new Error("mountRemoteMcp requires an Express-style app");
  if (!adapter || typeof adapter.handleJsonRpc !== "function") throw new Error("mountRemoteMcp requires an adapter");
  app.post(path, async (req, res) => {
    const out = await adapter.handleJsonRpc(normalizeHttpRequest(req));
    for (const [k, v] of Object.entries(out.headers ?? {})) res.setHeader(k, v);
    if (out.body == null) return res.status(out.status).end();
    return res.status(out.status).json(out.body);
  });
}

export function normalizeHttpRequest(req) {
  return {
    headers: req?.headers ?? {},
    rawBody: req?.rawBody,
    body: req?.body,
    authInfo: req?.authInfo,
    sessionContext: req?.sessionContext,
  };
}

function parseJsonRpc(req) {
  const body = parseBody(req);
  if (!isPlainObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    const err = new Error("Invalid JSON-RPC request.");
    err.rpc = true;
    throw err;
  }
  return body;
}

function parseBody(req) {
  if (isPlainObject(req?.body)) return req.body;
  const raw = rawBodyString(req?.rawBody);
  if (raw === undefined) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function rawBodyString(rawBody) {
  if (typeof rawBody === "string") return rawBody;
  if (rawBody instanceof Uint8Array) return Buffer.from(rawBody).toString("utf8");
  return undefined;
}

function defaultSessionContext(req, authResult) {
  const verified = authResult?.sessionContext ?? req?.sessionContext ?? req?.authInfo ?? {};
  const out = {};
  if (nonEmpty(verified.user_ref)) out.user_ref = verified.user_ref.trim();
  // Claims alongside user_ref, not instead of it — an `else if` here drops the attested buyer email on
  // every signed-in request, letting a model-asserted customer_email win. The gateway passes an explicit
  // resolveSessionContext today, but this is the adapter's documented DEFAULT.
  if (isPlainObject(verified.claims)) out.claims = verified.claims;
  if (nonEmpty(verified.acp_session_id)) out.acp_session_id = verified.acp_session_id.trim();
  if (nonEmpty(verified.agent_id)) out.agent_id = verified.agent_id.trim();
  return out;
}

function ok(id, result) {
  return { status: 200, headers: jsonHeaders(), body: { jsonrpc: "2.0", id, result } };
}

function jsonRpcError(id, code, message) {
  return { status: 200, headers: jsonHeaders(), body: { jsonrpc: "2.0", id, error: { code, message } } };
}

function jsonHeaders() {
  return { "content-type": "application/json" };
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const p = Object.getPrototypeOf(value);
  return p === Object.prototype || p === null;
}
