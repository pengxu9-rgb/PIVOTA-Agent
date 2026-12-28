# Gateway DB Pool Fan-Out & Cross-Replica Background Lease Controls

Both switches default to **off / current behavior** so enabling, testing, and instant rollback require zero code redeploys.

| Environment Variable | Default | Scope | Behavior |
| --- | --- | --- | --- |
| `FPM_BEAUTY_SEED_RECALL_MODE` | `parallel` (unset) | `searchBeautyExternalSeedProductsMainline` (`src/services/beautySeedRecallMode.js`) | `parallel`: existing overlap (`Promise.all([seedRead, canonicalRowsPromise])`, 3–5 concurrent DB connections). `fallback_only`: runs `canonicalRowsPromise` first (1 DB client) and only runs `queryBeautyExternalSeedRowsFast` when canonical timed out or returned fewer than `safeLimit` rows. `off`: skips `queryBeautyExternalSeedRowsFast` completely (0 extra DB connections, eliminating the 42%-timeout secondary seed read). |
| `GATEWAY_BACKGROUND_JOB_LEASE_ENABLED` | `false` (unset) | Periodic gateway timers `runCreatorCatalogAutoSync` and `runPdpIdentityAutoResolve` (`src/services/backgroundJobLease.js`) | When `true`/`1`/`on`, claims an atomic cross-replica cooldown lease in `commerce_kv` (`ns = 'gateway_bg_job_leases'`, `ttlMs = clamp(floor(intervalMs * 0.85), 30s, 12h)`) without holding a pooled Postgres connection during HTTP sync work, skips ticks immediately if `peekPool().waitingCount > 0`, prevents same-replica overlap, and releases the lease early if the job throws so another replica can retry. |
