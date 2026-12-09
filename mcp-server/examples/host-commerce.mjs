// Run from the repository root. Credentials stay in the SDK transport headers.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

async function main() {
  const env = process.env;
  const [mode, ...args] = process.argv.slice(2);
  const market = env.COMMERCE_MARKET;
  const endpoint = new URL(env.COMMERCE_MCP_URL);
  if (endpoint.protocol !== "https:" || !env.COMMERCE_ACCESS_TOKEN) throw new Error("Set the staging HTTPS COMMERCE_MCP_URL and COMMERCE_ACCESS_TOKEN.");
  const client = new Client({ name: "pivota-commerce-example", version: "1.0.0" });
  const call = async (name, input) => {
    const result = await client.callTool({ name, arguments: input });
    if (result.isError) throw new Error(result.content[0]?.text || "Tool call failed.");
    return result.structuredContent;
  };
  try {
    await client.connect(new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: "Bearer " + env.COMMERCE_ACCESS_TOKEN } },
    }));
    let result;
    if (mode === "search") result = await call("search_products", { query: args.join(" "), market });
    else if (mode === "compare") {
      const [product_id, merchant_id, variant_ref] = args;
      result = await call("compare_offers", { product_id, merchant_id, market, variant_ref });
    } else if (mode === "live") {
      result = await call("get_live_offer", { offer_ref: args[0], market, quantity: Number(args[1]) });
    } else if (mode === "prepare") {
      const [offer_ref, count, minor, currency, idempotency_key] = args;
      result = await call("prepare_checkout", {
        offer_ref, market, quantity: Number(count), expected_unit_price: { amount_minor: Number(minor), currency },
        idempotency_key, ...(env.COMMERCE_RECEIPT_EMAIL ? { customer_email: env.COMMERCE_RECEIPT_EMAIL } : {}),
      });
    } else if (mode === "recover") {
      result = await call("get_checkout", { idempotency_key: args[0] });
    } else if (mode === "order") {
      result = await call("get_order_status", { checkout_id: args[0] });
    } else throw new Error("Choose search, compare, live, prepare, recover or order.");
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } finally {
    await client.close();
  }
}

main().catch(error => {
  // HTTP/library exceptions may contain upstream data. Show only our locally validated tool errors.
  let code;
  try { code = JSON.parse(error.message)?.error?.code; } catch {}
  console.error(typeof code === "string" && /^[A-Z_]{1,64}$/.test(code) ? code : "Example failed. Check the staging URL, credentials and arguments. After a lost prepare response, use recover with the same key.");
  process.exitCode = 1;
});
