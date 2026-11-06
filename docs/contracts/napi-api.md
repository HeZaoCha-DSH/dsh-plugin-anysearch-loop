# N-API Contract (v1)

The TypeScript adapter talks to `anysearch-napi` through one class: `AnySearchCore`.

All nested payloads are JSON strings to keep the ABI stable and lossless; the binding performs `serde_json` parsing and returns JSON strings.

## Constructor

`new AnySearchCore(configJson: string)`

`configJson` is the resolved core config (no secrets), exactly as defined in `docs/contracts/core-config-json.md`. Invalid config throws.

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

The binding throws a JS `Error` whose `message` is exactly:

~~~text
AnySearchError:<code>:<json>
~~~

where `<json>` is a JSON object:

~~~json
{
  "code": "quota_exhausted",
  "message": "AnySearch account anysearch-main is exhausted until 2026-11-08T00:00:00Z",
  "endpointId": "primary",
  "httpStatus": 402,
  "retryAfterMs": 12345,
  "requestId": "req_...",
  "upstreamCode": "quota_exhausted",
  "attempts": 2
}
~~~

Optional fields are omitted when absent. `<code>` appears both in the prefix and in the JSON so a cheap parser can classify without JSON parsing. The TS adapter must strip `AnySearchError:`, split at the next `:`, and `JSON.parse` the remainder; on parse failure it maps to `internal` with the raw message. The core never includes API keys, query text, full URLs, or 402 bodies in messages.

Codes: `aborted`, `invalid_request`, `auth_failed`, `quota_exhausted`, `rate_limited`, `upstream_error`, `network_error`, `timeout`, `internal`.

## Quota snapshot warnings

`quotaSnapshot` returns an optional `warnings: string[]` (for example, same-account daily quota mismatch normalized to the minimum). It never contains secrets or query text.

## Cancellation

The adapter registers `exec.signal` with `core.cancel(requestId)`. The core uses a per-operation `CancellationToken` and removes it in all completion paths. A cancelled operation returns `aborted` and never records quota usage.
