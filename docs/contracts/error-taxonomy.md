# Error Taxonomy (v1)

| Core code | HTTP / source | Retry | Rotation | DSH mapping |
|---|---|---|---|---|
| `aborted` | caller signal | no | no | `WEB_ABORTED` for providers; tool cancellation |
| `invalid_request` | 400, 415, local request validation | no | no | `WEB_PROVIDER_ERROR` |
| `auth_failed` | 401, 403, all endpoints auth-failed | no | yes | `WEB_PROVIDER_ERROR`; endpoint marked auth-failed |
| `quota_exhausted` | 402, all accounts exhausted | no | yes (other account) | `WEB_PROVIDER_ERROR`; message includes the UTC reset |
| `rate_limited` | 429, or local QPS/concurrency saturation that cannot be satisfied within the operation budget | within budget: wait and retry; otherwise rotate | yes | `WEB_PROVIDER_ERROR`; message includes retryAfterMs |
| `upstream_error` | 5xx, 502, invalid envelope, `code != 0`, oversized response body, invalid JSON | bounded retry | yes | `WEB_PROVIDER_ERROR` |
| `network_error` | DNS, connect, TLS, reset | bounded retry | yes | `WEB_PROVIDER_ERROR` |
| `timeout` | connect/request/total timeout, operation budget exhausted | bounded retry | yes | `WEB_FETCH_TIMEOUT` for fetch; otherwise `WEB_PROVIDER_ERROR` |
| `no_eligible_endpoint` | local pool state: no enabled/eligible endpoint (for example every configured endpoint is disabled) | no | no | `WEB_PROVIDER_ERROR`; actionable message names the configuration state |
| `internal` | only genuine programming/state corruption | no | no | `WEB_PROVIDER_ERROR` |

Rules:

- 402 bodies are never parsed, logged or surfaced. Only status, request id and retry-after are retained.
- Upstream error bodies are not echoed into messages: keep the HTTP status, request id and upstream code only. A 400 body may repeat the user's query and must not reach logs, tool output or model context.
- HTTP 200 with `code != 0` is still an upstream error: its free-form `message` is discarded (it may repeat the caller's query or other sensitive text); only the HTTP status, `request_id` and `error_code` are retained.
- 401/403 mark the endpoint auth-failed for the process lifetime unless credentials are rotated and the config is reloaded.
- 429 respects `Retry-After` (seconds or HTTP-date) and `X-Ratelimit-Reset`. If the wait exceeds the remaining operation budget, rotate instead of sleeping.
- 5xx/network/timeout retries use exponential backoff with full jitter, bounded by `retryMaxDelayMs` and `operationBudgetMs`.
- A response exceeding `http.maxResponseBytes` or an unparsable/invalid envelope is `upstream_error` (not `invalid_request`: the client request was valid).
- Pool saturation (per-endpoint concurrency or QPS token exhaustion) must wait within the budget, then surface `rate_limited` with `retryAfterMs`. It must never surface `internal`.
- A local pool state that leaves no selectable endpoint (for example every configured endpoint is disabled) is `no_eligible_endpoint`: it is config/state, not a programming error, so it must never surface `internal`.
- Every error carries `attempts` (number of actual HTTP attempts).
- Error messages must never include API keys, query text, full URLs, response bodies or 402 content.
