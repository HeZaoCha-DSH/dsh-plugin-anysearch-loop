/**
 * Named mock scenarios and canonical DTO fixtures shared by the test suites.
 *
 * The wire payloads live in tools/mock-anysearch/scenarios.mjs; this module adds
 * the *expected* engine outcome per scenario, derived from
 * docs/contracts/error-taxonomy.md and docs/contracts/quota-model.md, so tests
 * assert behaviour instead of copying JSON.
 *
 * @module test/fixtures/scenarios
 */

import type { AnySearchErrorCode, BatchResult, DomainsResult, ExtractResult, QuotaHint, QuotaSnapshot, SearchResult, SearchResultItem, SubDomainsResult } from '../../src/engine.js'
import type { MockOperation, MockServer } from '../../tools/mock-anysearch/server.mjs'
import { DEFAULT_SCENARIO, SCENARIO_NAMES } from '../../tools/mock-anysearch/scenarios.mjs'

export { DEFAULT_SCENARIO, SCENARIO_NAMES }
export type { MockOperation, MockServer }

/** A quota hint attached to every successful engine result. */
export function quotaHintFixture(overrides: Partial<QuotaHint> = {}): QuotaHint {
  return {
    account: 'endpoint-1',
    limit: 1000,
    used: 1,
    estimatedRemaining: 999,
    confidence: 'estimated',
    resetAt: '2026-11-08T00:00:00Z',
    ...overrides,
  }
}

/** A canonical search result for fake-Engine tests. */
export function searchResultFixture(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    endpointId: 'endpoint-1',
    requestId: 'req_fixture_000001',
    results: [
      { title: 'Alpha result', url: 'https://example.com/alpha', snippet: 'Alpha snippet.' },
      { title: 'Beta result', url: 'https://example.com/beta', snippet: 'Beta snippet.' },
    ],
    metadata: { totalResults: 2, searchTimeMs: 12 },
    quota: quotaHintFixture(),
    ...overrides,
  }
}

/** A canonical search result item. */
export function searchResultItemFixture(overrides: Partial<SearchResultItem> = {}): SearchResultItem {
  return { title: 'Alpha result', url: 'https://example.com/alpha', snippet: 'Alpha snippet.', ...overrides }
}

/** A canonical extract result for fake-Engine tests. */
export function extractResultFixture(overrides: Partial<ExtractResult> = {}): ExtractResult {
  return {
    endpointId: 'endpoint-1',
    requestId: 'req_fixture_000002',
    url: 'https://example.com/alpha',
    title: 'Alpha article',
    content: 'Alpha cleaned content.',
    quota: quotaHintFixture(),
    ...overrides,
  }
}

/** A canonical domains result. */
export function domainsResultFixture(overrides: Partial<DomainsResult> = {}): DomainsResult {
  return {
    endpointId: 'endpoint-1',
    requestId: 'req_fixture_000003',
    domains: [
      { domain: 'web', description: 'General web search', subDomainCount: 2 },
      { domain: 'news', description: 'News and headlines', subDomainCount: 1 },
    ],
    ...overrides,
  }
}

/** A canonical sub-domains result. */
export function subDomainsResultFixture(overrides: Partial<SubDomainsResult> = {}): SubDomainsResult {
  return {
    endpointId: 'endpoint-1',
    requestId: 'req_fixture_000004',
    domains: [
      {
        domain: 'web',
        description: 'General web search',
        subDomains: [
          {
            subDomain: 'web.general',
            description: 'General web results',
            params: {
              freshness: { description: 'Recency window', required: true, sortOrder: 1 },
              site: { description: 'Restrict to one site', required: false, sortOrder: 2 },
            },
          },
        ],
      },
    ],
    ...overrides,
  }
}

/** A canonical batch result mixing one success and one failure. */
export function batchResultFixture(overrides: Partial<BatchResult> = {}): BatchResult {
  return {
    items: [
      {
        index: 0,
        query: 'alpha',
        ok: true,
        endpointId: 'endpoint-1',
        requestId: 'req_fixture_000005',
        results: [{ title: 'Alpha result', url: 'https://example.com/alpha' }],
        metadata: { totalResults: 1, searchTimeMs: 10 },
      },
      {
        index: 1,
        query: 'beta',
        ok: false,
        error: { code: 'upstream_error', message: 'upstream failed', endpointId: 'endpoint-1', httpStatus: 500 },
      },
    ],
    summary: { total: 2, succeeded: 1, failed: 1 },
    ...overrides,
  }
}

/** A canonical quota snapshot with one estimated and one authoritative account. */
export function quotaSnapshotFixture(overrides: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    generatedAt: '2026-11-07T03:00:00Z',
    day: '2026-11-07',
    resetAt: '2026-11-08T00:00:00Z',
    accounts: [
      {
        account: 'account-a',
        limit: 1000,
        used: 120,
        estimatedRemaining: 880,
        confidence: 'estimated',
        exhausted: false,
        resetAt: '2026-11-08T00:00:00Z',
      },
      {
        account: 'account-b',
        limit: 1000,
        used: 1000,
        estimatedRemaining: 0,
        confidence: 'authoritative',
        exhausted: true,
        exhaustedAt: '2026-11-07T01:00:00Z',
        last402At: '2026-11-07T01:00:00Z',
        resetAt: '2026-11-08T00:00:00Z',
      },
    ],
    endpoints: [
      {
        id: 'endpoint-1',
        host: 'api.anysearch.com',
        account: 'account-a',
        auth: 'credential',
        enabled: true,
        priority: 0,
        health: 'healthy',
        consecutiveFailures: 0,
        lastSuccessAt: '2026-11-07T02:59:00Z',
        latencyEwmaMs: 140,
        rateLimit: { limit: 10, remaining: 7, resetAt: '2026-11-07T03:00:01Z' },
      },
      {
        id: 'endpoint-2',
        host: 'api2.anysearch.com',
        account: 'account-b',
        auth: 'anonymous',
        enabled: true,
        priority: 1,
        health: 'exhausted',
        cooldownUntil: '2026-11-08T00:00:00Z',
        consecutiveFailures: 1,
        lastErrorKind: 'quota_exhausted',
        lastErrorAt: '2026-11-07T01:00:00Z',
      },
    ],
    summary: {
      accounts: 2,
      endpoints: 2,
      totalLimit: 2000,
      totalUsed: 1120,
      totalEstimatedRemaining: 880,
      exhaustedAccounts: 1,
      healthyEndpoints: 1,
    },
    ...overrides,
  }
}

/**
 * Expected engine outcome for one error scenario.
 *
 * Derived from docs/contracts/error-taxonomy.md:
 * - aborted: caller signal; invalid_request: 400/415/local validation;
 * - auth_failed: 401/403; quota_exhausted: 402; rate_limited: 429;
 * - upstream_error: 5xx/502/invalid envelope/code != 0;
 * - network_error: DNS/connect/TLS/reset; timeout: connect/request/total.
 */
export interface ErrorScenarioExpectation {
  /** Mock scenario name. */
  readonly scenario: string
  /** HTTP status the mock returns; 0 for a transport failure with no response. */
  readonly status: number
  /**
   * Whether the terminal engine error describes one upstream response
   * ('endpoint': carries httpStatus/endpointId) or the aggregate pool state
   * ('pool': "all endpoints failed authentication" / "quota exhausted for all
   * accounts"; no single response owns it).
   */
  readonly terminal: 'endpoint' | 'pool'
  /** Engine error code the core must surface. */
  readonly code: AnySearchErrorCode
  /** Whether the core may retry the same endpoint within the operation budget. */
  readonly retryable: boolean
  /** Whether the pool must rotate to another endpoint. */
  readonly rotates: boolean
  /** Whether the failure charges quota (only successes do). */
  readonly chargeable: false
  /** Short rationale taken from the contract table. */
  readonly note: string
}

/** The full error matrix the integration suite must cover. */
export const ERROR_SCENARIO_EXPECTATIONS: readonly ErrorScenarioExpectation[] = Object.freeze([
  { scenario: 'error-400', status: 400, terminal: 'endpoint', code: 'invalid_request', retryable: false, rotates: false, chargeable: false, note: '400 is a caller bug; no retry, no rotation' },
  { scenario: 'error-401', status: 401, terminal: 'pool', code: 'auth_failed', retryable: false, rotates: true, chargeable: false, note: '401 marks the endpoint auth-failed; the terminal error is the aggregate auth failure' },
  { scenario: 'error-402-credentials', status: 402, terminal: 'pool', code: 'quota_exhausted', retryable: false, rotates: true, chargeable: false, note: '402 is authoritative exhaustion; body discarded unparsed; terminal error names the UTC reset' },
  { scenario: 'error-403', status: 403, terminal: 'pool', code: 'auth_failed', retryable: false, rotates: true, chargeable: false, note: '403 is an auth failure; aggregate once every endpoint fails' },
  { scenario: 'error-415', status: 415, terminal: 'endpoint', code: 'invalid_request', retryable: false, rotates: false, chargeable: false, note: '415 is a caller bug' },
  { scenario: 'error-429-retry-after', status: 429, terminal: 'endpoint', code: 'rate_limited', retryable: true, rotates: true, chargeable: false, note: 'honour Retry-After within budget, otherwise rotate' },
  { scenario: 'error-429-http-date', status: 429, terminal: 'endpoint', code: 'rate_limited', retryable: true, rotates: true, chargeable: false, note: 'Retry-After may be an HTTP date' },
  { scenario: 'error-429-ratelimit-reset', status: 429, terminal: 'endpoint', code: 'rate_limited', retryable: true, rotates: true, chargeable: false, note: 'X-Ratelimit-Reset supplies the wait' },
  { scenario: 'error-500', status: 500, terminal: 'endpoint', code: 'upstream_error', retryable: true, rotates: true, chargeable: false, note: '5xx uses bounded backoff' },
  { scenario: 'error-502', status: 502, terminal: 'endpoint', code: 'upstream_error', retryable: true, rotates: true, chargeable: false, note: '502 uses bounded backoff' },
  { scenario: 'error-503', status: 503, terminal: 'endpoint', code: 'upstream_error', retryable: true, rotates: true, chargeable: false, note: '503 uses bounded backoff' },
  { scenario: 'timeout', status: 0, terminal: 'endpoint', code: 'timeout', retryable: true, rotates: true, chargeable: false, note: 'request timeout is retryable within the budget' },
  { scenario: 'network-reset', status: 0, terminal: 'endpoint', code: 'network_error', retryable: true, rotates: true, chargeable: false, note: 'socket reset is a network error' },
  { scenario: 'malformed-json', status: 200, terminal: 'endpoint', code: 'upstream_error', retryable: true, rotates: true, chargeable: false, note: 'invalid JSON is an invalid envelope' },
  { scenario: 'empty-body', status: 200, terminal: 'endpoint', code: 'upstream_error', retryable: true, rotates: true, chargeable: false, note: 'an empty body cannot be a valid envelope' },
  { scenario: 'invalid-envelope', status: 200, terminal: 'endpoint', code: 'upstream_error', retryable: true, rotates: true, chargeable: false, note: 'data must be an object' },
  { scenario: 'data-not-object', status: 200, terminal: 'endpoint', code: 'upstream_error', retryable: true, rotates: true, chargeable: false, note: 'data must be an object, not an array' },
  { scenario: 'code-nonzero', status: 200, terminal: 'endpoint', code: 'upstream_error', retryable: true, rotates: true, chargeable: false, note: 'code != 0 is an upstream business failure' },
  { scenario: 'extract-blocked', status: 200, terminal: 'endpoint', code: 'upstream_error', retryable: false, rotates: true, chargeable: false, note: 'extract business errors are not retried' },
])

/**
 * Code required for a response that exceeds the configured maxResponseBytes.
 *
 * Pinned by docs/contracts/error-taxonomy.md: an oversized or unparsable
 * envelope is "upstream_error" (not "invalid_request": the client request was
 * valid). The core must fail closed and charge no quota. The array shape keeps
 * suite call sites stable if the taxonomy ever gains another allowed code.
 */
export const OVERSIZED_BODY_ACCEPTED_CODES: readonly AnySearchErrorCode[] = Object.freeze(['upstream_error'])

/** Expected canonical outcome for each success-family scenario. */
export interface SuccessScenarioExpectation {
  readonly scenario: string
  readonly resultCount: number
  readonly urlLessCount: number
  readonly droppedInvalidUrlCount: number
  readonly hasContent: boolean
  readonly chargesQuota: boolean
}

/** Success-family expectations used by unit and integration suites. */
export const SUCCESS_SCENARIO_EXPECTATIONS: readonly SuccessScenarioExpectation[] = Object.freeze([
  { scenario: 'success', resultCount: 3, urlLessCount: 0, droppedInvalidUrlCount: 0, hasContent: true, chargesQuota: true },
  { scenario: 'success-empty', resultCount: 0, urlLessCount: 0, droppedInvalidUrlCount: 0, hasContent: false, chargesQuota: false },
  { scenario: 'success-url-less', resultCount: 3, urlLessCount: 2, droppedInvalidUrlCount: 0, hasContent: true, chargesQuota: true },
  { scenario: 'success-invalid-url', resultCount: 1, urlLessCount: 0, droppedInvalidUrlCount: 2, hasContent: true, chargesQuota: true },
  { scenario: 'success-content', resultCount: 2, urlLessCount: 0, droppedInvalidUrlCount: 0, hasContent: true, chargesQuota: true },
  { scenario: 'success-multi', resultCount: 5, urlLessCount: 0, droppedInvalidUrlCount: 0, hasContent: false, chargesQuota: true },
])

/** Scenario names the integration suite must exercise against the real core. */
export const REQUIRED_ERROR_SCENARIOS: readonly string[] = Object.freeze(
  ERROR_SCENARIO_EXPECTATIONS.map((expectation) => expectation.scenario),
)

/** Every scenario name the mock defines (for completeness checks). */
export const ALL_SCENARIO_NAMES: readonly string[] = Object.freeze([...SCENARIO_NAMES])

/** One endpoint pointed at a routed mock-server path. */
export interface EndpointFixture {
  readonly id: string
  readonly baseURL: string
  readonly apiKeyEnv: string
  readonly account: string
}

/**
 * Connection details for one endpoint pointed at a mock server.
 * @param server running mock server
 * @param endpointId routed endpoint id, e.g. 'a'
 */
export function endpointFixture(server: MockServer, endpointId: string): EndpointFixture {
  return {
    id: endpointId,
    baseURL: server.endpointURL(endpointId),
    apiKeyEnv: 'ANYSEARCH_API_KEY_' + endpointId.toUpperCase(),
    account: 'account-' + endpointId,
  }
}