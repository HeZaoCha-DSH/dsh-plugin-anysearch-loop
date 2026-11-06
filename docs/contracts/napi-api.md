# N-API Contract (v1)

The TypeScript adapter talks to `anysearch-napi` through one class: `AnySearchCore`.

All nested payloads are JSON strings to keep the ABI stable and lossless; the binding performs `serde_json` parsing and returns JSON strings. Errors are thrown as JS `Error` with a stable prefix or as `AnySearchError` after the adapter maps them.

## Constructor

`new AnySearchCore(configJson: string)`

`configJson` is the resolved core config (no secrets). Invalid config throws.

## Methods

| Method | Payload | Returns |
|---|---|---|
| `search(requestJson, credentialsJson, requestId)` | `SearchRequest` + credential map | `SearchResult` JSON |
| `extract(requestJson, credentialsJson, requestId)` | `ExtractRequest` + credential map | `ExtractResult` JSON |
| `listDomains(credentialsJson, requestId)` | credential map | `DomainsResult` JSON |
| `getSubDomains(domainsJson, credentialsJson, requestId)` | string array + credential map | `SubDomainsResult` JSON |
| `batchSearch(itemsJson, credentialsJson, requestId)` | `BatchItem[]` + credential map | `BatchResult` JSON |
| `quotaSnapshot(optionsJson, credentialsJson, requestId)` | `QuotaSnapshotRequest` + credential map | `QuotaSnapshot` JSON |
| `cancel(requestId)` | request id | void |
| `flush()` | — | void (async) |
| `shutdown()` | — | void (async) |

## Credential map

`credentialsJson` is `Record<endpointId, string>`. Missing entry means anonymous access. The map is passed per operation, never persisted, and zeroized in Rust after use. TS resolves values from `ctx.credentials` for every call so credential rotation applies to the next request.

## Error shape

The binding throws a JS `Error` whose `message` starts with `AnySearchError:<code>:` and optionally carries a JSON detail suffix. The adapter parses this into `AnySearchError`. The core never includes API keys, query text, or 402 bodies in messages.

Codes: `aborted`, `invalid_request`, `auth_failed`, `quota_exhausted`, `rate_limited`, `upstream_error`, `network_error`, `timeout`, `internal`.

## Cancellation

The adapter registers `exec.signal` with `core.cancel(requestId)`. The core uses a per-operation `CancellationToken` and removes it in all completion paths. A cancelled operation returns `aborted` and never records quota usage.
