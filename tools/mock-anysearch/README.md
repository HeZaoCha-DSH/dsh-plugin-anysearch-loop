# mock-anysearch

Programmable local HTTP server that implements the AnySearch v1 wire surface
used by the plugin.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | /v1/search | Envelope + results + metadata |
| POST | /v1/extract | Envelope + url/title/content |
| GET | /v1/domains | Domain catalog |
| GET | /v1/sub-domains?domain=a&domain=b | Vertical capability catalog |
| GET | /__health | Mock self-report (scenario + request count) |

## Scenario selection

Priority: request header x-mock-scenario, then ?scenario=<name>, then the
per-endpoint route table (baseURL <url>/ep/<id>), then the server default.

## Running

~~~powershell
node tools/mock-anysearch/cli.mjs --scenario success --port 0
node tools/mock-anysearch/cli.mjs --endpoint a=error-402-credentials --endpoint b=success
~~~

The CLI prints one JSON line with the base URLs, then serves until SIGINT.

## Library use

~~~ts
import { createMockServer } from '../../tools/mock-anysearch/server.mjs'

const server = await createMockServer()
server.setEndpointScenario('a', 'error-402-credentials')
const engine = loadNativeEngine(resolvedConfigFixture({ baseURL: server.endpointURL('b') }))
await engine.search({ query: 'alpha' }, { requestId: 'req_1' })
server.stats()        // total, byOperation, byScenario, byEndpoint, authorized, maxConcurrency
server.requests()     // recorded headers, body, query, auth scheme, status
await server.close()
~~~

## Scenarios

34 named scenarios in total (9 success + 12 HTTP error + 9 transport/protocol +
4 extract business error). SCENARIO_NAMES in scenarios.mjs is the source of
truth; the families below list them for orientation.

Success: success, success-empty, success-url-less, success-invalid-url,
success-content, success-multi, success-slow, success-qps-exhausted,
success-open (wide-open rate-limit headers for throughput and pool-limit
isolation).

HTTP errors: error-400, error-401, error-402-credentials (credential-looking
body, must never surface), error-403, error-415, error-429-retry-after,
error-429-http-date, error-429-ratelimit-reset, error-429-ratelimit-reset-far,
error-500, error-502, error-503.

Transport/protocol: timeout (hang), network-reset (socket destroy),
malformed-json, empty-body, invalid-envelope, data-not-object, code-nonzero,
oversized-body, flaky-500-then-success.

Extract business errors: extract-blocked, extract-invalid-url, extract-too-large,
extract-unsupported.

## Quota semantics modelled here

The mock only reproduces the public v1 surface. Daily remaining is the plugin's
local estimate; only HTTP 402 is authoritative exhaustion, and X-Ratelimit-*
headers are authoritative QPS. Tests assert the quota output keeps saying so; do
not use mock data to claim authoritative daily usage.

## Security

The server never logs request bodies or credentials. Recorded requests are kept
in memory for assertions; use describeRequest(record) when a failure needs to be
printed. The 402 fixture values are fake and exist to prove the core discards the
body unparsed.
