# Plugin Config Contract (v1)

The plugin uses Schemastery in `src/config.ts` and a second validation pass in `resolveConfig`. The exact secret-free object sent to Rust is `docs/contracts/core-config-json.md`.

## Compatibility fields

| Field | Default | Purpose |
|---|---|---|
| `apiKeyEnv` | `ANYSEARCH_API_KEY` | Credential ref used by endpoints that omit `apiKeyEnv` |
| `baseURL` | `https://api.anysearch.com` | Base URL used by endpoints that omit `baseURL` |
| `maxRenderedContentChars` | `12000` | Aggregate model-facing content budget per tool call |
| `providerId` | `anysearch` | DSH web search/fetch provider id |
| `fetchProviderId` | `providerId` | Fetch provider id |

## Endpoints

| Field | Default | Rules |
|---|---|---|
| `id` | `endpoint-N` | Unique, non-empty, ≤64 chars |
| `baseURL` | top-level `baseURL` | Absolute http(s), no userinfo/query/fragment |
| `apiKeyEnv` | top-level `apiKeyEnv` | Non-empty credential reference |
| `account` | `id` | Endpoints sharing an account share daily quota; ≤128 chars |
| `dailyQuota` | `quota.defaultDailyLimit` | 1..1,000,000 |
| `priority` | `0` | 0..100, lower first |
| `weight` | `1` | 1..100, reserved for weighted strategies |
| `requestsPerSecond` | `10` | 1..100; updated from response headers |
| `enabled` | `true` | false removes from selection |

Omitted or empty `endpoints` resolves to one endpoint that inherits `apiKeyEnv`, `baseURL` and `quota.defaultDailyLimit` (the DSH loader materializes an omitted array as `[]` before `apply` runs). At most 32 entries; duplicate ids are rejected.

## Attribution fields (key pool / settings page)

The composition above is the deployment baseline. The user-editable key pool is a
separate document (`$DSH_HOME/storages/anysearch-loop/pool.json`, v2) whose full
contract is [pool-document.md](pool-document.md). It owns the same selection
fields plus operator metadata, and is computed into the effective configuration
by `PoolService` — never by reading `process.env` or YAML in the request path.

| Field | Composition (`endpoints[]`) | Pool document v2 | Meaning |
|---|---|---|---|
| `id` | required | required | unique endpoint id; also the default `account` |
| `apiKeyEnv` | optional (inherits top-level) | required | credential reference, never the value |
| `baseURL` | optional (inherits top-level) | optional (inherits plugin `baseURL`) | AnySearch-compatible service the key belongs to (服务归属) |
| `account` | optional (defaults to id) | optional (defaults to id) | quota ownership; same account shares the daily ledger |
| `dailyQuota` | optional (inherits `quota.defaultDailyLimit`) | optional (same default) | per-account daily limit for the local estimate |
| `priority` | 0..100, default 0 | 0..100, default 0 | selection order, lower first |
| `enabled` | boolean, default true | boolean, default true | `false` removes the endpoint from selection |
| `label` | — | optional ≤64 chars | operator-facing source label (主邮箱/渠道/负责人) |
| `note` | — | optional ≤200 chars | free-form note; must not contain key material |

Rules:

- Field bounds/regexes come from `src/endpoint-rules.ts` and are shared by
  `config.ts`, `pool-schema.ts` and `settings.ts`; do not duplicate them here or
  in the code.
- `label`/`note` are pool-only operator metadata; the composition schema does
  not accept them (fail loud on unknown fields).
- The pool document wins over the composition when it contains endpoints; other
  composition-owned budgets/timeouts/state paths can never be changed from the
  page (see [pool-document.md](pool-document.md) §4/§5).
- Saving the pool must not modify the DSH profile and must not store key values.

## Pool

| Field | Default | Rules |
|---|---|---|
| `strategy` | `round-robin` | `round-robin` / `least-used` / `latency` |
| `maxAttempts` | `3` | 1..10 |
| `maxConcurrentPerEndpoint` | `4` | 1..32 |
| `maxConcurrent` | `32` | 1..128 |
| `requestTimeoutMs` | `20000` | 1000..55000; legacy fallback when `searchRequestTimeoutMs` / `extractRequestTimeoutMs` are omitted |
| `searchRequestTimeoutMs` | `20000` | 1000..55000; per-attempt timeout for search and discovery |
| `extractRequestTimeoutMs` | `45000` | 1000..55000; per-attempt timeout for extract |
| `operationBudgetMs` | `55000` | 1000..59000; must be > `searchRequestTimeoutMs` and `extractRequestTimeoutMs` |
| `retryBaseDelayMs` | `200` | 10..10000 |
| `retryMaxDelayMs` | `2000` | 100..60000 |
| `respectRetryAfter` | `true` | Honor Retry-After / X-Ratelimit-Reset |

## Recovery

| Field | Default | Rules |
|---|---|---|
| `mode` | `on-demand` | `off` / `on-demand` / `interval` |
| `intervalMs` | `900000` | 60000..86400000 |
| `minProbeIntervalMs` | `60000` | 1000..86400000 |
| `probeQuery` | `anysearch quota probe` | Non-empty, ≤500 characters |
| `probeMaxResults` | `1` | 1..10 |
| `maxProbesPerRound` | `1` | 1..5 |
| `maxProbeConcurrency` | `3` | 1..8; probes one explicit batch round (`endpointIds`) may run at once; forwarded to the core |
| `failureRetry` | `true` | Host-side watchdog: re-probe endpoints whose last real call failed; disabled by `mode: 'off'` |
| `failureRetryMs` | `300000` | 60000..3600000; per-endpoint interval between automatic failure retries (default 5 min) |

## Quota / State / HTTP

| Field | Default | Rules |
|---|---|---|
| `quota.defaultDailyLimit` | `1000` | 1..1,000,000 |
| `quota.anonymousDailyLimit` | `1000` | 1..1,000,000 |
| `quota.persist` | `true` | false = memory only |
| `state.file` | `$DSH_HOME/storages/anysearch-loop/quota-state.json` | Absolute path or null |
| `state.flushIntervalMs` | `1000` | 100..60000 |
| `http.proxyUrl` | `null` | null = env proxy |
| `http.noProxy` | `null` | null = env NO_PROXY |
| `http.extraCaFile` | `null` | Absolute PEM path |
| `http.connectTimeoutMs` | `10000` | 1000..30000 |
| `http.maxResponseBytes` | `4194304` | 65536..33554432 |
| `http.maxExtractContentChars` | `1000000` | 1000..10000000 |

## Cross-field validation

- `operationBudgetMs` must be greater than `requestTimeoutMs`, `searchRequestTimeoutMs`, and `extractRequestTimeoutMs`.
- `providerId` and `fetchProviderId` must match `^[a-z][a-z0-9-]*$`.
- Same-`account` endpoints should use the same `dailyQuota`. If they differ, `resolveConfig` normalizes the account limit to the minimum and emits a warning (logged by TS and exposed in `quotaSnapshot.warnings`); plugin startup is not failed for this benign mismatch.
- `http.extraCaFile` must be an absolute path when provided.
- Rejected values throw at plugin load with a message naming the field.
