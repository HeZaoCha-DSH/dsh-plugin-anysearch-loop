/**
 * Named AnySearch API response scenarios for the local mock server.
 *
 * Single source of truth for the *wire* payloads the mock returns. Tests import
 * the scenario names from here (or from test/fixtures/scenarios.ts) and assert
 * on the documented outcome, never on hard-coded JSON in the test body.
 *
 * Wire contract (mirrors the public v1 API and the upstream AnySearch client):
 *
 *   envelope:     { request_id?, code: number, message: string, data: object, error_code? }
 *   search data:  { results: [{ url?, title, snippet?, content? }],
 *                   metadata: { total_results, search_time_ms,
 *                               url_less_results?, dropped_invalid_url_results? } }
 *   extract data: { url, title, content }
 *   domains data: { domains: [{ domain, description, sub_domain_count }] }
 *   sub-domains:  { domains: [{ domain, description,
 *                               sub_domains: [{ sub_domain, description,
 *                                 params: { name: { description, required, sort_order? } } }] }] }
 *
 * Rate-limit headers observed on real responses: x-ratelimit-limit,
 * x-ratelimit-remaining, x-ratelimit-reset (epoch seconds).
 *
 * Security: the 402 scenario deliberately carries credential-looking fields so
 * tests can prove the core discards the body unparsed. Every value is fake.
 *
 * @module tools/mock-anysearch/scenarios
 */

/** Operations served by the mock (derived from the request path). */
export const OPERATIONS = Object.freeze(['search', 'extract', 'domains', 'sub-domains'])

/** Default rate-limit headers attached to successful responses. */
export const DEFAULT_RATELIMIT = Object.freeze({ limit: 10, remaining: 8, resetInSeconds: 1 })

/** Current time in epoch seconds, the unit of x-ratelimit-reset. */
export function nowSeconds() {
  return Math.floor(Date.now() / 1000)
}

let requestSequence = 0

/** Allocate a deterministic-looking request id for one mock response. */
export function nextRequestId() {
  requestSequence += 1
  return 'req_mock_' + String(requestSequence).padStart(6, '0')
}

/** Build a canonical success envelope. */
export function envelope(options = {}) {
  const { code = 0, message = 'ok', data = {}, requestId = nextRequestId(), errorCode } = options
  return {
    ...(requestId === null ? {} : { request_id: requestId }),
    code,
    message,
    data,
    ...(errorCode === undefined ? {} : { error_code: errorCode }),
  }
}

/** Build a data value for POST /v1/search. */
export function searchPayload(options = {}) {
  const {
    results = DEFAULT_SEARCH_RESULTS,
    totalResults = results.length,
    searchTimeMs = 12,
    urlLessResults,
    droppedInvalidUrlResults,
  } = options
  return {
    results,
    metadata: {
      total_results: totalResults,
      search_time_ms: searchTimeMs,
      ...(urlLessResults === undefined ? {} : { url_less_results: urlLessResults }),
      ...(droppedInvalidUrlResults === undefined
        ? {}
        : { dropped_invalid_url_results: droppedInvalidUrlResults }),
    },
  }
}

/** Build a data value for POST /v1/extract. */
export function extractPayload(options = {}) {
  const {
    url = 'https://example.com/alpha',
    title = 'Alpha article',
    content = 'Cleaned extract content for the mock server.',
  } = options
  return { url, title, content }
}

/** Build a data value for GET /v1/domains. */
export function domainsPayload(domains = DEFAULT_DOMAINS) {
  return { domains }
}

/** Build a data value for GET /v1/sub-domains. */
export function subDomainsPayload(domains = DEFAULT_SUB_DOMAINS) {
  return { domains }
}

/** Three citeable results; one has an empty title to exercise hostname fallback. */
export const DEFAULT_SEARCH_RESULTS = Object.freeze([
  Object.freeze({
    url: 'https://example.com/alpha',
    title: 'Alpha result',
    snippet: 'Alpha snippet text.',
    content: 'Alpha page content body.',
  }),
  Object.freeze({
    url: 'https://example.com/beta',
    title: 'Beta result',
    snippet: 'Beta snippet text.',
  }),
  Object.freeze({
    url: 'https://example.org/gamma',
    title: '',
    snippet: 'Gamma snippet text.',
  }),
])

/**
 * Structured results without a source URL (kept by the canonical projection).
 *
 * The v1 wire format signals URL-less results with an EMPTY url string, not an
 * absent field; the parser requires url to be a string.
 */
export const URL_LESS_RESULTS = Object.freeze([
  Object.freeze({ url: '', title: 'Revenue table', snippet: 'Quarterly revenue structured rows.' }),
  Object.freeze({ url: '', title: 'Weather now', snippet: 'Temperature and humidity structured rows.' }),
])

/** Results whose url is not an absolute HTTP(S) URL (dropped upstream). */
export const INVALID_URL_RESULTS = Object.freeze([
  Object.freeze({ url: '/relative/path', title: 'Relative URL result', snippet: 'relative target' }),
  Object.freeze({ url: 'ftp://example.com/file.txt', title: 'FTP URL result', snippet: 'ftp target' }),
])

/** Results carrying cleaned page content (gated by includeContent). */
export const CONTENT_RESULTS = Object.freeze([
  Object.freeze({
    url: 'https://example.com/alpha',
    title: 'Alpha result',
    snippet: 'Alpha snippet text.',
    content: 'Alpha cleaned content. '.repeat(40),
  }),
  Object.freeze({
    url: 'https://example.com/beta',
    title: 'Beta result',
    snippet: 'Beta snippet text.',
    content: 'Beta cleaned content. '.repeat(40),
  }),
])

/** Five citeable results, for maxResults truncation assertions. */
export const MANY_RESULTS = Object.freeze(
  Array.from({ length: 5 }, (_, index) =>
    Object.freeze({
      url: 'https://example.com/result-' + String(index + 1),
      title: 'Result ' + String(index + 1),
      snippet: 'Snippet ' + String(index + 1) + '.',
    }),
  ),
)

/** Top-level capability catalog. */
export const DEFAULT_DOMAINS = Object.freeze([
  Object.freeze({ domain: 'web', description: 'General web search', sub_domain_count: 2 }),
  Object.freeze({ domain: 'news', description: 'News and headlines', sub_domain_count: 1 }),
])

/** Vertical capability catalog. */
export const DEFAULT_SUB_DOMAINS = Object.freeze([
  Object.freeze({
    domain: 'web',
    description: 'General web search',
    sub_domains: [
      Object.freeze({
        sub_domain: 'web.general',
        description: 'General web results',
        params: {
          site: Object.freeze({ description: 'Restrict to one site', required: false, sort_order: 2 }),
          freshness: Object.freeze({ description: 'Recency window', required: true, sort_order: 1 }),
        },
      }),
      Object.freeze({
        sub_domain: 'web.images',
        description: 'Image results',
        params: {},
      }),
    ],
  }),
  Object.freeze({
    domain: 'news',
    description: 'News and headlines',
    sub_domains: [
      Object.freeze({
        sub_domain: 'news.headlines',
        description: 'Top headlines',
        params: { language: Object.freeze({ description: 'Language hint', required: false }) },
      }),
    ],
  }),
])

/** Default success payload per operation; scenarios may override individual arms. */
const DEFAULT_OK_PAYLOADS = Object.freeze({
  search: () => searchPayload(),
  extract: () => extractPayload(),
  domains: () => domainsPayload(),
  'sub-domains': () => subDomainsPayload(),
})

function ratelimitHeaders(overrides = {}) {
  const { limit, remaining, resetInSeconds } = { ...DEFAULT_RATELIMIT, ...overrides }
  return {
    'x-ratelimit-limit': String(limit),
    'x-ratelimit-remaining': String(remaining),
    'x-ratelimit-reset': String(nowSeconds() + resetInSeconds),
  }
}

/** A success scenario: 200 + envelope + rate-limit headers. */
function ok(payloadOverrides = {}, extra = {}) {
  return {
    status: 200,
    headers: ratelimitHeaders(extra.ratelimit),
    ...extra,
    payloads: { ...DEFAULT_OK_PAYLOADS, ...payloadOverrides },
  }
}

/** An error scenario: non-2xx status with an envelope body. */
function error(status, message, extra = {}) {
  return {
    status,
    body: (context) =>
      envelope({ code: status, message, requestId: context.requestId, data: {} }),
    ...extra,
  }
}

/**
 * Every scenario the mock can serve, keyed by scenario name.
 *
 * Fields:
 * - status      HTTP status (default 200)
 * - headers     extra response headers
 * - payloads    per-operation success data; used when body is absent
 * - body        (context) => unknown JSON body
 * - rawBody     exact body text, bypassing JSON serialization (malformed JSON)
 * - contentType override
 * - delayMs     delay before the response starts
 * - hang        never respond (client timeout)
 * - destroy     destroy the socket without a response (network error)
 * - chunked     stream the body in chunks (no content-length)
 * - sequence    ordered scenario names; each use advances the cursor
 */
export const SCENARIOS = Object.freeze({
  // ---- success families -------------------------------------------------
  success: Object.freeze({
    description: '200 with three citeable results plus rate-limit headers',
    ...ok(),
  }),
  'success-empty': Object.freeze({
    description: '200 with an empty results array (free per pricing rules)',
    ...ok({ search: () => searchPayload({ results: [], totalResults: 0 }) }),
  }),
  'success-url-less': Object.freeze({
    description: '200 with citeable plus URL-less structured results',
    ...ok({
      search: () =>
        searchPayload({
          results: [DEFAULT_SEARCH_RESULTS[0], ...URL_LESS_RESULTS],
          urlLessResults: URL_LESS_RESULTS.length,
        }),
    }),
  }),
  'success-invalid-url': Object.freeze({
    description: '200 with invalid-URL results that must be dropped and counted',
    ...ok({
      search: () =>
        searchPayload({
          results: [DEFAULT_SEARCH_RESULTS[0], ...INVALID_URL_RESULTS],
          totalResults: 1 + INVALID_URL_RESULTS.length,
          droppedInvalidUrlResults: INVALID_URL_RESULTS.length,
        }),
    }),
  }),
  'success-content': Object.freeze({
    description: '200 with cleaned content on every result',
    ...ok({ search: () => searchPayload({ results: CONTENT_RESULTS }) }),
  }),
  'success-multi': Object.freeze({
    description: '200 with five citeable results for maxResults assertions',
    ...ok({ search: () => searchPayload({ results: MANY_RESULTS }) }),
  }),
  'success-slow': Object.freeze({
    description: '200 after a short delay (latency / ordering assertions)',
    ...ok(undefined, { delayMs: 150 }),
  }),
  'success-qps-exhausted': Object.freeze({
    description: '200 whose QPS headers report zero remaining (bucket update)',
    ...ok(undefined, { ratelimit: { limit: 10, remaining: 0, resetInSeconds: 1 } }),
  }),
  'success-open': Object.freeze({
    description: '200 with a wide-open QPS window (throughput and pool-limit isolation)',
    ...ok(undefined, { ratelimit: { limit: 1000, remaining: 999, resetInSeconds: 60 } }),
  }),

  // ---- HTTP error families ---------------------------------------------
  'error-400': Object.freeze({
    description: '400 invalid request; never retried',
    ...error(400, 'invalid request payload'),
  }),
  'error-401': Object.freeze({
    description: '401 unauthenticated; endpoint becomes auth-failed',
    ...error(401, 'invalid api key'),
  }),
  'error-402-credentials': Object.freeze({
    description: '402 quota exhausted whose body carries credential-looking fields',
    status: 402,
    headers: { 'retry-after': '1' },
    // NOT an envelope: models the anonymous 402 bodies that may embed
    // auto-generated credentials. The core must discard this unparsed.
    body: () => ({
      message: 'quota exhausted',
      username: 'mock-anon-user-402',
      password: 'mock-password-402-must-never-surface',
      api_key: 'as_sk_mock_402_must_never_surface',
      token: 'mock-token-402-must-never-surface',
    }),
  }),
  'error-403': Object.freeze({
    description: '403 forbidden; endpoint becomes auth-failed',
    ...error(403, 'forbidden'),
  }),
  'error-415': Object.freeze({
    description: '415 unsupported media type; never retried',
    ...error(415, 'unsupported media type'),
  }),
  'error-429-retry-after': Object.freeze({
    description: '429 with a two-second Retry-After',
    status: 429,
    headers: { 'retry-after': '2', ...ratelimitHeaders({ remaining: 0 }) },
    body: (context) =>
      envelope({ code: 429, message: 'too many requests', requestId: context.requestId, data: {} }),
  }),
  'error-429-http-date': Object.freeze({
    description: '429 with an HTTP-date Retry-After (computed per response)',
    status: 429,
    // Computed per response: an absolute date fixed at module load would already
    // be in the past by the time a long test suite reaches this scenario.
    headers: () => ({ 'retry-after': new Date(Date.now() + 3000).toUTCString() }),
    body: (context) =>
      envelope({ code: 429, message: 'too many requests', requestId: context.requestId, data: {} }),
  }),
  'error-429-ratelimit-reset': Object.freeze({
    description: '429 whose wait comes from a near, response-relative x-ratelimit-reset',
    status: 429,
    headers: () => ratelimitHeaders({ limit: 10, remaining: 0, resetInSeconds: 1 }),
    body: (context) =>
      envelope({ code: 429, message: 'rate limited', requestId: context.requestId, data: {} }),
  }),
  'error-429-ratelimit-reset-far': Object.freeze({
    description: '429 whose x-ratelimit-reset exceeds the operation budget (rotate)',
    status: 429,
    headers: ratelimitHeaders({ limit: 10, remaining: 0, resetInSeconds: 120 }),
    body: (context) =>
      envelope({ code: 429, message: 'rate limited', requestId: context.requestId, data: {} }),
  }),
  'error-500': Object.freeze({
    description: '500 server error; bounded retry',
    ...error(500, 'internal server error'),
  }),
  'error-502': Object.freeze({
    description: '502 bad gateway; bounded retry',
    ...error(502, 'bad gateway'),
  }),
  'error-503': Object.freeze({
    description: '503 service unavailable; bounded retry',
    ...error(503, 'service unavailable'),
  }),

  // ---- transport / protocol families -----------------------------------
  timeout: Object.freeze({
    description: 'accept the request and never answer (client timeout)',
    hang: true,
  }),
  'network-reset': Object.freeze({
    description: 'destroy the socket without any response (network error)',
    destroy: true,
  }),
  'malformed-json': Object.freeze({
    description: '200 whose body is truncated JSON',
    status: 200,
    contentType: 'application/json',
    rawBody: '{"code": 0, "message": "ok", "data": {"results": [',
  }),
  'empty-body': Object.freeze({
    description: '200 with a zero-length body',
    status: 200,
    contentType: 'application/json',
    rawBody: '',
  }),
  'invalid-envelope': Object.freeze({
    description: '200 JSON without a data object',
    status: 200,
    body: () => ({ code: 0, message: 'ok' }),
  }),
  'data-not-object': Object.freeze({
    description: '200 JSON whose data is an array',
    status: 200,
    body: () => ({ code: 0, message: 'ok', data: [] }),
  }),
  'code-nonzero': Object.freeze({
    description: '200 whose envelope code is non-zero (upstream_error)',
    status: 200,
    body: (context) =>
      envelope({
        code: 40123,
        message: 'upstream rejected the request',
        requestId: context.requestId,
        data: {},
      }),
  }),
  'oversized-body': Object.freeze({
    description: '200 whose body exceeds the configured max response size',
    status: 200,
    chunked: true,
    body: () => ({
      code: 0,
      message: 'ok',
      request_id: nextRequestId(),
      data: {
        results: [
          {
            url: 'https://example.com/huge',
            title: 'Oversized result',
            snippet: 'OVERSIZED'.repeat(600000),
          },
        ],
        metadata: { total_results: 1, search_time_ms: 1 },
      },
    }),
  }),
  'flaky-500-then-success': Object.freeze({
    description: 'first use answers 500, later uses answer 200 (retry/recovery)',
    sequence: ['error-500', 'success'],
  }),

  // ---- operation-specific protocol errors ------------------------------
  'extract-blocked': Object.freeze({
    description: '200 with a blocked extraction business error',
    status: 200,
    body: (context) =>
      envelope({
        code: 40003,
        message: 'target blocked by extraction policy',
        requestId: context.requestId,
        errorCode: 'extract_target_blocked',
        data: {},
      }),
  }),
  'extract-invalid-url': Object.freeze({
    description: '200 with an invalid extraction URL business error',
    status: 200,
    body: (context) =>
      envelope({
        code: 40001,
        message: 'invalid extract url',
        requestId: context.requestId,
        errorCode: 'invalid_extract_url',
        data: {},
      }),
  }),
  'extract-too-large': Object.freeze({
    description: '200 with a content-too-large business error',
    status: 200,
    body: (context) =>
      envelope({
        code: 40004,
        message: 'extract content too large',
        requestId: context.requestId,
        errorCode: 'extract_content_too_large',
        data: {},
      }),
  }),
  'extract-unsupported': Object.freeze({
    description: '200 with an unsupported-content business error',
    status: 200,
    body: (context) =>
      envelope({
        code: 40005,
        message: 'unsupported content type',
        requestId: context.requestId,
        errorCode: 'extract_unsupported_content',
        data: {},
      }),
  }),
})

/** Every scenario name, in declaration order. */
export const SCENARIO_NAMES = Object.freeze(Object.keys(SCENARIOS))

/** Success-family scenario names. */
export const SUCCESS_SCENARIO_NAMES = Object.freeze(
  SCENARIO_NAMES.filter((name) => name.startsWith('success')),
)

/** HTTP-status error scenario names. */
export const ERROR_SCENARIO_NAMES = Object.freeze(
  SCENARIO_NAMES.filter((name) => name.startsWith('error')),
)

/** Transport/protocol scenario names. */
export const TRANSPORT_SCENARIO_NAMES = Object.freeze(
  SCENARIO_NAMES.filter((name) => name === 'timeout' || name === 'network-reset'),
)

/** Default scenario used when the request selects none. */
export const DEFAULT_SCENARIO = 'success'

/** Resolve a scenario by name, failing loudly on typos. */
export function getScenario(name) {
  const scenario = SCENARIOS[name]
  if (scenario === undefined) {
    throw new Error(
      'unknown mock scenario ' +
        JSON.stringify(name) +
        '; known: ' +
        SCENARIO_NAMES.join(', '),
    )
  }
  return scenario
}

function resolveSequenceName(scenarioName, scenario, context) {
  const sequence = scenario.sequence
  const pick = context.selectSequence
  if (pick === undefined) return sequence[sequence.length - 1]
  return pick(scenarioName)
}

/**
 * Build the concrete response description for one request.
 *
 * @param {string} scenarioName selected scenario
 * @param {{operation: string, requestId: string, endpointId?: string, selectSequence?: (key: string) => string}} context
 * @returns {{status: number, headers: Record<string,string>, contentType: string, bodyText: string, delayMs?: number, hang: boolean, destroy: boolean, chunked: boolean}}
 */
export function buildResponse(scenarioName, context) {
  const scenario = getScenario(scenarioName)
  const stateful =
    scenario.sequence === undefined
      ? scenario
      : getScenario(resolveSequenceName(scenarioName, scenario, context))

  const { operation, requestId } = context
  const status = stateful.status ?? 200
  const extraHeaders =
    typeof stateful.headers === 'function' ? stateful.headers(context) : (stateful.headers ?? {})
  const headers = { ...ratelimitHeaders(), ...extraHeaders }
  let bodyText
  if (stateful.rawBody !== undefined) {
    bodyText = stateful.rawBody
  } else if (stateful.body !== undefined) {
    bodyText = JSON.stringify(stateful.body({ ...context, requestId }))
  } else {
    const payloadForOperation = stateful.payloads?.[operation] ?? DEFAULT_OK_PAYLOADS[operation]
    const data = payloadForOperation === undefined ? {} : payloadForOperation()
    bodyText = JSON.stringify(envelope({ data, requestId }))
  }

  return {
    status,
    headers,
    contentType: stateful.contentType ?? 'application/json',
    bodyText,
    delayMs: stateful.delayMs,
    hang: stateful.hang === true,
    destroy: stateful.destroy === true,
    chunked: stateful.chunked === true,
  }
}
