# Tool Surface (v1)

## Existing tools (preserved)

### `anysearch_search`

Parameters: `query` (required), `maxResults`, `tag`, `params`, `zone`, `language`, `includeContent`.

Output adds optional `endpointId` to the canonical success value. The renderer appends `Endpoint: <id>` only when more than one endpoint is configured. All upstream validation/rendering semantics are preserved.

### `anysearch_batch_search`

Parameters: `items` (1..5). Output preserves order and per-item failures. Success and failure items add optional `endpointId` only when more than one endpoint is enabled; a single-endpoint deployment keeps the upstream byte-identical value.

Additive fields: a failed item may carry `error.code` (one of the normalized `AnySearchErrorCode` values) in the canonical structured output. It is optional, never rendered (the upstream failure text is unchanged), and exists for programmatic consumers.

### `anysearch_capabilities`

Parameters: `domains?` (up to 5). Free operation; may use quota-exhausted endpoints because it does not consume search quota.

## Tool timeouts

All four tools advertise a cooperative `timeoutMs` of `60_000` (`ANYSEARCH_TOOL_TIMEOUT_MS`, `ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS`). The network layers stay strictly smaller: connect timeout < per-request timeout < `pool.operationBudgetMs` < tool timeout. A recovery probe is a real search call bounded by `pool.operationBudgetMs`. An automatic/pool round is additionally bounded by `recovery.maxProbesPerRound`; an explicit `endpointIds` batch round (settings page "一键测活", host failure watchdog) ignores that cap and is bounded by its own list length and `recovery.maxProbeConcurrency` instead.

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
- `stateMode?`: `file` (durable ledger) or `memory` (degraded, non-persistent ledger)

Rendering requirements:

1. First line states the primary confidence unambiguously and the UTC reset time: `estimated`, `authoritative` (HTTP 402 exhaustion), or `mixed` when some accounts are 402-authoritative and others are local estimates. A mixed snapshot must never be summarized as fully authoritative or fully estimated.
2. Per account: `used/limit`, estimated remaining, confidence.
3. Per endpoint: health, QPS remaining (derived from the last `X-Ratelimit-*` sample, never presented as authoritative live QPS), cooldown, last error (code only).
4. `stateMode: memory` renders an explicit degraded storage line explaining that the local daily count is not persisted and can reset, so the remaining estimate may be overstated.
5. When probe results are present, note that a probe is a real search call bounded by the operation budget.
6. A final note: “AnySearch does not expose account usage; this is local metering. HTTP 402 is authoritative exhaustion.”
7. Never print keys, query text, response bodies or full URLs; show host only.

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
