# Quota Model (v1)

## Why it is estimated

AnySearch's public API exposes no account-usage endpoint. Observed successful responses include only `X-Ratelimit-Limit`, `X-Ratelimit-Remaining` and `X-Ratelimit-Reset` (QPS window), not a daily quota header. The console requires sign-in. The QPS window the plugin reports is derived from the last such sample (see "Confidence and UI"); it is not authoritative live QPS.

Therefore daily remaining is a local estimate. It becomes authoritative only when the API answers HTTP 402 for that account.

## Ledger

- Key: `(account, UTC day)`. Default `account = endpoint id`.
- `limit`: configured `dailyQuota`; same-account endpoints should agree. On mismatch use the minimum and emit a warning (do not fail startup).
- `used` increments only for chargeable successes:
  - search: upstream response `data.results` is non-empty (results later dropped because their URL is not a citeable HTTP(S) URL still count as a returned result);
  - extract: success with non-empty content (after the configured content cap);
  - batch: each successful non-empty item;
  - capabilities/domains/sub-domains: never.
- `estimatedRemaining = limit.saturating_sub(used)`.
- 402: set `exhausted = true`, `remaining = 0`, `confidence = authoritative`, record `last402At` and `exhaustedUntil` = next UTC midnight. **Do not fabricate `used = limit`**: `used` remains the local metered count; `exhausted` is the authoritative signal.
- Recovery (probe success or new quota): clear `exhausted`; `used` and `estimatedRemaining` resume from the local count. This can overestimate remaining if external usage occurred; the next 402 corrects it.
- Day rollover (UTC 00:00): `used = 0`, clear exhaustion, keep endpoint health.
- Clock injection is required for tests; production uses `OffsetDateTime::now_utc()`.

## Probe modes

- **Automatic/pool recovery probe** (`quotaSnapshot({ probe: true })` without `endpointId`): only endpoints classified non-healthy are considered; healthy endpoints are skipped because they have nothing to recover.
- **Targeted forced probe** (`{ probe: true, endpointId, force: true }`): the settings page's "探活" action. It executes even when the endpoint is healthy or has latched `auth_failed`, bypasses the 60s minimum interval, and is a real search call. Disabled endpoints and a busy probe round return `skipped: true` without a request. A successful forced probe clears `auth_failed`.
- `skipped: true` is not a quota failure; it means the probe was not executed. Only `quota_exhausted` (HTTP 402) is authoritative exhaustion.
- Targeted probes require a configured credential (the host checks presence without reading the value); a missing credential is rejected before the engine runs, so an anonymous success cannot be mistaken for a valid key.

## Explicit batch probe (v0.4.0)

`quotaSnapshot({ probe: true, endpointIds })` (or `probe` with the same options) probes one explicit endpoint list in a single round.

- **Force semantics**: every listed endpoint is probed even when it is healthy, `auth_failed`, cooling down, or inside the 60s minimum interval; `maxProbesPerRound` does not apply.
- **Ordered results**: `probe[]` keeps the requested order and always has one entry per requested id; a disabled endpoint is `skipped: true` (`invalid_request`) and sends no request.
- **`skipped: true` means "not executed"**, never that upstream answered 402: a busy probe round skips every requested id (`rate_limited`), and an exhausted budget or cancellation skips the remaining ids (`rate_limited`/`aborted`).
- **Bounded concurrency**: at most `recovery.maxProbeConcurrency` probes (default 3, 1..8) run at once; each still takes the global concurrency permit and its per-endpoint token bucket.
- **Accounting unchanged**: a successful non-empty probe consumes 1 chargeable call, failures and 402 consume none. Probes stay out of the host daily call counters, so a batch round never inflates "calls today".

## Counting details

| Operation | Counts when | Notes |
|---|---|---|
| `/v1/search` | HTTP 200, `code = 0`, non-empty upstream `data.results` | Empty results are free per pricing docs; results dropped for a non-citeable URL still count because upstream returned them |
| `/v1/extract` | HTTP 200, `code = 0`, non-empty `content` | Failed/invalid extraction is free |
| `/v1/domains` | never | Free discovery |
| `/v1/sub-domains` | never | Free discovery |
| batch | per successful non-empty item | Independent quota evaluation per item |
| 402/429/4xx/5xx/timeout | never | Failed requests use no quota |

Chargeability is decided from the upstream payload before any local filtering or truncation: a response that returned results is billed by AnySearch even if the plugin later drops those results (for example a URL that is not absolute HTTP(S)).

## Persistence

`state.json` v1 stores `version`, `day`, `updatedAt`, `accounts` and endpoint health hints. It contains no keys, queries, response bodies or full URLs. Writes are atomic (temp + rename) and debounced by `state.flushIntervalMs`; 402 triggers an immediate flush. A per-state lock file prevents two processes from clobbering each other; if the lock is unavailable, the core surfaces a warning through `warnings()` (the host logs it) and runs in memory-only mode.

### `stateMode` (degraded persistence visibility)

`QuotaSnapshot.stateMode` is always present (Phase 2 additive field):

- `file`: `quota.persist = true` and the core opened the state file and acquired its lock; this is the normal durable ledger.
- `memory`: persistence is disabled, the state-file lock is unavailable, or the state path cannot be used. The local daily `used` count is **not persisted and can reset** (for example on the next process start), so `estimatedRemaining` may be **overstated** relative to reality. The snapshot must therefore be presented as degraded, never silently hidden; `anysearch_quota` renders an explicit `Storage: memory (degraded)` line and `warnings()` carries the reason.

This field changes visibility only; it does not make the daily number authoritative. Only HTTP 402 is authoritative exhaustion.

## Confidence and UI

- `estimated`: normal local metering.
- `authoritative`: after a 402 for the account; remaining is 0 until reset or successful recovery.
- `mixed`: some accounts are 402-authoritative while others are local estimates. The `anysearch_quota` first line must say `mixed` explicitly and must not summarize the snapshot as fully authoritative or fully estimated.
- QPS remaining is separate. It is **derived from the last `X-Ratelimit-*` sample**: the sample's `remaining` minus the calls the plugin issued after that sample, saturating at zero (reset follows the sampled reset instant while it is in the future, otherwise a local estimate). A sample that provably predates the retained one is ignored, so the derived value never jumps backwards to a stale observation: an earlier reset window, or a higher `remaining` within the same window, is stale because remaining only decreases inside a window. It is a derived observation and **must never be described as authoritative live QPS**; before any sample the snapshot omits `rateLimit` rather than presenting a configured-bucket value. `X-Ratelimit-*` values themselves are authoritative only at sampling time.
- `warnings`: optional strings for normalized configuration (for example, same-account daily quota mismatch reduced to the minimum). Never contains secrets or query text.
- The `anysearch_quota` renderer must explain this distinction; never claim exact account usage.
