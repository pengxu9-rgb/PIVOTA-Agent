// create_product_selection (Chance fix plan step 5; Peng 12-15: a new tool, not prepare_purchase). The partner hands
// over a product URL for its signed-in buyer; the BUYER chooses the variant on a Pivota page (the picker, on the
// AgenPas host) and approves; Pivota opens the purchase from the backend's selection row. Opens nothing here.
//
// ONE TOOL FOR CREATE, STATUS AND A FRESH LINK. Idempotent on `client_reference` per (agent, buyer): a repeat call
// answers the row's current status and a FRESH `buyer_url` (the link is reusable within its lifetime, like AgenPas),
// and `purchase_id` once the buyer approved. After that the partner reads the purchase with `get_order`.
//
// THE URL. Canonicalized here (src/selection/productUrl.js): https://<host>/products/<handle>, tracking parameters
// dropped, anything else refused by name (`unsupported_url`) before the backend is called. The backend runs the
// product-link lane's own gates on a NEW row only; a replay answers whatever they say today.
//
// THE LINK. `<AgenPas origin>/agenpaz/s/<selection id>#s=<launch token>` (buyer-facing paths say "agenpaz", the brand
// buyers see; Peng 12-15): the token in the FRAGMENT (never sent to a
// server, never in a log), signed for one selection, this agent and this buyer ref, at most 24 h and never past the
// selection's expiry (src/selection/token.js). Minted by the gateway from the VERIFIED caller identity only.
import selectionConfig from "../../src/selection/config.js";
import selectionToken from "../../src/selection/token.js";
import productUrl from "../../src/selection/productUrl.js";
import { PivotaCommerceError } from "../../safety-kernel/src/errors.js";
import { marketFieldProblem, marketProblemsDetail } from "./purchaseLink.js";
import { marketNotSupportedError } from "./toolValidationError.js";

export const CREATE_PRODUCT_SELECTION = "create_product_selection";
export const PICKER_PATH_PREFIX = "/agenpaz/s/";
const CLIENT_REFERENCE_RE = /^[A-Za-z0-9_.:\/-]{1,128}$/;
// The backend's partner statuses (routes/agent_product_selections.py _PARTNER_STATUS), passed through as they are.
const STATUS = Object.freeze({ awaiting_buyer: "awaiting_buyer", starting: "starting", started: "started", closed: "closed" });

/** How an app opens any buyer page of ours: card and passkey screens need a real browser. */
export const OPEN_IN_BROWSER_SENTENCE = "In a mobile app, open this link in an in-app browser tab (SFSafariViewController, "
  + "Chrome Custom Tabs), so the buyer stays in your app, or in the phone's default browser; never in an iframe or an embedded "
  + "WebView, where passkeys may not load.";

// Listed only while the option can be passed on from the chat (AGENT_SELECTION_CHAT_CHOICE_ENABLED, productSelectionTool()).
export const CHAT_CHOICE_SENTENCE = " If the buyer names the option in chat, even after they have the link, call again with the "
  + "same client_reference and its variant_id: their page shows it and they confirm there. prepare_purchase without "
  + "variant_id lists the options.";

export const PRODUCT_SELECTION_TOOL = {
  name: CREATE_PRODUCT_SELECTION,
  description: "Let the signed-in US buyer choose and approve the exact item from a store's product page. "
    + "Pass the product URL the buyer shared and your own client_reference for this request. Returns buyer_url: give it "
    + "to the buyer verbatim; they choose the size or shade, see the price and continue to checkout on Pivota's page. "
    + "Call again with the same client_reference to read the status and get a fresh buyer_url (the link expires). "
    + "When status is started, follow the purchase with get_order using purchase_id. Nothing is ordered or charged by "
    + `this call. ${OPEN_IN_BROWSER_SENTENCE}`,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false,
    required: ["product_url", "client_reference", "market_country"],
    properties: {
      product_url: { type: "string", maxLength: 2048, description: "The store's product page URL, as shared." },
      client_reference: {
        type: "string", pattern: "^[A-Za-z0-9_.:/-]{1,128}$",
        description: "Your id for this buy request (for example the chat message id). The same value returns the same selection.",
      },
      market_country: { type: "string", const: "US" },
      variant_id: { type: "string", pattern: "^[1-9][0-9]{0,19}$", description: "A variant you already know (pre-selected, the buyer can change it)." },
      opens_in_app: {
        type: "boolean",
        description: "Set true when your app opens buyer_url inside its own in-app browser or WebView. The page then offers "
          + "\"Open in your browser\" (card and passkey screens can fail in embedded views). Changes only what the page shows.",
      },
    },
  },
};

/** create_product_selection as listed now (read per tools/list). */
export function productSelectionTool(env = process.env) {
  if (!selectionConfig.chatChoiceEnabled(env)) return PRODUCT_SELECTION_TOOL;
  const schema = PRODUCT_SELECTION_TOOL.inputSchema;
  return { ...PRODUCT_SELECTION_TOOL, description: PRODUCT_SELECTION_TOOL.description + CHAT_CHOICE_SENTENCE,
    inputSchema: { ...schema, properties: { ...schema.properties, variant_id: { ...schema.properties.variant_id,
      description: "The option the buyer named in the chat. Their page opens on it; they can still change it there. "
        + "option_from_chat in the answer says whether the page took it: set, or not_changed once they approved." } } } };
}

/** Listed and accepted only while the picker is fully configured (read per call). */
export function productSelectionToolEnabled(env = process.env) {
  return selectionConfig.available(env);
}

function refuse(reason) {
  return new PivotaCommerceError("OPERATION_NOT_ALLOWED", { op: CREATE_PRODUCT_SELECTION, reason });
}

/**
 * The backend's answer for the partner, before the link is added (`withBuyerUrl`). Throws for credentials and outages;
 * answers `not_eligible` with a reason for a definite refusal (nothing was created).
 */
export async function createProductSelection(args, ctx, client, { storeCheck } = {}) {
  // THE MARKET, as the product-link tools read it (purchaseLink.js `marketFieldProblem`, LINK_MARKETS): a served code
  // exactly passes; a well-formed market not served is MARKET_NOT_SUPPORTED with the same data, when it is the only
  // problem; anything else (missing, malformed, padded, "us") is the plain refusal below, as before.
  const market = marketFieldProblem("market_country", args.market_country, "", true);
  if (typeof args.client_reference !== "string" || !CLIENT_REFERENCE_RE.test(args.client_reference)
      || (market && !market.unsupported) || (args.variant_id !== undefined && !/^[1-9][0-9]{0,19}$/.test(String(args.variant_id)))
      || (args.opens_in_app !== undefined && typeof args.opens_in_app !== "boolean")) {
    throw refuse("invalid_request");
  }
  if (market) throw marketNotSupportedError(marketProblemsDetail([market], true));
  if (!selectionToken.USER_REF_RE.test(String(ctx?.user_ref || ""))) throw refuse("buyer_identity_unsupported");
  // The buyer's link is signed for this agent id: one the link cannot carry is refused HERE, before a row exists (it
  // used to create the row and then answer it with no buyer_url, the mint's error swallowed below).
  if (!selectionToken.AGENT_RE.test(String(ctx?.agent_id ?? "").trim())) throw refuse("agent_identity_unsupported");
  const canonical = productUrl.canonicalProductUrl(args.product_url, args.variant_id ? { variantId: args.variant_id } : {});
  if (!canonical.ok) return { status: "not_eligible", reason: "unsupported_url", detail: canonical.reason, retryable: false };
  const variant = args.variant_id || canonical.variant_id || null;
  // The buyer's own word: only a variant_id the agent names, never one the shared link happens to carry.
  const said = Boolean(args.variant_id) && selectionConfig.chatChoiceEnabled();
  const result = await client?.createProductSelection?.({
    product_url: canonical.product_url, merchant_domain: canonical.host, market_country: args.market_country,
    client_reference: args.client_reference, gateway_user_ref: ctx.user_ref,
    ...(variant ? { suggested_variant_id: variant } : {}), ...(said ? { chosen_in_chat: true } : {}),
  });
  if (result?.kind === "unauthenticated") throw refuse("agent_api_key_required");
  if (result?.kind === "rejected") throw refuse("caller_credentials_rejected");
  if (result?.kind === "not_available") return { status: "not_eligible", reason: "not_available", retryable: false };
  if (result?.kind === "refused") {
    if (result.code === "agent_go_live_required") throw refuse("agent_go_live_required");
    if (result.code === "idempotency_conflict") throw refuse("client_reference_used_for_another_product");
    // The backend's own market refusal (pivota-backend routes/agent_product_selections.py, the one builder): the same
    // code and data as the check above. Data it did not send readably: a definite `not_eligible` by its code, below.
    const refusal = result.code === "market_not_supported" ? marketNotSupportedError(result.market) : null;
    if (refusal) throw refusal;
    return { status: "not_eligible", reason: result.code, retryable: false };
  }
  const row = result?.kind === "accepted" ? result.selection : null;
  if (!row || !selectionToken.SELECTION_ID_RE.test(String(row.selection_id)) || !STATUS[row.status]
      || !Number.isSafeInteger(row.expires_at) || row.product_url !== canonical.product_url) {
    throw new PivotaCommerceError("MERCHANT_UNAVAILABLE", { reason: "selection_unavailable" });
  }
  // A NEW row: its store is read once now, so a page that cannot be read is answered here, not when the buyer opens it.
  // On a definite refusal the backend row is cancelled; on an outage the link goes out (the picker reads again).
  if (result.created && typeof storeCheck === "function"
      && (await storeCheck(row, String(ctx.agent_id).trim())) === "store_read_failed") {
    return { status: "not_eligible", reason: "store_read_failed", selection_id: row.selection_id, retryable: false };
  }
  const out = { status: STATUS[row.status], selection_id: row.selection_id, selection_expires_at: row.expires_at };
  if (row.status === "started" && typeof row.purchase_id === "string") out.purchase_id = row.purchase_id;
  // Whether the page was given the option just named (the buyer may still pick another there). Not once they approved.
  if (said) out.option_from_chat = row.status === "awaiting_buyer" && row.suggested_variant_id === args.variant_id ? "set" : "not_changed";
  return out;
}

/**
 * Add the buyer's link while the selection is open (awaiting the buyer, or started: the page then hands over to the
 * AgenPas checkout). Identity from the verified context only. No link when anything it needs is missing.
 *
 * `inApp` (the partner's `opens_in_app`, Chance fix plan step 6) adds `?in_app=1`: the page then offers "Open in your
 * browser". Display only: it grants nothing, and the page's own transfer link never carries it, so the offer does not
 * follow the buyer into the real browser.
 */
export function withBuyerUrl(out, ctx, { env = process.env, now, inApp = false } = {}) {
  if (!out || !["awaiting_buyer", "starting", "started"].includes(out.status)) return out;
  try {
    const secret = selectionConfig.linkSecret(env);
    const base = selectionConfig.publicBaseUrl(env);
    if (!secret || !base || !ctx?.agent_id) return out;
    const token = selectionToken.mintSelectionToken({
      kind: selectionToken.KIND.launch, selectionId: out.selection_id, agentId: String(ctx.agent_id).trim(),
      userRef: String(ctx.user_ref).trim(), aud: base, secret, notAfter: out.selection_expires_at, now,
    });
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    const query = inApp === true ? "?in_app=1" : "";
    return { ...out, buyer_url: `${base}${PICKER_PATH_PREFIX}${out.selection_id}${query}#s=${token}`, link_expires_at: exp };
  } catch {
    return out;
  }
}
