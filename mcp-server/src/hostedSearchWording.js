import catalogQuery from "../../src/services/catalogSearchQuery.js";

// tools/list only. The caller verifies the original buyer and enabled language
// trials. Never receive a buyer query, catalog text, or account data here.
// Shopify can truncate before the primary limit, dropping a trailing model
// suffix or exclusion. Budget the wording before the host issues its one call.
export function withHostedSearchWording(tool) {
  const schema = tool?.inputSchema;
  const query = schema?.properties?.query;
  if (tool?.name !== "search_catalog" || query?.type !== "string" ||
      Object.hasOwn(query, "description")) return tool;
  const limit = query.maxLength === undefined ? catalogQuery.MAX_QUERY_LENGTH : query.maxLength;
  if (!Number.isSafeInteger(limit) || limit <= 0) return tool;
  const cap = Math.min(limit, catalogQuery.MAX_QUERY_LENGTH);
  const description = "For known US delivery, set market=US. Never infer destination from language. Otherwise retain the buyer's wording and market. "
    + "For US search use one concise English noun phrase on the first call. Keep clear English product terms as written. "
    + "For Chinese, Japanese, Korean or mixed-script requests, translate only generic terms into natural US English. "
    + "Keep native brand and product names, model codes, suffixes and punctuation exactly. "
    + "Lead with the requested item. For an accessory, use 'part for model'. "
    + "Keep material, color, dimension roles, units, pack count and quantity per pack. "
    + "Preserve with, without, only and all exclusions. Put buyer limits in separate filters. "
    + `Stay within ${cap} characters. Remove conversational filler first. If unclear or still too long, ask before searching. `
    + "Never drop constraints, invent synonyms, use listing text, or retry automatically. "
    + "Skip private or blocked requests. Reply in the buyer's language and script.";
  if (description.length > 1024) return tool;
  return { ...tool, inputSchema: { ...schema, properties: { ...schema.properties,
    query: { ...query, description },
  } } };
}
