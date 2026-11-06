# Error Taxonomy (v1)

| Core code | HTTP / source | Retry | Rotation | DSH mapping |
|---|---|---|---|---|
| §aborted§ | caller signal | no | no | §WEB_ABORTED§ for providers; tool cancellation |
| §invalid_request§ | 400, 415, local request validation | no | no | §WEB_PROVIDER_ERROR§ |
| §auth_failed§ | 401, 403 | no | yes | §WEB_PROVIDER_ERROR§; endpoint marked auth-failed |
| §quota_exhausted§ | 402 | no | yes (other account) | §WEB_PROVIDER_ERROR§; message includes resetAt |
| §rate_limited§ | 429 | within budget; otherwise rotate | yes | §WEB_PROVIDER_ERROR§; message includes retryAfterMs |
| §upstream_error§ | 5xx, 502, invalid envelope, §code != 0§, oversized response body, invalid JSON | bounded retry | yes | §WEB_PROVIDER_ERROR§ |
| §network_error§ | DNS, connect, TLS, reset | bounded retry | yes | §WEB_PROVIDER_ERROR§ |
| §timeout§ | connect/request/total timeout | bounded retry | yes | §WEB_FETCH_TIMEOUT§ for fetch; otherwise §WEB_PROVIDER_ERROR§ |
| §internal§ | serialization, state, binding | no | no | §WEB_PROVIDER_ERROR§ |

Rules:

- 402 bodies are never parsed, logged or surfaced. Only status, request id and retry-after are retained.
- 401/403 mark the endpoint auth-failed for the process lifetime unless credentials are rotated and the config is reloaded.
- 429 respects §Retry-After§ (seconds or HTTP-date) and §X-Ratelimit-Reset§. If the wait exceeds the remaining operation budget, rotate instead of sleeping.
- 5xx/network/timeout retries use exponential backoff with full jitter, bounded by §retryMaxDelayMs§ and §operationBudgetMs§.
- A response exceeding §http.maxResponseBytes§ or an unparsable/invalid envelope is §upstream_error§ (not §invalid_request§: the client request was valid).
- Every error carries §attempts§ (number of actual HTTP attempts).
- Error messages must never include API keys, query text, full URLs, response bodies or 402 content.
