# Native MCP transport for the private product-link pilot

Use the native commerce resource `POST /mcp`. The gateway selects this behavior per authenticated request for registrations in `url_pilot` or `url_partner`. A protocol version, host name or session ID grants no access. The gateway checks identity, buyer permissions and tool availability on each call. A buyer whose pilot grant has expired may still have access to an existing order.

## Client handshake

1. Follow the OAuth challenge for the configured resource, or use the approved partner identity channel. Credentials are required on every POST. Existing OAuth challenges take precedence over protocol checks.
2. Send one JSON-RPC 2.0 object per POST. Request IDs must be strings or safe integers. Zero is valid. Use an object for any supplied parameters. Batches, mixed requests and replies, null IDs and ID-less tool calls receive HTTP 400 before tool dispatch.
3. Request `initialize` with `params.protocolVersion` set to `2025-03-26`, `2025-06-18` or `2025-11-25`. The server returns the requested supported version or the existing `2025-03-26` fallback. Stop if the client cannot speak the returned version. The server advertises tools only.
4. Send `notifications/initialized` without an ID. Expect HTTP 202 with an empty body. This is the only accepted notification. A `ping` with a request ID returns an empty result object.
5. Send `MCP-Protocol-Version` with the negotiated version on later POSTs. For compatibility the server tolerates a missing header. A supplied version must be supported. Stateless requests have no session record against which to compare the earlier negotiation. The optional `server/discover` probe may send a newer version and receives JSON-RPC method not found (`-32601`) so the client can fall back to initialization. No 2026 protocol is advertised.
6. Refresh `tools/list` for the current identity before calling a tool. Pilot responses carry `Cache-Control: private, no-store` even when order history and tracking are disabled. Existing result formatting, user approval and buyer-only checkout controls remain in effect.

Server-to-server clients can omit `Origin`. When supplied, it must match the HTTPS origin of the configured `MCP_OAUTH_RESOURCE` exactly. A disallowed, duplicate or malformed origin receives HTTP 403. The request's `Host` header cannot grant permission. Duplicate, empty or comma-joined protocol version headers receive HTTP 400, including on the probe.

## Endpoint scope

The native gateway issues no session ID. Once strict checkout is enabled with a valid URL mode in the rollout registry, the native endpoint returns HTTP 405 and `Allow: POST` to GET and DELETE for any caller with an acceptable origin. This refusal happens before any identity lookup. There is no standalone server event stream or session to delete. Without that configuration the existing route handling remains in place.

The pilot POST rules leave legacy registrations, synthetic callers, sandbox, public reads, UCP and the separate host commerce endpoint unchanged. OAuth or agent registration, a current buyer grant, deployment and host approval remain separate requirements.

## Verification

With the gateway dependencies and the locked `mcp-server` dependencies installed, run the loopback suite from the repository root.

```sh
node --test --test-name-pattern='native pilot lifecycle' tests/integration/mcp_purchase_oauth_clients.node.test.cjs
```

These tests use local signing keys and fixture responses. They exercise the MCP SDK Streamable HTTP client, signed registration fixtures, partner credentials, malformed requests, protocol fallback, revocation and disabled behavior. Actual host readiness still requires independent signed-in discovery, a product read and a verified preparation in that host. Stop there for connector verification.
