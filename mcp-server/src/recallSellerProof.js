// A read-only hint for discovery. Purchase still checks the all-in quote independently.
// The request deadline includes identity acquisition, transport and body decoding.
import { majorToIsoMinor } from "../../safety-kernel/src/money.js";
import stored from "../../src/services/recallStoredSource.js";
import identity from "../../src/services/gatewayPurchaseIdentity.js";

const TRIAL = new Set(["trial_order_open", "trial_over_cap", "trial_cap_currency", "trial_total_unknown"]);

function hostOf(value) {
  return typeof value === "string" && value.length <= 254 && /^[a-z0-9.-]+\.[a-z]+$/i.test(value)
    ? value.toLowerCase() : "";
}

// A bad response cannot move even a prefix of the batch. The same store can appear
// twice at different prices, so never collapse verdicts into a map keyed by host.
function decisions(batch, answers) {
  if (!Array.isArray(answers) || answers.length !== batch.length) return null;
  const reasons = [];
  for (const [i, { host, market }] of batch.entries()) {
    const v = answers[i];
    if (v?.host !== host || v.market !== market || typeof v.allowed !== "boolean" || typeof v.reason !== "string") return null;
    if (v.allowed) reasons.push(null); // report mode can include a would-refuse reason
    else if (TRIAL.has(v.reason)) reasons.push("seller_trial_limit");
    else if (v.reason === "seller_blocked" || v.reason === "proof_seller_unseated") reasons.push("seller_blocked");
    else return null; // includes proof_state_unavailable (backend read timeout)
  }
  return reasons;
}

async function read(batch, { getSellerProof, deadline, now }) {
  const remaining = deadline - now();
  if (!batch.length || remaining <= 0) return null;
  const controller = new AbortController();
  let timer;
  try {
    const fetchVerdicts = async () => {
      const { baseUrl, opsIdentity, fetchImpl } = getSellerProof();
      const url = new URL("/internal/seller-proof/verdicts", baseUrl);
      if (url.protocol !== "https:" || url.username || url.password) return null;
      // Internal routes require the ops audience bearer, independent of the purchase channel.
      const token = await identity.gatewayIdentityToken(opsIdentity, Math.min(remaining, identity.IDENTITY_TIMEOUT_MS));
      if (!token || controller.signal.aborted || now() >= deadline) return null;
      const response = await fetchImpl(url.href, {
        method: "POST", redirect: "error", signal: controller.signal,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(batch),
      });
      return response.ok ? decisions(batch, await response.json()) : null;
    };
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve(null); }, remaining);
    });
    const verdicts = await Promise.race([fetchVerdicts(), timeout]);
    return now() < deadline ? verdicts : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function entry(host, market, amount, currency) {
  return { host, market, total_minor: majorToIsoMinor(amount, currency) ?? null, currency };
}

export async function checkSearch(rows, market, options) {
  // A row priced by option is asked at its lowest price: a store refused there is refused for all of them.
  // Supports both Shopify `catalog_variants` and SHOPLINE `variants`.
  const priced = rows.flatMap(({ result: r }) => {
    const optionList = [...(r.catalog_variants ?? []), ...(r.variants ?? [])];
    const prices = r.buy_status === "buyable" ? [r.price] : optionList.flatMap((v) => (v?.price ? [v.price] : []));
    return prices.length ? [{ result: r, lowest: prices.reduce((a, b) => (b.amount < a.amount ? b : a)) }] : [];
  });
  const reasons = await read(priced.map(({ result: r, lowest }) =>
    entry(hostOf(r.merchant_domain), market, lowest.amount, lowest.currency)), options);
  let moved = 0;
  reasons?.forEach((reason, i) => {
    if (!reason) return;
    const { result } = priced[i];
    delete result.price_range;
    for (const option of [...(result.catalog_variants ?? []), ...(result.variants ?? [])]) {
      for (const field of ["price", "price_as_of", "availability"]) delete option[field];
    }
    Object.assign(result, { buy_status: "link_only", price: null, price_as_of: null, reasons: [reason] });
    moved++;
  });
  return moved;
}

function productPage(offer, host) {
  // Reuse the recall source's tracking and host checks. Only consider fields
  // already public in the signal, never internal source or affiliate URLs.
  for (const raw of [offer.execution_spec?.pdp_url, offer.url]) {
    const link = stored.productLink(host, raw);
    if (!link) continue;
    const url = new URL(link.product_url);
    if (/\/(cart|checkouts?)(\/|$)/i.test(url.pathname)) continue;
    if (link.source_variant_id) url.searchParams.set("variant", link.source_variant_id);
    return url.href;
  }
  return null;
}

// Run before signing carts and choosing best_offer. Use the live merchant's host,
// never an affiliate redirect. A stored price cannot establish a trial total.
export async function checkOffers(offers, market, options) {
  const candidates = [];
  const batch = [];
  for (const offer of offers) {
    if (!offer || offer.in_stock === false || typeof offer.currency !== "string") continue;
    const live = offer.live_read?.status === "verified";
    const host = hostOf(live && offer.live_read.host) || hostOf(offer.execution_spec?.merchant_domain)
      || hostOf(offer.merchant_domain) || hostOf(offer.source?.domain) || hostOf(offer.seller) || hostOf(offer.merchant_id);
    if (!host) continue;
    const verified = live || (!offer.live_read && offer.merchant_price_verified === true);
    batch.push(entry(host, market, verified ? offer.price : undefined, offer.currency.trim().toUpperCase()));
    candidates.push({ offer, host });
  }
  const reasons = await read(batch, options);
  // A newly discovered seller needs an affirmative decision for each row.
  // Preserve the ordinary best-effort filter for previously served listings.
  if (options.requireDecision && (!reasons || batch.length !== offers.length)) return null;
  const denied = new Map();
  reasons?.forEach((reason, i) => {
    if (!reason) return;
    const { offer, host } = candidates[i];
    denied.set(offer, { reason, url: productPage(offer, host) });
  });
  return denied;
}
