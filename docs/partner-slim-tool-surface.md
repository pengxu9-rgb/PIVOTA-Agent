# Partner Slim Tool Surface & Name-Search Mount

Documents the default-off Wave 4 wiring in `src/server.js` and the opt-in MCP tool-list compaction wrapper [partnerSlimToolSurface.js](../mcp-server/src/partnerSlimToolSurface.js).

## Env Switches (Default Off, Read Per Call)

| Env Flag | Door | Values | Default | Effect |
|---|---|---|---|---|
| `PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS` | `/mcp` | `*`, `mcp_oauth`, or comma-separated `agent_[0-9a-f]{8,64}` | unset (off) | Filters out always-disabled `create_payment_link` (and fails closed with `ToolValidationError` / `OPERATION_NOT_ALLOWED` if called) and compacts tool and top-level property descriptions without mutating shared schemas. |
| `NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS` | `/mcp`, `/ucp/mcp` | Comma-separated `agent_[0-9a-f]{8,64}` | unset (off) | See [catalog-name-search.md](./catalog-name-search.md) (Step 4a). Runs `searchCatalogByName` only when the inner search returns 0 products with no supplemental rows or access error. |
| `NAME_SEARCH_PRIMARY_AGENT_IDS` | `/mcp`, `/ucp/mcp` | Comma-separated `agent_[0-9a-f]{8,64}` | unset (off) | See [catalog-name-search.md](./catalog-name-search.md) (Step 4b). Answers `search_catalog` directly via `searchCatalogByName` (takes precedence over Step 4a). |

## Enrollment & Safety Rules

- `PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS` is read per call and never requires a restart to toggle or roll back.
- Synthetic traffic (`isSynthetic() === true` or `invokeContext().synthetic === true`) and degraded authentication (`invokeContext().auth_degraded === true`) always stay off, even when `*` is set.
- Explicit agent IDs must match `agent_[0-9a-f]{8,64}` and are checked only against verified `servedAgentIdOf(invokeContext())` — never against client headers, request body fields, or unverified session properties.
- `mcp_oauth` checks `invokeContext().auth_mode === "mcp_oauth"` when an invoke context is present (preventing a mismatched `sessionContext` from claiming OAuth).
- Invalid entries in `PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS` are ignored with one warning per distinct value (`partner_slim_tool_surface_allowlist_ignored`).
- When off or unenrolled, `surface.tools` returns the exact inner array reference untouched and `callTool` passes straight through.
- When enrolled, schema integrity is preserved strictly: tool `name`, `annotations`, `inputSchema.type`, `required`, property names, types, patterns, and `enum`s are never changed, and underlying shared tool objects are never mutated.

## Surface Layering

### `/mcp` (`getCommerceRemoteMcpAdapter`)

```text
partnerSearchAnswerSurface            (OUTERMOST — allowlist + <=50k char cap, including name-search rows)
  └─ partnerSlimToolSurface           (PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS, default off)
       └─ partnerNameSearchSurface    (NAME_SEARCH_*_AGENT_IDS, default off; getInvokeAuthContext)
            └─ federatedCatalogSurface(legacy, ...)
```

### `/ucp/mcp` (`getCommerceUcpMcpAdapter`)

```text
ucpNameSearchSurface                  (NAME_SEARCH_*_AGENT_IDS, default off; getInvokeAuthContext)
  ├─ off or catalog.filters.shops     → delegates directly to federatedCatalogSurface (reference untouched)
  └─ enrolled search_catalog          → translates UCP args via ucpToNativeToolArgs, runs partnerNameSearchSurface
                                        over federatedCatalogSurface, and projects any name-search result back
                                        through shapeUcpSearchResponse (preserving UCP's exact envelope contract,
                                        with ucp.status = "error" on degraded/error answers).
```

Keeping `partnerNameSearchSurface` outside `federatedCatalogSurface` preserves `admittedProjections` / `carryPrimaryDecision` on `federatedCatalogSurface`'s inner UCP response and prevents fallback name search from replacing non-empty `shopify_catalog_results` or `affiliate_catalog_results`.

## Rollback

Unset `PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS`, `NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS`, and/or `NAME_SEARCH_PRIMARY_AGENT_IDS`. No restart or database migration is required.
