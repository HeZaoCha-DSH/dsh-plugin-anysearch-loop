# AnySearch DSH Plugin Analysis

Baseline: `[@anysearch/anysearch-dsh](https://github.com/anysearch-team/anysearch-dsh)` **v0.1.8**.

Sources checked on 2026-11-07:

- npm package installed at `C:/Users/huangzc/.dsh/profiles/desktop/node_modules/@anysearch/anysearch-dsh` (v0.1.8).
- GitHub repository `anysearch-team/anysearch-dsh` at commit `d20ab97727b36b4341977e53d7c9b7d2e93d3d03`.
- License: MIT (see [NOTICE](../NOTICE)).

> **Quota honesty:** the upstream plugin has no quota ledger and AnySearch exposes no account-usage endpoint. This analysis uses "quota" only in the sense of a **local estimate** plus **authoritative 402 exhaustion** and **authoritative QPS headers**. Nothing here claims the public API reports remaining daily calls.

## 1. What the plugin does

It connects AnySearch to DeepSeek Harness as a Cordis plugin:

- Registers a `WebSearchProvider` with id `anysearch` through `ctx.web.registerSearchProvider`.
- Registers a `WebFetchProvider` with the same id through `ctx.web.registerFetchProvider`.
- Registers three model-facing tools: `anysearch_search`, `anysearch_batch_search`, `anysearch_capabilities`.
- Installs the native `web_fetch` tool only when the host does not already provide one (`ctx.tools.get('web_fetch') === undefined`).
- Resolves `ANYSEARCH_API_KEY` via `ctx.credentials.resolve` for every operation; a missing credential means anonymous access.

Because it registers through `ctx.web`, the built-in DSH `web_search` and `web_fetch` tools automatically use AnySearch once the profile selects `searchProvider: anysearch` / `fetchProvider: anysearch`.

```mermaid
flowchart TD
  A["apply(ctx, config)"] --> B["resolveConfig: apiKeyEnv / baseURL / maxRenderedContentChars"]
  B --> C["credentialRef(apiKeyEnv)"]
  C --> D["new AnySearchClient({ resolveApiKey, apiKeyReference, baseURL })"]
  D --> E["ctx.web.registerSearchProvider(AnySearchProvider)"]
  D --> F["ctx.web.registerFetchProvider(AnySearchFetchProvider)"]
  D --> G{"ctx.tools.get('web_fetch') === undefined?"}
  G -->|yes| H["applyWebFetchTool(ctx, 30000, 200000)"]
  G -->|no| I["leave host web_fetch untouched"]
  D --> J["registerCapabilitiesTool"]
  D --> K["registerBatchSearchTool"]
  D --> L["registerAdvancedSearchTool"]
```

## 2. Package structure (v0.1.8 lib/)

```text
lib/
  index.js            plugin: name = 'web-search-anysearch'; inject = ['web','credentials','systemPrompt','tools']; Config; apply
  client.js           single HTTP layer; envelope validation; no retries
  provider.js         search Provider + mapAnySearchResponse
  fetch-provider.js   fetch Provider + mapAnySearchExtractResponse + extract_* -> WEB_* mapping
  limits.js           timeouts and content/error caps
  types.js/.d.ts      JSON DTOs
  version.js          client identity header value
  tools/search.js     anysearch_search
  tools/batch.js      anysearch_batch_search
  tools/capabilities.js anysearch_capabilities
```

The package ships compiled `lib/` and declarations; installation runs no build scripts.

## 3. HTTP client contract

### 3.1 Endpoints

| Operation | Method and path | Request JSON keys |
|---|---|---|
| search | `POST /v1/search` | `query`, `max_results`, `tag`, `params`, `zone`, `language` |
| extract | `POST /v1/extract` | `url` |
| domains | `GET /v1/domains` | — |
| sub-domains | `GET /v1/sub-domains?domain=...&domain=...` | — |

Public paths are appended to the configured `baseURL` pathname.

### 3.2 Request headers and transport

| Header / option | Value |
|---|---|
| `accept` | `application/json` |
| `content-type` | `application/json` (body requests only) |
| `user-agent` | `ANYSEARCH_DSH_CLIENT_ID` |
| `x-anysearch-client` | `ANYSEARCH_DSH_CLIENT_ID` |
| `authorization` | `Bearer <key>` only when a credential resolved |
| redirect | `'error'` (never follow) |
| timeout | `ANYSEARCH_HTTP_TIMEOUT_MS` = 55,000 ms; combined with the caller signal via `AbortSignal.any` |
| retries | none |

### 3.3 Credential handling

- Credential resolved per operation through an injected `resolveApiKey()`.
- Empty/whitespace values mean anonymous access.
- A value equal to the configured reference name, or a known placeholder such as `as_sk_your_key`, is rejected with an actionable error instead of being sent.
- The credential is never cached by the client.

### 3.4 Response validation

- Body must be valid JSON and an object envelope with `code` (number), `message` (string) and `data` (object).
- `code !== 0` is an upstream error carrying an optional `error_code` and `request_id`.
- Non-2xx without a parseable body is mapped to a bounded upstream error message.
- Each payload is validated strictly: search results (title/snippet/content/url), metadata (`totalResults`, `searchTimeMs`, optional URL-less/dropped counters), extract (`url`, `title`, `content`), domains and sub-domains.
- Results whose non-empty `url` is not an absolute HTTP(S) URL are dropped and counted in `droppedInvalidUrlResults`; URL-less structured results are retained (they are valid data but cannot become citeable DSH sources).
- Canonical cleaned content is capped at `MAX_CANONICAL_CONTENT_CHARS` = 200,000 characters across a response; upstream error detail is capped at `MAX_UPSTREAM_ERROR_CHARS` = 2,000.
- Failures never retry; `AnySearchClientError` carries `kind` (`aborted` | `provider`), `operation`, `httpStatus`, `authentication`, `requestId`, `retryAfter`, `errorCode`.

### 3.5 Limits

| Limit | Value |
|---|---|
| AnySearch-specific tool timeout | 60,000 ms |
| HTTP timeout | 55,000 ms |
| Fallback `web_fetch` tool budget | 30,000 ms (DSH default passed to `applyWebFetchTool`) |
| Fallback `web_fetch` output cap | 200,000 chars (DSH default) |
| Canonical content cap | 200,000 chars |
| Upstream error detail cap | 2,000 chars |
| Max results requested | 20 (API maximum 10) |
| Batch items | 5 |
| Capability domains | 5 |
| Redirects | none |

## 4. Providers

### 4.1 Search provider

- `search(request, signal)` sends exactly one query; `maxResults` is forwarded as `max_results`.
- Maps validated results to `WebSearchResult.sources`: only entries with a URL, `title` trimmed and omitted when empty, `snippet` omitted when empty.
- Sets `truncated: false` (the DSH seam owns `maxResults` truncation).
- Errors: aborts map to `WEB_ABORTED`; everything else maps to `WEB_PROVIDER_ERROR`.

### 4.2 Fetch provider

- `fetch(request, signal)` calls Extract for the requested public HTTP(S) URL.
- Success maps to `{ url, statusCode: 200, body: { kind: 'text', content }, truncated: false }`.
- Upstream `extract_*` codes map to DSH fetch codes:

| Upstream `errorCode` | DSH `WebError` code |
|---|---|
| `extract_canceled` / abort | `WEB_ABORTED` |
| `invalid_extract_url` | `WEB_INVALID_URL` |
| `extract_target_blocked` | `WEB_BLOCKED_URL` |
| `extract_content_too_large` | `WEB_FETCH_TOO_LARGE` |
| `extract_unsupported_content` | `WEB_UNSUPPORTED_CONTENT_TYPE` |
| `extract_timeout` | `WEB_FETCH_TIMEOUT` |
| other | `WEB_PROVIDER_ERROR` |

- A non-2xx response from the local HTTP provider is a result, but AnySearch Extract itself returns a business envelope; the upstream adapter maps only successful Extract to 200 and raises `WebError` otherwise.

## 5. Tools

| Tool | Parameters | Output / behavior | Budget |
|---|---|---|---|
| `anysearch_search` | `query` (required), `maxResults` (1..20), `tag`, `params` (scalar map), `zone` (`cn` / `intl`), `language`, `includeContent` | canonical results + metadata; URL-less structured data retained; cleaned content only when `includeContent`; content budget `maxRenderedContentChars` (default 12,000) | 60 s; concurrency-safe |
| `anysearch_batch_search` | `items` (1..5), each item same shape as search | independent concurrent requests, order preserved, per-item failures; one aggregate content budget | 60 s; concurrency-safe |
| `anysearch_capabilities` | `domains?` (up to 5) | top-level catalog or detailed sub-domain catalog; free discovery; no search quota | 60 s; concurrency-safe |

Presentation: the search tool provides `presentationMeta` derived from the canonical value; batch and capabilities render text content bounded by the same content budget. The tool schemas are a model-visible contract and must be preserved by the fork (see [contracts/tool-surface.md](contracts/tool-surface.md)).

## 6. AnySearch API quota behavior (evidence)

Official documentation and pricing FAQ (checked 2026-11-07):

- Free plan: 1,000 calls/day; reset at 00:00 UTC.
- Search uses one call only for successful, non-empty results.
- Extract uses one call for valid content.
- Failed, timed-out or invalid requests use no quota.
- Sub-domain discovery does not consume search quota.
- Quota exhaustion returns HTTP 402. Anonymous 402 responses may contain auto-generated username/password/API key.
- Rate limiting returns HTTP 429.
- Response headers include `X-Ratelimit-Limit`, `X-Ratelimit-Remaining` and `X-Ratelimit-Reset` (epoch seconds, per-second window).
- There is no public endpoint or response header for "remaining daily calls"; the console requires sign-in.

Empirical checks against `https://api.anysearch.com` (anonymous):

- `GET /v1/domains` returned `x-ratelimit-limit: 10`, `x-ratelimit-remaining: 8`, `x-ratelimit-reset: <epoch>`, and no daily-quota header.
- `POST /v1/search` with an anonymous request returned 200 and the same three rate-limit headers; no daily-quota header.

Implication: "remaining search count" must be a hybrid:

1. Local daily meter (estimated) using configured limits and chargeable successes.
2. Authoritative exhaustion on HTTP 402.
3. Authoritative QPS remaining from response headers (only once a header sample exists; until then the snapshot omits `rateLimit` rather than presenting a configured-bucket estimate as authoritative).
4. Recovery probing after exhaustion, with the documented UTC reset as the primary signal.

## 7. Gaps that motivate this fork

1. **No quota visibility.** The client does not read `X-Ratelimit-*` and has no ledger, so users cannot see remaining QPS or estimate daily remaining.
2. **No failover.** One base URL and one credential reference; a 402/429/5xx fails the call.
3. **No retry policy.** 429 and transient failures are returned immediately.
4. **No recovery probing.** After quota exhaustion, there is no mechanism to detect the next UTC reset or a newly usable key.
5. **No persistence.** Restarting DSH loses any accounting that might have existed.
6. **No per-endpoint concurrency control.** Concurrent tool calls can burst past QPS limits.
7. **No account grouping.** Multiple keys under one account share quota per AnySearch, but a naive per-key counter would overestimate.
8. **No structured quota QPS surface.** `X-Ratelimit-*` is discarded, so models/users cannot see rate-limit headroom.

## 8. Fork decisions and delta

```mermaid
flowchart LR
  subgraph Upstream["@anysearch/anysearch-dsh v0.1.8"]
    U1["TS client (fetch)"]
    U2["single baseURL + single key"]
    U3["3 tools + 2 providers"]
  end
  subgraph Fork["anysearch-loop v0.1.0"]
    F1["Rust core"]
    F2["endpoint/account pool, retry, circuit, quota ledger, probe, state"]
    F3["same 3 tools + anysearch_quota + optional endpointId"]
    F1 --> F2 --> F3
  end
  U1 -->|"replaced by"| F1
  U2 -->|"replaced by"| F2
  U3 -->|"extended, not replaced"| F3
```

| Concern | Upstream v0.1.8 | anysearch-loop |
|---|---|---|
| Host surface | Cordis TS plugin | Same; Rust only behind N-API |
| HTTP | `fetch`, no retries | `reqwest` via `Transport` trait; timeout layers and bounded body |
| Endpoint | one `baseURL` | endpoint pool with priority/weight, rotation strategies |
| Credentials | one reference, per operation | per-endpoint reference map, per operation, zeroized in Rust |
| Quota | none | local `(account, UTC day)` ledger; 402 authoritative; QPS headers authoritative |
| Failover | none | 402 rotate; 429 Retry-After/rotate; 401/403 auth-failed; 5xx/network bounded retry |
| Recovery | none | off / on-demand / interval / manual probe, guarded |
| Persistence | none | atomic state file + lock + corruption recovery |
| Concurrency | per-call | global semaphore + per-endpoint lease/in-flight bound (queueing behavior tracked as Q-26) |
| Tools | 3 | same 3 + `anysearch_quota`; optional `endpointId` |
| web_fetch fallback | installed if absent | preserved (only when absent) |
| Config compat | `apiKeyEnv`, `baseURL`, `maxRenderedContentChars` | preserved; extended with endpoints/pool/recovery/quota/state/http |

## 9. Compatibility and migration implications

- Tool names, required parameters, output schemas and rendering semantics are preserved; the only additions are the optional `endpointId` in search/batch results and the new `anysearch_quota` tool.
- Provider id remains `anysearch` by default, so the existing `ctx.web` configuration keeps working.
- The original plugin must be removed or disabled before enabling this one: two plugins registering the same provider id and tool names conflict (`WEB_DUPLICATE_PROVIDER` / duplicate tool).
- State does not migrate from upstream (there is none to migrate); the ledger starts empty and therefore starts at zero used, which is an estimate, not historical truth.
- Rollback is symmetric: re-enable the original plugin and remove/disable this one.

## 10. Risks and upstream drift

- **Upstream drift.** The fork pins v0.1.8. Any upstream schema/validation change must be reviewed manually and either adopted or explicitly rejected; do not silently diverge.
- **DSH drift.** DSH is a developer preview. The plugin's peer dependencies and `engines.dsh` must be revalidated against each DSH release; the tool schema subset and `ctx.web` semantics are the most likely breakpoints.
- **AnySearch API drift.** Envelope fields, error codes and rate-limit headers were verified empirically on 2026-11-07; a change requires updating the protocol parser and [contracts](contracts/).
- **402 body risk.** The body may contain generated credentials. Any code path that parses, logs or persists it is a security defect.
- **Quota estimate risk.** Local metering cannot see calls made by other clients, other machines or previous installs; only 402 is authoritative. Documentation and tool output must say so.

## 11. How to re-verify upstream

```powershell
# Read the installed package (no network):
Get-ChildItem "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@anysearch\anysearch-dsh\lib" -Recurse -File

# Re-check the public API headers anonymously (no credential):
curl.exe -sSI "https://api.anysearch.com/v1/domains" | Select-String -Pattern "x-ratelimit|HTTP/"

# Re-run the repository tests (mock HTTP; never the live API by default):
pnpm test
```

Record the date, package version, commit and exact headers when updating this document.

## 12. Quota honesty

This analysis does not claim that AnySearch reports daily usage. The plugin's daily remaining value is a **local estimate**; the only authoritative daily signal is HTTP 402, and the only authoritative rate-limit signal is `X-Ratelimit-*`. Probe results are real API calls and can consume quota. See [contracts/quota-model.md](contracts/quota-model.md) and [README.md](../README.md#配额语义).
