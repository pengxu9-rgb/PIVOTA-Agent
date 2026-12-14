# Adobe Shopper MCP sandbox client

Pivota's outbound client connects one authorized merchant, store view and shopper session to its assigned Adobe sandbox endpoint. It uses the MCP SDK already pinned in this package. It negotiates the protocol version, acknowledges initialization, carries the returned session ID and reads every page of the tenant's tool list. Each call validates arguments against the tool schema from that connection.

## Operator entry point

In the `mcp-server` directory, run `npm ci` and `node --test test/adobeShopperMcpClient.test.js`. The tests use synthetic, in-process HTTP fixtures. Their argument and response shapes are illustrative. Replace fixture assumptions with the assigned sandbox's discovered schemas during acceptance.

Once a merchant grants sandbox access, mount a read-only JSON binding file. Give the path to the process through `ADOBE_SHOPPER_BINDING_FILE`. The binding must come from the operator's merchant configuration. Store the public connector key in the existing secret manager alongside that binding. The client accepts these configuration fields.

| Field | Value |
| --- | --- |
| `allowedOperatorUsers` | OS account names authorized to use this mounted binding via the operator command |
| `merchantId`, `storeId` | Pivota's authorized merchant and store identifiers |
| `deployment` | `paas`, `saas` or `optimizer` |
| `environment`, `sandboxAuthorized` | `sandbox` and the boolean `true` |
| `endpoint`, `environmentId` | Assigned Adobe sandbox endpoint and the environment/tenant ID |
| `websiteCode`, `storeCode`, `storeViewCode` | Exact codes for the authorized website, store group and view |
| `publicConnectorKey`, `graphqlEndpoint` | PaaS public Commerce Services Connector key and authorized sandbox store's HTTPS GraphQL URL |
| `viewId` | Optimizer view identifier |
| `guestCartAuthorized`, `checkoutPreparationAuthorized` | Independent per-store grants, both off by default |

The supported endpoint forms are the Adobe-hosted sandbox endpoints in the connection guide. Confirm the PaaS GraphQL target against the merchant's sandbox inventory before provisioning. An assigned custom domain requires a reviewed binding extension. Production activation is disabled.

```sh
ADOBE_SHOPPER_MCP_SANDBOX=1 npm run --silent adobe:shopper -- "$MERCHANT_ID" "$STORE_ID"
```

The command returns the enabled tools and input schemas. For a catalog acceptance check, set `ADOBE_SHOPPER_ARGUMENT_FILE` to a JSON object matching the discovered schema and append `product_search`, `product_data` or `product_variants` to the command. Compare the response to the merchant's expected sandbox product, variant SKU, locale and price. Responses printed by this read-only operator command belong in the merchant's authorized workspace.

To exercise guest carts from the same command, append `session`. It reads one JSON object per line from standard input and writes one response per line to standard output. Send `{"name":"list"}` to inspect the negotiated tools, then send each tool as `{"name":"tool_name","arguments":{}}` with the fields from its schema. Read the cart handle from the add response and use it in the next request. End input to close the session. A failed call ends the command, so a queued mutation cannot follow an ambiguous result. The OS login of the process must appear in the mounted binding's operator grants.

## Using a shopper session

Import `connectAdobeShopperMcp` from `src/adobeShopperMcpClient.js`. Pass the authorized `merchantId`, `storeId` and an asynchronous `resolveBinding(merchantId, storeId)` that loads the trusted record for both. Keep the returned client and opaque cart handle local to the authenticated shopper and store. Always call `close()` in a finally block.

Use `listTools()` to inspect the session's allowed operations and their schemas, then `await callTool(toolName, args)` to receive the MCP content envelope. For a guest cart, discover variants, select the exact option combination, call `add_to_cart`, retain its returned cart ID and call `get_cart` to reconcile item UID, SKU, quantity and totals. Use the returned item UID for `remove_from_cart`. After an ambiguous mutation, reconcile the existing cart before any further mutation. An ambiguous first add that lost its cart ID needs merchant reconciliation. The client sends each mutation once.

The checkout preparation flag `ADOBE_SHOPPER_MCP_CHECKOUT_PREPARATION=1` requires a store's explicit guest cart and early-access preparation grants. Prepare the guest email, shipping address, available method and selection, billing address and available payment methods in Adobe's documented order. Only present methods and totals reported by the tenant. Verify the final cart before passing the selection to the existing payment router. Eligibility, shopper confirmation, partner execution and merchant-of-record verification belong to AgenPaz. The client has no submission or payment credential method.

Optimizer supports product discovery here. Signed-in cart updates and merges require a separate authorized shopper token flow. The client performs no registry lookup and registers no public shopping tool.

## Verification

Contract tests exercise two scoped sessions, JSON and SSE replies, paginated tool lists, PaaS/SaaS/Optimizer bindings, validation, guest operations, both checkout flags, denial of payment calls and ambiguous mutations. Authorized Adobe sandbox, checkout early access, partner sandbox and live merchant acceptance remain outstanding. Capture evidence per merchant, store view, actual operation, store SKU and timestamp before proposing activation. Keep credentials, addresses, cart handles and complete upstream payloads out of acceptance logs.

Adobe documents the tenant scope and deployment matrix in the [overview](https://experienceleague.adobe.com/en/docs/commerce/shopper-mcp/overview), the required environment headers in [connection setup](https://experienceleague.adobe.com/en/docs/commerce/shopper-mcp/set-up/connect), and the guest checkout sequence and tool dependencies in the [tool reference](https://experienceleague.adobe.com/en/docs/commerce/shopper-mcp/tools-reference).
