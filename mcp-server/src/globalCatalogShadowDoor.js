// THE SHOPIFY GLOBAL CATALOG SHADOW on the partner MCP doors (SHOPIFY_GLOBAL_CATALOG_LANE, default off).
//
// `globalCatalogShadowSurface(surface)` is a view of a door's tool surface, applied by src/server.js to exactly the
// two AUTHENTICATED partner doors: the `/mcp` adapter (over its own views) and the `/ucp/mcp` adapter (over the UCP
// projection). The public read door, the invoke route and every page, sitemap, export or feed built from them never
// pass through it.
//
// What it does: after the inner surface has ANSWERED a `search_catalog` or `get_offers` call, it hands the call's
// query, market and that answer (read only, for the seller hosts it names) to the shadow lane
// (src/services/shopifyGlobalCatalogLane.js), which may schedule one catalog search for after this tick and logs
// counts. It then returns the inner answer ITSELF: the same reference, never copied, never changed, never waited
// on. An inner failure is rethrown untouched and observes nothing. Whatever the lane does or throws, the caller's
// answer is the one it would get with the lane off.
//
// get_offers names no query text (only a product id), so its sampled calls are counted as `no_query` and send
// nothing: looking up the product's title would be an extra read the shadow must not add.
//
// THE PARTNER DOOR SCOPE. A get_offers call runs INSIDE the partner door scope
// (src/services/liveLane/partnerDoorScope.js), which names this door and whether the call is synthetic. Only the get_offers
// live lane reads it (LIVE_LANE_SERVE=shadow, src/services/liveLane/getOffersLiveLane.js): that lane runs only for a
// call made through one of these two doors, never a synthetic one. The scope changes nothing about the call: the
// inner answer (or failure) is returned as it is.

import laneModule from "../../src/services/shopifyGlobalCatalogLane.js";
import doorScope from "../../src/services/liveLane/partnerDoorScope.js";
import { defaultCatalogAttribution } from "./shopifyCatalogAttribution.js";

const { createShopifyGlobalCatalogLane, OBSERVED_TOOLS } = laneModule;
const { runOnPartnerDoor } = doorScope;

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

let defaultLaneInstance = null;
let defaultLaneTestOptions = {};
/** The process's lane: its rate bucket and breaker are per process. Its transport is the catalog client's search. */
export function defaultGlobalCatalogLane(logger) {
  if (!defaultLaneInstance) {
    defaultLaneInstance = createShopifyGlobalCatalogLane({
      ...defaultLaneTestOptions,
      logger,
      search: (args, opts) => defaultCatalogAttribution().searchCatalog(args, opts),
    });
  }
  return defaultLaneInstance;
}
/** Tests only: forget the process lane; the next one is built with `testOptions` (e.g. a fixed startJitter). */
export function resetDefaultGlobalCatalogLane(testOptions = {}) {
  defaultLaneInstance = null;
  defaultLaneTestOptions = { ...testOptions };
}

/** What the lane needs from one call's arguments, per dialect. Read only. */
export function shadowRequestOf(toolName, toolArgs, dialect) {
  const args = isObj(toolArgs) ? toolArgs : {};
  if (toolName === "search_catalog") {
    if (dialect === "ucp") {
      const catalog = isObj(args.catalog) ? args.catalog : {};
      const context = isObj(catalog.context) ? catalog.context : {};
      const pagination = isObj(catalog.pagination) ? catalog.pagination : {};
      return {
        query: typeof catalog.query === "string" ? catalog.query : "",
        ...(catalog.filters?.categories != null ? { category: catalog.filters.categories } : {}),
        market: typeof context.address_country === "string" ? context.address_country : "",
        firstPage: !(typeof pagination.cursor === "string" && pagination.cursor !== ""),
      };
    }
    const page = Number(args.page || 1);
    return {
      query: typeof args.query === "string" ? args.query : "",
      ...(args.category != null ? { category: args.category } : {}),
      market: typeof args.market === "string" ? args.market : "",
      firstPage: !(page > 1),
    };
  }
  const holder = dialect === "ucp" && isObj(args.insights) ? args.insights : args;
  return { query: "", market: typeof holder.market === "string" ? holder.market : "", firstPage: true };
}

/**
 * @param {object} surface  a door's tool surface ({ tools, callTool, isCommerceTool? })
 * @param {{ dialect?: "mcp"|"ucp", lane?: object, log?: object, isSynthetic?: () => boolean }} options
 */
export function globalCatalogShadowSurface(surface, { dialect = "mcp", lane, log, isSynthetic } = {}) {
  if (!surface || typeof surface.callTool !== "function") {
    throw new Error("globalCatalogShadowSurface requires a surface with callTool");
  }
  const door = dialect === "ucp" ? "ucp" : "mcp";
  const laneOf = () => lane || defaultGlobalCatalogLane(log);
  const view = {};
  // Every member of the inner surface, getters kept as getters, so the view lists and describes exactly what it does.
  const descriptors = Object.getOwnPropertyDescriptors(surface);
  delete descriptors.callTool;
  delete descriptors.tools;
  Object.defineProperties(view, descriptors);
  Object.defineProperty(view, "tools", { enumerable: true, get: () => surface.tools });
  Object.defineProperty(view, "callTool", {
    enumerable: true,
    value: async function callTool(toolName, toolArgs, ...rest) {
      const syntheticNow = () => {
        try { return typeof isSynthetic === "function" && isSynthetic() === true; } catch { return true; }
      };
      const value = toolName === "get_offers"
        ? await runOnPartnerDoor({ door, synthetic: syntheticNow() }, () => surface.callTool(toolName, toolArgs, ...rest))
        : await surface.callTool(toolName, toolArgs, ...rest);
      if (OBSERVED_TOOLS.has(toolName)) {
        try {
          const synthetic = syntheticNow();
          laneOf().observe({
            tool: toolName,
            dialect: door,
            ...shadowRequestOf(toolName, toolArgs, door),
            normalValue: value,
            synthetic,
          });
        } catch { /* the shadow never reaches the answer */ }
      }
      return value;
    },
  });
  return Object.freeze(view);
}
