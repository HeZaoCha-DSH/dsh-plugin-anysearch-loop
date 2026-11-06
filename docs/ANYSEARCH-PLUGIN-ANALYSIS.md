# AnySearch DSH Plugin Analysis

Baseline: `@anysearch/anysearch-dsh@0.1.8`
Source: npm package installed at `~/.dsh/profiles/desktop/node_modules/@anysearch/anysearch-dsh` and GitHub `anysearch-team/anysearch-dsh` at commit `d20ab97727b36b4341977e53d7c9b7d2e93d3d03`.
License: MIT.

## 1. What the plugin does

It connects AnySearch to DeepSeek Harness as a Cordis plugin:

- Registers a `WebSearchProvider` with id `anysearch`.
- Registers a `WebFetchProvider` with the same id.
- Registers three model-facing tools: `anysearch_search`, `anysearch_batch_search`, `anysearch_capabilities`.
- Optionally installs the native `web_fetch` tool if the host does not already have one.
- Uses DSH managed credentials (`ctx.credentials.resolve`) with `ANYSEARCH_API_KEY` by default; missing credential means anonymous access.

Because it registers through `ctx.web`, the existing DSH tools `web_search` and `web_fetch` automatically use AnySearch when the profile selects `searchProvider: anysearch` / `fetchProvider: anysearch`.

## 2. Implementation structure

~~~text
apply(ctx, config)
  ├─ resolveConfig (Schemastery + URL validation)
  ├─ new AnySearchClient({ resolveApiKey, apiKeyReference, baseURL })
  ├─ ctx.web.registerSearchProvider(new AnySearchProvider(client))
  ├─ ctx.web.registerFetchProvider(new AnySearchFetchProvider(client))
  ├─ applyWebFetchTool(...) if web_fetch is absent
  ├─ registerCapabilitiesTool(ctx, client)
  ├─ registerBatchSearchTool(ctx, client, maxRenderedContentChars)
  └─ registerAdvancedSearchTool(ctx, client, maxRenderedContentChars)
~~~

### Client

`lib/client.js` (source `src/client.ts`) is the single HTTP layer:

- Endpoints: `POST /v1/search`, `POST /v1/extract`, `GET /v1/domains`, `GET /v1/sub-domains`.
- `redirect: 'error'`; `accept: application/json`; `user-agent` and `x-anysearch-client` identify the DSH client.
- Resolves the credential on every operation; placeholders such as `as_sk_your_key` are rejected.
- Timeout: `ANYSEARCH_HTTP_TIMEOUT_MS = 55_000`; tool budget `60_000`.
- Validates the envelope: `code === 0`, string `message`, object `data`; validates every field and drops results whose URL is not absolute HTTP(S); keeps URL-less structured results.
- Caps cleaned content at `MAX_CANONICAL_CONTENT_CHARS = 200_000` and upstream error detail at `MAX_UPSTREAM_ERROR_CHARS = 2_000`.
- Never retries. Throws `AnySearchClientError` with `kind`, `operation`, `httpStatus`, `authentication`, `requestId`, `retryAfter`, `errorCode`.

### Providers

- `AnySearchProvider.search` maps results to `WebSearchResult.sources`, filters URL-less entries, sets `truncated: false`, and maps errors to `WebError` (`WEB_ABORTED` for aborts, `WEB_PROVIDER_ERROR` otherwise).
- `AnySearchFetchProvider.fetch` maps Extract to `WebFetchResult` with `statusCode: 200`, `body.kind = 'text'`, and maps upstream `extract_*` error codes to DSH fetch codes.

### Tools

- `anysearch_search`: full vertical/parameterized search, output schema for results/metadata, model content budget `maxRenderedContentChars`, presentation metadata for the Web UI.
- `anysearch_batch_search`: 1–5 items, independent HTTP requests, order preserved, one aggregate content budget, per-item failure objects.
- `anysearch_capabilities`: top-level domains or up to five sub-domain catalogs; no search quota.

## 3. Limits and invariants

| Limit | Value |
|---|---|
| Tool timeout | 60 s |
| HTTP timeout | 55 s |
| Max results requested | 20 (tool), API max 10 |
| Batch items | 5 |
| Capability domains | 5 |
| Canonical content | 200,000 chars |
| Upstream error detail | 2,000 chars |
| Redirects | none |

## 4. Gaps that motivate this fork

1. **No quota visibility.** The client does not read `X-Ratelimit-*` and has no ledger, so users cannot see remaining QPS or estimate daily remaining.
2. **No failover.** One base URL and one credential reference; a 402/429/5xx fails the call.
3. **No retry policy.** 429 and transient failures are returned immediately.
4. **No recovery probing.** After quota exhaustion, there is no mechanism to detect the next UTC reset or a newly usable key.
5. **No persistence.** Restarting DSH loses any accounting that might have existed.
6. **No per-endpoint concurrency control.** Concurrent tool calls can burst past QPS limits.
7. **No account grouping.** Multiple keys under one account share quota per AnySearch, but a naive per-key counter would overestimate.

## 5. AnySearch API quota behavior (evidence)

Official documentation and pricing FAQ (checked 2026-11-07):

- Free plan: 1,000 calls/day; reset at 00:00 UTC.
- Search uses one call only for successful, non-empty results.
- Extract uses one call for valid content.
- Failed, timed-out or invalid requests use no quota.
- Sub-domain discovery does not consume search quota.
- Quota exhaustion returns HTTP 402. Anonymous 402 responses may contain auto-generated username/password/API key.
- Rate limiting returns HTTP 429.
- Response headers include `X-Ratelimit-Limit`, `X-Ratelimit-Remaining` and `X-Ratelimit-Reset` (epoch seconds, per-second window).
- There is no public endpoint or response header for “remaining daily calls”; the console requires sign-in.

Empirical checks against `https://api.anysearch.com`:

- `GET /v1/domains` returned `x-ratelimit-limit: 10`, `x-ratelimit-remaining: 8`, `x-ratelimit-reset: <epoch>`, no daily quota header.
- `POST /v1/search` with an anonymous request returned 200 and the same three rate-limit headers; no daily quota header.

Implication: “remaining search count” must be a hybrid:

1. Local daily meter (estimated) using configured limits and chargeable successes.
2. Authoritative exhaustion on HTTP 402.
3. Authoritative QPS remaining from response headers.
4. Recovery probing after exhaustion, with the documented UTC reset as the primary signal.

## 6. Design consequences

- Fork the v0.1.8 surface to preserve tool names/schemas/validation; replace the HTTP client with the Rust core.
- Add an endpoint/account pool with round-robin, quota-aware filtering, QPS token buckets, circuit breakers and failover.
- Add a persisted quota ledger keyed by account and UTC day.
- Add `anysearch_quota` and a programmatic snapshot API.
- Keep the TS layer thin: DSH contracts, config, credentials, tool schemas/renderers, lifecycle.
- Never parse or log 402 bodies; they may contain credentials.
- Document the estimation limitation in the README, tool text, and quota output.
