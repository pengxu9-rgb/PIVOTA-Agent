import Ajv from "ajv";
import addFormats from "ajv-formats";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { HostCommerceError } from "./hostCommerceError.js";
import sandbox from "../../src/config/sandbox.js";

export const instructions = "Search products, compare equivalent variants for the buyer's destination, then verify the selected offer and quantity. Present unknown costs as unknown. Prepare a cart only for the buyer's selection. Give the buyer the returned checkout continuation for review and payment. Recover a lost response using get_checkout with the original operation reference or idempotency key. Report an order only when get_order_status returns merchant confirmation.";

export function createHostCommerceTransport({ tools, handlers }) {
  const ajv = new Ajv({ ownProperties: true });
  addFormats(ajv);
  const registry = new Map();
  for (const def of tools) {
    const definition = {
      ...def,
      annotations: {
        readOnlyHint: def.name !== "prepare_checkout",
        destructiveHint: false,
        openWorldHint: true,
        ...def.annotations,
      },
      outputSchema: {
        ...def.outputSchema,
        properties: { ...def.outputSchema.properties, sandbox: { type: "boolean" } },
      },
    };
    registry.set(def.name, {
      definition, handler: handlers[def.name],
      input: ajv.compile(def.inputSchema), output: ajv.compile(definition.outputSchema),
    });
    if (typeof handlers[def.name] !== "function") throw new Error("Missing host commerce tool");
  }
  return async function serve(req, res, ctx, observer) {
    const server = new Server({ name: "pivota-commerce", version: "1.0.0" }, {
      capabilities: { tools: {} }, instructions,
    });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...registry.values()].map(t => t.definition) }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const tool = registry.get(params.name);
      if (!tool) {
        observer?.recordRpcResponse({ body: { error: { code: ErrorCode.InvalidParams } } });
        throw new McpError(ErrorCode.InvalidParams, "Unknown commerce tool");
      }
      const args = params.arguments ?? {};
      const mark = result => sandbox.isSandbox() ? sandbox.markSandboxToolResult(result) : result;
      try {
        if (!tool.input(args)) throw new HostCommerceError("INVALID_ARGUMENTS", "Supply the fields and types in this tool's input schema.");
        let value = await tool.handler(args, ctx);
        if (sandbox.isSandbox()) value = sandbox.markSandboxToolValue(value);
        if (!tool.output(value)) throw new Error("Unexpected result shape");
        observer?.observe({ tool_registered: true });
        const result = mark({ structuredContent: value, content: [{ type: "text", text: JSON.stringify(value) }] });
        observer?.recordRpcResponse({ body: { result } });
        return result;
      } catch (error) {
        const safe = error instanceof HostCommerceError
          ? { code: error.code, message: error.message }
          : { code: "COMMERCE_UNAVAILABLE", message: "Commerce data is unavailable. Recover a checkout using the original key before starting another." };
        observer?.recordToolError(safe.code);
        return mark({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: safe }) }] });
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      res.setHeader("Cache-Control", req.body?.params?.name === "search_products" ? "private, no-store" : "no-store");
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } finally {
      await server.close();
    }
  };
}
