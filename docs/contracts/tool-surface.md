# Tool Surface (v1)

## Existing tools (preserved)

### `anysearch_search`

Parameters: `query` (required), `maxResults`, `tag`, `params`, `zone`, `language`, `includeContent`.

Output adds optional `endpointId` to the canonical success value. The renderer appends `Endpoint: <id>` only when more than one endpoint is configured. All upstream validation/rendering semantics are preserved.

### `anysearch_batch_search`

Parameters: `items` (1..5). Output preserves order and per-item failures. Success and failure items add optional `endpointId` only when more than one endpoint is enabled; a single-endpoint deployment keeps the upstream byte-identical value.

### `anysearch_capabilities`

Parameters: `domains?` (up to 5). Free operation; may use quota-exhausted endpoints because it does not consume search quota.

## New tool: `anysearch_quota`

Parameters:

| Name | Type | Required | Description |
|---|---|---|---|
| `endpointId` | string | no | Restrict the snapshot to one endpoint |
| `probe` | boolean | no | Actively probe exhausted endpoints; a successful probe consumes one search call |

Output (`QuotaSnapshot`):

- `generatedAt`, `day`, `resetAt`
- `accounts[]`: account, limit, used, estimatedRemaining, confidence, exhausted, resetAt, last402At
- `endpoints[]`: id, host, account, auth, health, cooldownUntil, rateLimit, latency, last error
- `summary`: totals and counts
- `probe?`: per-endpoint probe results
- `warnings?`: normalized configuration warnings (never secrets)

Rendering requirements:

1. First line states the primary confidence (`estimated` or `authoritative`) unambiguously and the UTC reset time.
2. Per account: `used/limit`, estimated remaining, confidence.
3. Per endpoint: health, QPS remaining (derived from the last `X-Ratelimit-*` sample, never presented as authoritative live QPS), cooldown, last error (code only).
4. A final note: “AnySearch does not expose account usage; this is local metering. HTTP 402 is authoritative exhaustion.”
5. Never print keys, query text, response bodies or full URLs; show host only.

## Provider error mapping

Fetch provider maps `AnySearchError.upstreamCode` back to DSH codes, preserving upstream behavior:

| upstreamCode | DSH code |
|---|---|
| `extract_canceled` | `WEB_ABORTED` |
| `invalid_extract_url` | `WEB_INVALID_URL` |
| `extract_target_blocked` | `WEB_BLOCKED_URL` |
| `extract_content_too_large` | `WEB_FETCH_TOO_LARGE` |
| `extract_unsupported_content` | `WEB_UNSUPPORTED_CONTENT_TYPE` |
| `extract_timeout` | `WEB_FETCH_TIMEOUT` |
| anything else | `WEB_PROVIDER_ERROR` |
