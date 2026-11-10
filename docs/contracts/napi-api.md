# N-API Contract (v1)

The TypeScript adapter talks to `anysearch-napi` through one class: `AnySearchCore`.

All nested payloads are JSON strings to keep the ABI stable and lossless; the binding performs `serde_json` parsing and returns JSON strings.

## Constructor

`new AnySearchCore(configJson: string)`

`configJson` is the resolved core config (no secrets), exactly as defined in `docs/contracts/core-config-json.md`. Invalid config throws. The constructor is guarded by `catch_unwind` so a panic becomes a JS error, never a process abort.

## Methods

| Method | Payload | Returns |
|---|---|---|
| `search(requestJson, credentialsJson, requestId)` | `SearchRequest` + credential map | `SearchResult` JSON |
| `extract(requestJson, credentialsJson, requestId)` | `ExtractRequest` + credential map | `ExtractResult` JSON |
| `listDomains(credentialsJson, requestId)` | credential map | `DomainsResult` JSON |
| `getSubDomains(domainsJson, credentialsJson, requestId)` | string array + credential map | `SubDomainsResult` JSON |
| `batchSearch(itemsJson, credentialsJson, requestId)` | `BatchItem[]` + credential map | `BatchResult` JSON |
| `quotaSnapshot(optionsJson, credentialsJson, requestId)` | `QuotaSnapshotRequest` + credential map | `QuotaSnapshot` JSON |
| `probe(optionsJson, credentialsJson, requestId)` | `QuotaSnapshotRequest` + credential map | `ProbeResult[]` JSON (bare array; the adapter reads snapshots through `quotaSnapshot`) |
| `cancel(requestId)` | request id | void |
| `warnings()` | — | `string[]` (config/runtime warnings, never secrets) |
| `coreVersion()` | — | crate version string |
| `flush()` | — | void (async) |
| `shutdown()` | — | void (async) |

## Credential map

`credentialsJson` is `Record<endpointId, string>`. Missing entry means anonymous access. The map is passed per operation, never persisted, and zeroized in Rust after use. TS resolves values from `ctx.credentials` for every call so credential rotation applies to the next request.

## Error shape

The binding throws a JS `Error` whose `message` is exactly:

~~~text
AnySearchError:<code>:<json>
~~~

where `<json>` is a JSON object:

~~~json
{
  "code": "quota_exhausted",
  "message": "all configured AnySearch accounts are exhausted; UTC reset at 2026-11-08T00:00:00Z",
  "endpointId": "primary",
  "httpStatus": 402,
  "retryAfterMs": 12345,
  "requestId": "req_...",
  "upstreamCode": "quota_exhausted",
  "attempts": 2
}
~~~

Optional fields are omitted when absent. `<code>` appears both in the prefix and in the JSON so a cheap parser can classify without JSON parsing. The TS adapter must strip `AnySearchError:`, split at the next `:`, and `JSON.parse` the remainder; on parse failure it maps to `internal` with the raw message. The core never includes API keys, query text, full URLs, upstream error bodies, or 402 bodies in messages.

Codes: `aborted`, `invalid_request`, `auth_failed`, `quota_exhausted`, `rate_limited`, `upstream_error`, `network_error`, `timeout`, `internal`, `no_eligible_endpoint`.

`no_eligible_endpoint` means the core could not select any usable endpoint (all configured endpoints are disabled/unavailable) and no more specific code applies. It is not retried, not rotated, and maps to `WEB_PROVIDER_ERROR` on the DSH web seam. It must not be used for genuine state corruption (`internal`) or for exhausted/limited accounts (`quota_exhausted`/`rate_limited`).

`warnings()` and `coreVersion()` are synchronous. The TS adapter sanitizes them defensively (control characters replaced, one warning bounded to 200 characters, duplicates removed, at most 32 warnings surfaced) and the host logs each distinct warning once; they must never contain secrets, query text, full URLs or response bodies.

## Quota snapshot warnings

`quotaSnapshot` returns an optional `warnings: string[]` (for example, same-account daily quota mismatch normalized to the minimum). It never contains secrets or query text.

`quotaSnapshot` options are `{ endpointId?: string; endpointIds?: string[]; probe?: boolean; force?: boolean }`, and `probe` takes the same options. `endpointId` and `endpointIds` are mutually exclusive (`invalid_request`); `endpointIds` has 1..32 entries, each trimmed, non-empty and at most 64 characters, with duplicates collapsed preserving order, and every id must be configured (`invalid_request` naming `endpointIds[i]`). `quotaSnapshot` probes only with `probe: true`; `probe` always runs one round.

`force` is meaningful only with a targeted `probe: true` call:

- automatic/pool probe (`endpointId`/`endpointIds` absent): only non-healthy endpoints are considered;
- targeted forced probe (`endpointId` + `probe: true` + `force: true`): the named endpoint is attempted even when it is healthy, `auth_failed`, cooling down, or recently probed. Disabled endpoints, an occupied probe round, and exhausted budget return a `skipped: true` result instead of an empty array.

An explicit `endpointIds` list is a manual selection:

- it probes exactly those endpoints in one round, keeps the requested order, and always returns one result per requested id (duplicates collapsed to their first occurrence);
- every listed endpoint is forced: healthy, `auth_failed`, cooling down and the 60s minimum interval are bypassed, and `maxProbesPerRound` is ignored;
- a disabled endpoint returns `skipped: true` with `invalid_request` and sends no request;
- probes run with bounded concurrency `recovery.maxProbeConcurrency` (default 3, 1..8), and each still acquires the global permit and its per-endpoint token bucket;
- a busy probe round marks every requested id `skipped` (`rate_limited`, "another probe is already in progress"); an exhausted budget or cancellation marks the remaining ids `skipped` (`rate_limited`/`aborted`);
- cost semantics are unchanged (see "## Probe").

A successful forced probe clears the endpoint's process-lifetime `auth_failed` latch.

Each `probe[]` entry has `endpointId`, `recovered`, `skipped`, optional `errorCode`, `message`, and `consumedQuota`. `skipped: true` means the probe was **not executed**, not that upstream returned 402.

It also returns optional `stateMode: "file" | "memory"`:

- `file`: the daily ledger is persisted (state file opened and its lock acquired); this is the normal mode.
- `memory`: the ledger is in-memory only — persistence disabled, the state-file lock was unavailable, or the path could not be used. The local daily `used` count is not persisted and can reset (for example on restart), so `estimatedRemaining` may be overstated; it must be presented as degraded and hosts/renderers must not silently hide it.

Unknown `stateMode` values are ignored by the TS adapter so an older host keeps working with a newer core.

`EndpointQuota.rateLimit` is present only after a response header sample was received. Its values are **derived from the last `X-Ratelimit-*` sample**: `remaining` is the sample's remaining minus the calls the plugin issued after that sample (saturating at zero, capped at the window limit), and `resetAt` is the sampled reset instant while it is still in the future, otherwise a local estimate. The snapshot must never describe these values as authoritative live QPS. Before any header sample, omit `rateLimit` instead of presenting a local bucket estimate.

## Cancellation

The adapter registers `exec.signal` with `core.cancel(requestId)`. The core uses a per-operation `CancellationToken` and removes it in all completion paths. A cancelled operation returns `aborted` and never records quota usage.

## Probe

`probe` must acquire the same global semaphore and per-endpoint token bucket as normal operations. It is bounded by the operation budget and never bypasses rate limiting. A targeted forced probe additionally bypasses the recovery-health filters and the 60s minimum probe interval; it still serializes against other probe rounds and returns a skipped result when the global round is busy.

An explicit `endpointIds` batch round has the same guarantees: one probe round, `recovery.maxProbeConcurrency` probes at a time, ordered results, forced per-endpoint semantics (health, `auth_failed`, cooldown and the minimum interval ignored, `maxProbesPerRound` ignored), and `skipped: true` for disabled, busy-round and budget/cancellation cases. A successful non-empty probe consumes one chargeable call; failures and 402 consume none. Probes never enter the host daily call counters.
