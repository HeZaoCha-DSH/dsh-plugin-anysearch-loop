# Architecture

## Runtime placement

~~~text
DSH Cordis context
  ctx.tools ─────────────┐
  ctx.web ───────────────┤
  ctx.credentials ───────┤
  ctx.effect/lifecycle ──┤
                         ▼
              TypeScript adapter (src/)
                config, providers, tools,
                credential resolution, timers
                         │ N-API JSON DTO
                         ▼
              anysearch-napi (Rust cdylib)
                         │
                         ▼
              anysearch-core (Rust library)
                protocol / pool / quota /
                rate limit / retry / probe /
                state / transport
                         │ reqwest + native-tls
                         ▼
              AnySearch-compatible endpoints
~~~

## Why this split

- Cordis requires a JS/TS plugin module. Pure Rust cannot register DSH tools or providers.
- Quota, pool, retry, cancellation and persistence are stateful and concurrency-sensitive; keeping them in Rust gives deterministic locking, bounded queues, and no event-loop stalls.
- TypeScript owns only host contracts and presentation, which is where DSH compatibility matters.
- N-API is ABI-stable in the Electron Node host (verified Node 24.21 / N-API 10).

## Rust modules

| Module | Responsibility |
|---|---|
| `config` | Parse/validate resolved core config; no secrets |
| `error` | `CoreError` taxonomy and redaction |
| `time` | `Clock` abstraction; production UTC clock |
| `http` | `Transport` trait, `ReqwestTransport`, request/response types, proxy/CA/timeouts |
| `protocol` | Strict AnySearch envelope + payload validation |
| `quota` | Account/day ledger, chargeable rules, 402 authority |
| `ratelimit` | Header parsing, token bucket, Retry-After |
| `circuit` | Consecutive failures, open/half-open cooldown |
| `pool` | Eligibility filter, strategy selection, account grouping |
| `retry` | Error matrix, backoff, total budget |
| `probe` | On-demand/interval/manual recovery probes |
| `state` | Atomic snapshot, lock file, corrupt recovery, rollover |
| `ops` | Operation orchestration (search/extract/domains/sub-domains) |
| `batch` | Bounded fan-out, order preservation, per-item errors |
| `snapshot` | Quota/health snapshot DTO |

## Concurrency model

- One `Arc<Core>` per plugin instance.
- `parking_lot::Mutex` protects short in-memory state (quota, health, cursor) and is never held across `.await`.
- `tokio::sync::Semaphore` bounds global and per-endpoint in-flight requests.
- Per-operation `CancellationToken`; `cancel(requestId)` removes the token.
- The request registry is a short-lived `parking_lot::Mutex<HashMap<RequestId, CancellationToken>>`.
- State persistence runs on a debounced task; `flush()` forces a write during plugin disposal.
- No unbounded `spawn`; operation count is bounded by DSH tool calls and the global semaphore.

## Error flow

~~~text
HTTP/transport
  → CoreError { code, endpoint, status, retryAfter, requestId, attempts }
  → operation result (success | CoreError)
  → N-API error string / JSON
  → AnySearchError
  → WebError (providers) or tool error (tools)
~~~

402 is special: body is discarded, no parsing, no logging; the account is marked exhausted and the pool rotates.

## State

`quota-state.json` v1 + lock file:

- `version`, `day`, `updatedAt`
- `accounts`: limit, used, exhaustedAt, last402At
- `endpoints`: lastSuccessAt, lastErrorKind, latencyEwmaMs

No secrets, queries or full URLs. Writes are atomic and debounced. A stale/corrupt file is quarantined and rebuilt.

## Extensibility seams

- `Transport` trait: swap reqwest for a test transport or another HTTP stack.
- `StateStore` trait: swap file persistence for DSH storage or an in-memory store.
- Endpoint `protocol` field: future non-AnySearch adapters can implement the same operation layer.
- Tool layer depends on the `Engine` interface, not on N-API, so tests and future bindings (sidecar) reuse it.
