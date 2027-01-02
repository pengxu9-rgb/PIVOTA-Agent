# Partner identity for get_offers

Both switches default to off. The authenticated mode requires GET_OFFERS_PARTNER_INPUT and backend OFFERS_RESOLVE_PARTNER_INPUT to both use the value `authenticated`. The legacy `on` mode is process-wide and retains its previous semantics. It does not enforce these identity checks. Do not mix modes or use legacy mode as a fallback.

The native MCP adapter derives access only from verified API-key authentication or an OAuth partner profile with a local client binding. Normal platform policy still applies. Dedicated URL purchase credentials, synthetic callers, unregistered public clients, degraded authentication, ambiguous credentials and replayed auth verdicts have no added capabilities. The gateway signs each authenticated partner lookup attempt with the existing v2 assertion mechanism for `offers.resolve.partner_input` over method, path and serialized body. This uses the configured assertion secret, independent of money operations. The issuing-agent v1 header continues to provide attribution only.

The backend validates the gateway service credential, request binding, active non-service agent and shared Redis replay claim. An OAuth identity also needs an active confidential-client mapping from the issuing server. Missing or unavailable dependencies deny access. Direct backend agent keys require active non-service identity. Ordinary ID lookups retain their existing rules.

The rollout requires independently reviewed gateway and backend revisions, verified secret availability, the shared nonce store and appropriate partner credentials. This patch grants no credentials or operational permission. Live expansion, checkout and purchases remain separate.
