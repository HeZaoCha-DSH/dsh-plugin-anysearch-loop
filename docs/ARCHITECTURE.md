# Architecture

Status: this document describes the v0.1 target architecture. Module names, DTOs and persistence formats are contractual (see [contracts/](contracts/)); source files were landing during Phase 2 and this document is updated as code lands.

> **Quota honesty:** AnySearch exposes no account-usage endpoint. The daily remaining value is a **local estimate**; HTTP 402 is the only **authoritative exhaustion** signal. `X-Ratelimit-*` headers are the only QPS observation, and they are authoritative only at sampling time: the QPS window the plugin reports is **derived from the last sample** (minus locally issued calls) and is not authoritative. No architecture component may present either estimate as authoritative usage.

## 1. Goals and constraints

- Preserve the complete DSH-facing surface of `[@anysearch/anysearch-dsh](https://github.com/anysearch-team/anysearch-dsh)` v0.1.8 (tool names, schemas, validation, rendering).
- Survive 402 / 429 / 5xx / timeout by rotating across endpoints and accounts instead of failing the user's search.
- Keep quota accounting, pool selection, retry, rate limiting and persistence deterministic and testable.
- Never leak credentials, query text, full URLs or 402 bodies.
- Keep the TypeScript layer thin enough that DSH compatibility is a TS concern only.
- Report quota honestly: estimates are labeled estimates; 402 is authoritative exhaustion.

## 2. Runtime placement

```mermaid
flowchart LR
  subgraph HOST["DSH Cordis context (Electron Node mode)"]
    TOOLS["ctx.tools"]
    WEB["ctx.web"]
    CRED["ctx.credentials"]
    LOG["ctx.logger"]
    FX["ctx.effect / lifecycle"]
  end

  subgraph TS["TypeScript adapter - src/"]
    IDX["index.ts (name / inject / apply)"]
    CFG["config.ts"]
    NAT["native.ts"]
    ENG["engine.ts (Engine interface + adapter)"]
    PROV["provider.ts / fetch-provider.ts"]
    TOOL["tools/search, batch, capabilities, quota"]
  end

  subgraph NATIVE["Native addon"]
    NAPI["anysearch-napi (cdylib, N-API 10)"]
  end

  subgraph CORE["anysearch-core (Rust library, no unsafe)"]
    PROTO["protocol"]
    QUOTA["quota"]
    POOL["pool"]
    RATE["ratelimit"]
    CIRC["circuit / health"]
    RETRY["retry"]
    PROBE["probe"]
    STATE["state"]
    TRANSPORT["http / Transport"]
    ORCH["engine / batch / snapshot"]
  end

  API["AnySearch-compatible endpoints"]

  IDX --> CFG
  IDX --> ENG
  IDX --> PROV
  IDX --> TOOL
  TOOL --> ENG
  PROV --> ENG
  ENG --> NAT
  NAT --> NAPI
  NAPI --> CORE
  ORCH --> PROTO
  ORCH --> QUOTA
  ORCH --> POOL
  ORCH --> RETRY
  ORCH --> STATE
  RETRY --> TRANSPORT
  ORCH --> TRANSPORT
  PROBE --> ORCH
  POOL --> CIRC
  POOL --> RATE
  TRANSPORT --> API
  IDX -.-> TOOLS
  PROV -.-> WEB
  ENG -.-> CRED
  IDX -.-> LOG
  IDX -.-> FX
```

## 3. Why this split

- Cordis requires a JS/TS plugin module. Pure Rust cannot register DSH tools or providers, so the host-facing layer must remain TypeScript.
- Quota, pool, retry, cancellation and persistence are stateful and concurrency-sensitive. Keeping them in Rust gives deterministic locking, bounded queues, an injectable clock/transport for tests, and no event-loop stalls.
- TypeScript owns only host contracts and presentation, which is where DSH compatibility matters.
- N-API is ABI-stable in the Electron Node host (verified Node 24.21 / N-API 10, see [TOOLCHAIN-SPIKE.md](TOOLCHAIN-SPIKE.md)). A Rust sidecar remains a documented fallback and can reuse `anysearch-core` unchanged.
- Decision record: [ADR/0001-rust-core-napi.md](ADR/0001-rust-core-napi.md).

## 4. Component map

### 4.1 TypeScript adapter (`src/`)

| Module | Responsibility | Must not |
|---|---|---|
| `index.ts` | `name` / `inject` / `Config` / `apply`; conflict detection; lifecycle entry; delegation only (ARCH-3 target: ≤120 lines) | Contain HTTP, quota or pool logic |
| `bootstrap.ts` | Composition root (ARCH-3): build PoolService/engine holder/observable engine/HTTP route, register lifecycle effects; takes engine/pool factories as test seams | Read configuration defaults or bypass `resolveConfig` |
| `endpoint-rules.ts` | Single source of truth for endpoint id/reference/account/baseURL/priority/quota/label/note rules and bounds; dependency-free (also imported by the browser half) | Import Node builtins, Cordis, or the host layer |
| `config.ts` | Schemastery schema plus `resolveConfig` cross-field validation, defaults, and `toCoreConfig` projection | Read environment variables; re-declare endpoint rules |
| `native.ts` | Platform/arch path resolution, `createRequire` loading of `native/<platform>-<arch>/anysearch_core.node`, construction, `cancel/flush/shutdown` | Implement business rules |
| `native-engine.ts` | N-API `Engine` implementation: validates/normalizes DTOs, maps native errors, resolves credentials per operation | Cache credentials or trust native JSON blindly |
| `errors.ts` | Decodes the `AnySearchError:<code>:<json>` envelope, normalizes errors, maps them to `WebError` | Include raw native messages unredacted |
| `credentials.ts` | Per-operation `ctx.credentials.resolve` map (placeholder rejection, disabled endpoints skipped) | Cache or persist secrets |
| `engine.ts` | Frozen `Engine` interface and canonical DTO types | Leak raw `Error` to tools |
| `engine-holder.ts` | `SwappableEngine`: await pool refresh, compare signature, serialize one rebuild, fall back to the previous config on failure | Rebuild per request or leak a disposed engine |
| `observable-engine.ts` | Telemetry decorator: attribute calls, async `onFlush`, `onFailure`, never reshape errors | Fail a request because an observability hook threw |
| `telemetry.ts` / `telemetry-persister.ts` | Bounded per-endpoint call ring + daily counters; async coalescing atomic persistence | Record query/URL/body/key material; block the request path on disk I/O |
| `pool-schema.ts` / `pool-store.ts` / `pool-service.ts` | Key-pool document v2 (pool.json), atomic CAS persistence, source priority and TTL refresh | Store key values; let the page change composition-owned budgets |
| `pool-api.ts` | `/api/anysearch-loop/*` route: admission fence, pool GET/POST (including the live `status[]`), key write/remove, telemetry read, single and batch (`all`) recovery probes | Echo a credential value or bypass the kernel admission fence |
| `probe-watchdog.ts` | Host-side failure re-prober: reads the core snapshot, re-probes endpoints whose last real call failed at most every `recovery.failureRetryMs` (5 min), bounded per round, timer `unref()`ed and stopped before engine flush/shutdown | Probe when nothing failed; retry cooling-down/exhausted-before-reset endpoints; log secrets or throw from the timer |
| `provider.ts` / `fetch-provider.ts` | `ctx.web` registration, `WebError` mapping, result mapping | Parse vendor errors that are not DTO-safe |
| `tools/search.ts`, `batch.ts`, `capabilities.ts` | Preserve upstream tool names/schemas/rendering; add optional `endpointId` | Change required fields or output shape |
| `tools/quota.ts` | `anysearch_quota` snapshot rendering with honest confidence labels | Claim authoritative daily usage |
| `client/**` | Browser half for the settings page (`settings.section` id `anysearch-loop`); one 60 s visibility-aware status poll, no key material, ≤96 KB bundle | Require anything beyond the shell-provided React |
| `scripts/build-client.mjs` etc. | TS build, native build/copy, client bundle with explicit module list and size budget, package checks | Emit stale artifacts |

### 4.2 Native binding (`crates/anysearch-napi`)

One class, `AnySearchCore`, with methods from [contracts/napi-api.md](contracts/napi-api.md): constructor takes resolved config JSON; every operation takes request JSON plus a credential map keyed by endpoint id; `cancel(requestId)`, `flush()`, `shutdown()`. All nested payloads are JSON strings for ABI stability and lossless round-trips. No business logic lives here, and no panic may cross the FFI boundary.

### 4.3 Rust core (`crates/anysearch-core`)

| Module | Responsibility |
|---|---|
| `config` | Parse and validate resolved core config; defaults for core-only fields; never holds secrets |
| `error` | `CoreError` taxonomy, redaction, stable codes |
| `time` | `Clock` abstraction; production UTC clock |
| `http` | `Transport` trait, `ReqwestTransport`, request/response types, timeouts, proxy/CA, response bounds |
| `protocol` | Strict AnySearch envelope and payload validation for search/extract/domains/sub-domains |
| `quota` | `(account, UTC day)` ledger, chargeable rules, 402 authority, rollover |
| `ratelimit` | `X-Ratelimit-*` and `Retry-After` parsing, per-endpoint token bucket |
| `circuit` | Consecutive failures, open/half-open cooldown |
| `pool` | Eligibility filter, strategy selection (round-robin / least-used / latency), account grouping |
| `retry` | Error matrix, exponential backoff with full jitter, total operation budget |
| `probe` | Recovery probes: on-demand / interval rounds, explicit `endpointIds` batch rounds with bounded concurrency, global mutex and min-interval guard |
| `state` | Atomic snapshot, lock file, corrupt/rollover recovery, versioning |
| `engine` | `Arc<Engine>`: operation orchestration, failover loop, retry decisions, request/cancellation registry, quota charging, state snapshots |
| `batch` | Bounded fan-out, order preservation, per-item errors |
| `snapshot` | Quota/health snapshot DTO |

The core crate is `#![forbid(unsafe_code)]` and has no DSH/Cordis dependency.

## 5. Request lifecycle

### 5.1 Search with failover

```mermaid
sequenceDiagram
    autonumber
    participant Tool as anysearch_search
    participant Adapter as Engine adapter
    participant Napi as anysearch-napi
    participant Core as anysearch-core
    participant Pool as pool + circuit
    participant Http as Transport
    participant Api as AnySearch endpoint

    Tool->>Adapter: execute(args, signal)
    Adapter->>Adapter: resolve credentials per call
    Adapter->>Napi: search(requestJson, credentialsJson, requestId)
    Napi->>Core: search(OperationRequest)
    Core->>Pool: select eligible endpoint
    Pool-->>Core: endpoint A
    Core->>Core: acquire global permit + per-endpoint lease
    Core->>Http: POST /v1/search (timeout + signal)
    Http->>Api: request
    alt 2xx valid envelope, non-empty results
        Api-->>Http: 200 results + X-Ratelimit-*
        Http-->>Core: response
        Core->>Core: record chargeable success
        Core-->>Napi: SearchResult JSON
        Napi-->>Adapter: JSON string
        Adapter-->>Tool: canonical value + quota hint
    else 402
        Api-->>Http: 402 (body discarded unparsed)
        Http-->>Core: status only
        Core->>Core: mark account exhausted, flush state
        Core->>Pool: rotate to endpoint B
        Pool-->>Core: endpoint B
        Core->>Http: retry against endpoint B within budget
        Http->>Api: request
        Api-->>Http: 200 results
        Core-->>Napi: SearchResult JSON
    else 429 / 5xx / timeout
        Api-->>Http: error
        Http-->>Core: error
        Core->>Core: classify, backoff with jitter or rotate
        Core->>Pool: next attempt within maxAttempts
    end
```

Order guarantees:

1. Credential resolution happens per operation, before the native call; the map is never persisted.
2. The pool selection policy filters ineligible endpoints first (disabled, exhausted account, auth-failed, circuit open, no QPS token) and only then applies the strategy.
3. A chargeable success is recorded only after a validated response; cancellation and failures never increment usage.
4. 402 responds by rotating to a different account; if none remains, the error carries the next UTC reset time.
5. Before the native call, `SwappableEngine.ready()` awaits the pool service's TTL refresh and rebuilds once when the effective endpoint set changed (settings save or external `pool.json` write). The rebuild is serialized; a failed rebuild keeps the previous configuration and never fails the user's request because of a bad pool document.

### 5.2 Batch

`anysearch_batch_search` validates all 1–5 items before sending any request, issues them concurrently under the global semaphore, preserves input order, and keeps independent successes when individual items fail. Each successful non-empty item is charged separately.

### 5.3 Cancellation

The adapter registers `exec.signal` with `core.cancel(requestId)`. The core keeps a short-lived registry of per-operation cancellation tokens, removes entries on every completion path, aborts the in-flight `reqwest` request, and returns `aborted` without recording quota. A cancelled operation must reach quiescence: no retry, no state write claiming success, no leaked task.

## 6. Quota and rate limiting

### 6.1 Ledger

- Key: `(account, UTC day)`. Default `account` is the endpoint id; endpoints that share an account share daily quota.
- `limit` comes from endpoint `dailyQuota` or `quota.defaultDailyLimit`; same-account mismatch uses the minimum and warns.
- `used` increments only for chargeable successes.
- `estimatedRemaining = limit.saturating_sub(used)`.
- Day rollover at UTC 00:00 resets `used` and clears exhaustion, while endpoint health hints are retained.

### 6.2 Chargeable rules

| Operation | Counts when | Notes |
|---|---|---|
| `POST /v1/search` | HTTP 200, `code = 0`, non-empty `results` | Empty results are free per AnySearch pricing |
| `POST /v1/extract` | HTTP 200, `code = 0`, non-empty `content` | Failed/invalid extraction is free |
| `GET /v1/domains` | never | Free discovery |
| `GET /v1/sub-domains` | never | Free discovery |
| batch | per successful non-empty item | Independent charge per item |
| 402 / 429 / 4xx / 5xx / timeout / abort | never | Failed requests use no quota |

### 6.3 Confidence

```mermaid
stateDiagram-v2
    [*] --> Estimated
    Estimated --> Authoritative: HTTP 402 for the account
    Authoritative --> Estimated: UTC midnight rollover
```

- `estimated`: normal local metering. It can over- or under-count when calls are made outside the plugin, from another machine, or under clock skew.
- `authoritative`: after a 402 the account's remaining is zero until the next UTC reset. This is the only authoritative daily signal.
- QPS remaining is separate: it is **derived from the last `X-Ratelimit-*` sample** minus the calls issued after that sample (saturating at zero), with the sampled reset instant reused while it is still in the future. It is a derived observation, **not authoritative live QPS**; without a sample the snapshot omits `rateLimit`.

### 6.4 Rate limiting

Per-endpoint token bucket seeded from `requestsPerSecond` and tightened by response headers. The bucket only paces local calls: the QPS window reported in the snapshot is the derived last-sample value described in [6.3](#63-confidence), never an authoritative live value. A 429 honors `Retry-After` (seconds or HTTP-date) and `X-Ratelimit-Reset`; if the required wait exceeds the remaining operation budget, the pool rotates instead of sleeping. A global Tokio semaphore bounds in-flight requests; `maxConcurrentPerEndpoint` is enforced by the pool lease counter. When capacity (per-endpoint concurrency or a zero QPS window) is temporarily saturated, the engine polls `next_available_in` within the operation budget and retries; when the wait cannot fit, it returns `rate_limited` with `retryAfterMs` instead of failing as `internal`.

## 7. Endpoint pool and failover

### 7.1 Eligibility

An endpoint is selectable only if: enabled, its account is not exhausted for the current UTC day, it is not auth-failed, its circuit is not open, and its QPS bucket has a token. The pool filters first and applies the strategy second, so a high-priority but unavailable endpoint cannot starve a usable one.

### 7.2 Strategies

| Strategy | Behavior | When useful |
|---|---|---|
| `round-robin` (default) | Rotates through eligible endpoints in priority/order | Even distribution, simple reasoning |
| `least-used` | Prefers the endpoint with the lowest in-flight/attempt count | Avoid hammering one key |
| `latency` | Prefers lowest latency EWMA | Latency-sensitive deployments |

`priority` (0..100) orders candidates; lower first. `weight` is reserved for future weighted strategies.

### 7.3 Error matrix

| Condition | Retry | Rotate | Notes |
|---|---|---|---|
| `aborted` | no | no | Caller cancellation |
| 400 / 415 / local validation | no | no | Bad request; retry would repeat the error |
| 401 / 403 | no | yes | Mark endpoint auth-failed for process lifetime |
| 402 | no | yes (different account) | Body discarded; account marked exhausted |
| 429 | within budget if Retry-After fits | yes otherwise | Never sleep past operation budget |
| 5xx / 502 / invalid envelope / `code != 0` | bounded | yes | Exponential backoff with full jitter |
| DNS / connect / TLS / reset | bounded | yes | Classified as `network_error` |
| connect/request/total timeout | bounded | yes | Distinct `timeout` code |
| serialization / state / binding | no | no | `internal` |
| capacity saturated (per-endpoint concurrency or zero QPS window) | bounded poll/cooldown wait | no | returns `rate_limited` + `retryAfterMs` when the wait exceeds the budget |

Every error carries `attempts` (actual HTTP attempts). The full taxonomy is [contracts/error-taxonomy.md](contracts/error-taxonomy.md).

### 7.4 When all accounts are exhausted

The operation fails with `quota_exhausted`, including the next UTC reset time. Recovery options are described in section 8. Because the estimate is local, an "exhausted" account can still be probed successfully (the ledger may have over-counted); that is why probing exists.

## 8. Recovery probing

```mermaid
sequenceDiagram
    autonumber
    participant Trigger as anysearch_quota / interval / on-demand
    participant Probe as probe coordinator
    participant Pool as pool
    participant Http as Transport
    participant Api as AnySearch

    Trigger->>Probe: probe request (bounded)
    Probe->>Probe: acquire global probe mutex
    Probe->>Probe: enforce minProbeInterval per endpoint
    Probe->>Pool: pick exhausted candidate
    Pool-->>Probe: endpoint A
    Probe->>Http: POST /v1/search (probeQuery, maxResults=1)
    Http->>Api: probe request
    alt success with results
        Api-->>Http: 200 non-empty
        Probe->>Probe: charge one call, mark endpoint recovered
    else success with empty results
        Api-->>Http: 200 empty
        Probe->>Probe: recovered, no charge
    else 402
        Api-->>Http: 402 (body discarded)
        Probe->>Probe: remain exhausted until UTC reset
    end
    Probe-->>Trigger: ProbeResult[]
```

Cost and safeguards:

- A probe is a **real search request**. A successful probe with non-empty results consumes one chargeable call; empty results, 402, 429, errors and cancellation consume no quota but still use network/time.
- Modes: `off`, `on-demand` (default; probe only when no endpoint is eligible **and** at least one account is authoritatively exhausted), `interval` (timer-driven), and manual via `anysearch_quota { probe: true }`.
- Guards: one global probe mutex, per-endpoint `minProbeIntervalMs`, at most `maxProbesPerRound` probes per round, and operation budget limits. This prevents probe storms and surprise quota consumption.
- The tool output must state when a probe consumed quota.

## 9. State and persistence

- Path: configured by `state.file`; default `$DSH_HOME/storages/anysearch-loop/quota-state.json` (the config contract is authoritative for the default path).
- Schema version 1: `version`, `day`, `updatedAt`, `accounts` (limit, used, exhaustedAt, last402At), endpoint health hints (lastSuccessAt, lastErrorKind, latencyEwmaMs). No keys, queries, response bodies or full URLs.
- Writes are atomic (temp file + rename), debounced by `state.flushIntervalMs`, forced on 402 and on `flush()`. Unix permissions are 0600.
- A per-state lock file prevents two processes from clobbering each other. If the lock is unavailable, the core surfaces a warning through `warnings()` (the host logs it) and runs in memory-only mode; the snapshot reports `stateMode: "memory"` because used calls may be under-counted, so the remaining estimate can be too high (never claim otherwise).
- A corrupt or future-version file is quarantined (renamed to `*.corrupt-<timestamp>`) and rebuilt. The plugin never silently trusts an unreadable ledger.

### Key-pool document (settings page)

The user-editable key pool is a separate plugin-owned document:
`$DSH_HOME/storages/anysearch-loop/pool.json` (schema v2; contract in
[contracts/pool-document.md](contracts/pool-document.md)). It is not part of the
DSH profile and never contains key values — only credential references plus
operator metadata (`account`, `baseURL`, `label`, `dailyQuota`, `priority`,
`enabled`).

- **Source priority** (computed only by `PoolService`): `pool.json` with at least
  one endpoint → `ctx.anysearchPool` compatibility settings service →
  composition `endpoints` → top-level default endpoint.
- **Persistence**: atomic (unique temp file + rename) and CAS-guarded by
  `revision`; a stale save returns `409` instead of overwriting a newer one.
- **Freshness**: the request path performs no synchronous FS. `PoolService`
  refreshes asynchronously with a short TTL (≈1 s), so a save applies on the next
  operation and an external writer is observed after the TTL; the engine holder
  rebuilds once when the signature changes.
- **Failure isolation**: a corrupt/invalid/`version > 2` document keeps the last
  good snapshot and surfaces a warning; it cannot brick startup or a search.
- **Boundary**: only the endpoint list and strategy are overridable; budgets,
  timeouts, provider ids and state paths remain composition-owned.
- Key values travel only through `ctx.credentials.set` (write-only seam); `GET`
  reports presence as a boolean and never reads a key back.

## 10. Concurrency model

- One `Arc<Core>` per plugin instance (per native addon instance).
- `parking_lot::Mutex` protects short in-memory state (quota, health, cursor) and is never held across `await`.
- `tokio::sync::Semaphore` bounds global in-flight requests; per-endpoint `maxConcurrentPerEndpoint` is enforced by the pool lease (in-flight counter).
- Per-operation `CancellationToken`; `cancel(requestId)` removes the token; every completion path removes the registry entry.
- The request registry is a short-lived `parking_lot::Mutex<HashMap<RequestId, CancellationToken>>`.
- State persistence runs inline after successful operations with interval-based debounce (no background writer task); `flush()` forces a write during plugin disposal; `shutdown()` cancels in-flight tokens, waits briefly for them to settle, then flushes.
- Telemetry persistence is a separate async writer (`TelemetryPersister`): the request path only marks dirty, at most one write is in flight with one collapsed pending snapshot, and `flush()` is awaitable on disposal. A write failure is warned once and never fails a request.
- Pool refresh/rebuild: `PoolService.refresh()` is the only place that touches `pool.json` metadata on the request path, with a TTL; `SwappableEngine` serializes rebuilds, and its signature read is an in-memory compare. No synchronous FS call exists on the search path (enforced by the architecture guard test).
- The interval recovery timer is owned by `ctx.effect` on the TS side; probes and state flushes run inline within operations and observe the operation cancellation token.
- No unbounded `spawn`; operation count is bounded by DSH tool calls, `maxConcurrent`, `maxConcurrentPerEndpoint`, and probe guards.

## 11. Error flow

```mermaid
flowchart LR
  H["HTTP / transport / local validation"] --> E["CoreError { code, endpoint, status, retryAfter, requestId, attempts }"]
  E --> R{"operation result"}
  R -->|success| J["JSON DTO"]
  R -->|failure| S["N-API error string: AnySearchError:<code>: ..."]
  S --> A["AnySearchError (TS)"]
  A --> W["WebError (providers)"]
  A --> T["structured tool error (tools)"]
```

402 is special: the body is discarded before classification; the error carries status, `request_id`, retry-after and reset time only. No component downstream may log the body.

## 12. Security boundaries

- Credentials enter only through `ctx.credentials`, are passed per call to the native layer as a JSON map, are zeroized in Rust after use, and never touch state, logs or tool output.
- 402 bodies are treated as hostile (they may contain generated credentials) and are never parsed, logged, echoed or persisted.
- base URLs must be absolute http(s) with no userinfo/query/fragment; TLS verification cannot be disabled; extra CAs come only from explicit config.
- Redirects are not followed; a cross-origin redirect is not silently retried.
- Logs use a strict field allow-list: endpoint id, host, status, `request_id`, error code, attempts, duration.
- The state file contains counts and health hints only; it is written atomically with restrictive permissions.
- The key-pool document contains references and operator metadata only (never key values). The settings route runs the kernel admission fence, allows writing only references already present in the pool, and never echoes a stored value; `label`/`note` reject key-material markers. A per-endpoint `baseURL` is validated by the shared endpoint rules (absolute http(s), no userinfo/query/fragment), so the settings page cannot become an SSRF surface.
- Logs use a strict field allow-list: endpoint id, host, status, `request_id`, error code, attempts, duration; pool events additionally allow `event`, `revision`, `code` and field paths — never rejected values, key material, query text or full URLs.
- Dependencies are locked and checked with `cargo deny` / `cargo audit` / pnpm audit.

## 13. Build and distribution

```text
pnpm build
  -> build:ts   tsc -p tsconfig.json          -> lib/
  -> build:native  cargo build --release      -> crates/anysearch-napi/target/release/*.node
                   copy to native/<platform>-<arch>/anysearch_core.node
  -> build:client  scripts/build-client.mjs   -> client.js (explicit module list, <=100,000 bytes)
```

- `lib/` and `native/**/*.node` are not committed; CI builds and publishes platform artifacts.
- `client.js` is generated from `src/client/**` plus the shared `pool-schema`/`endpoint-rules` modules; the build fails on a missing/stale input, module syntax, parse error or budget overrun. `package:check` and the DSH contract check must verify presence, size and loader shape.
- Target matrix: `win32-x64`, `linux-x64`, `darwin-arm64`, `darwin-x64`.
- A missing native binary must produce an actionable load error naming the platform, expected path and build command; the plugin must not fall back to a hidden JS implementation.
- Package contents: `lib` (JS + declarations), `native` binaries, `cordis.patch.yml`, `migration`/, `locale`/, docs, README, LICENSE, NOTICE.

## 14. Extensibility seams

| Seam | Swap | Why it matters |
|---|---|---|
| `Transport` trait | reqwest → test transport or another stack | Deterministic integration tests; future HTTP stacks |
| `Clock` trait | UTC clock → fake clock | Cross-day and reset tests |
| `StateStore` abstraction (file-backed; `None` = memory-only) | future DSH-storage backend behind the same `flush/load` surface | Persistence is isolated from the engine |
| `Engine` interface | N-API adapter → sidecar or in-process JS engine | Tests and fallback binding reuse the tool layer |
| Operation/transport seams | AnySearch-compatible endpoints share the same `/v1/*` contract; a future non-AnySearch adapter would implement the operation layer | v1 does not add a per-endpoint protocol field |
| Provider ids in config | rename providers without code changes | Avoid collisions with other AnySearch plugins |

## 15. Known limitations

1. **Daily quota is a local estimate.** AnySearch does not expose account usage. Only 402 is authoritative exhaustion; `X-Ratelimit-*` is authoritative only at sampling time, and the reported QPS window is derived from the last sample. The ledger can over- or under-count (calls outside the plugin, other machines, clock skew, memory-only fallback when the state lock is unavailable).
2. Same-account endpoints share quota; a misconfigured per-endpoint `dailyQuota` can distort the estimate (the core uses the minimum and warns).
3. A successful probe is a real billed call when it returns non-empty results; users must be told before probing.
4. Auth-failed endpoints stay failed for the process lifetime unless credentials rotate and the plugin reloads.
5. Native addon builds are required; an unsupported platform/<arch> cannot load the engine.
6. DSH remains in developer preview; compatibility is pinned to the package versions in this repository.
7. The estimate cannot know about calls made by other tools/processes using the same key; 402 remains the ground truth.
8. QPS remaining is **derived from the last `X-Ratelimit-*` sample** (sample remaining minus calls issued after it) and is never authoritative live QPS; before any sample the snapshot omits `rateLimit` for that endpoint rather than presenting a configured-bucket value. The derived value can be briefly optimistic while concurrent calls are in flight and is corrected by the next sample.

## 16. DSH compatibility

The plugin registers through `ctx.web` and `ctx.tools` like the upstream plugin, so once the profile selects it, the built-in `web_search` / `web_fetch` tools use AnySearch automatically. Tool names/schemas/rendering stay compatible with upstream v0.1.8; the only additions are the optional `endpointId` field and the new `anysearch_quota` tool. See [contracts/tool-surface.md](contracts/tool-surface.md) and [ANYSEARCH-PLUGIN-ANALYSIS.md](ANYSEARCH-PLUGIN-ANALYSIS.md).
