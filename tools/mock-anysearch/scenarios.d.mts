/**
 * Type declarations for tools/mock-anysearch/scenarios.mjs.
 * @module tools/mock-anysearch/scenarios
 */

/** Operation names served by the mock, derived from the request path. */
export type MockOperation = 'search' | 'extract' | 'domains' | 'sub-domains'

/** Context handed to a scenario body builder. */
export interface ScenarioContext {
  readonly operation: MockOperation
  readonly requestId: string
  readonly endpointId?: string
  readonly selectSequence?: (scenarioName: string) => string
}

/** Concrete response description produced by buildResponse. */
export interface BuiltResponse {
  readonly status: number
  readonly headers: Record<string, string>
  readonly contentType: string
  readonly bodyText: string
  readonly delayMs?: number
  readonly hang: boolean
  readonly destroy: boolean
  readonly chunked: boolean
}

/** One search result as it appears on the wire. */
export interface WireSearchResult {
  readonly url?: string
  readonly title: string
  readonly snippet?: string
  readonly content?: string
}

/** Search response data arm. */
export interface WireSearchData {
  results: readonly WireSearchResult[]
  metadata: {
    total_results: number
    search_time_ms: number
    url_less_results?: number
    dropped_invalid_url_results?: number
  }
}

/** Rate-limit header values attached to successful mock responses. */
export interface MockRateLimit {
  readonly limit: number
  readonly remaining: number
  readonly resetInSeconds: number
}

/** A mock scenario definition. */
export interface ScenarioDefinition {
  readonly description?: string
  readonly status?: number
  readonly headers?: Record<string, string> | ((context: ScenarioContext) => Record<string, string>)
  readonly payloads?: Partial<Record<MockOperation, () => unknown>>
  readonly body?: (context: ScenarioContext) => unknown
  readonly rawBody?: string
  readonly contentType?: string
  readonly delayMs?: number
  readonly hang?: boolean
  readonly destroy?: boolean
  readonly chunked?: boolean
  readonly sequence?: readonly string[]
  readonly ratelimit?: MockRateLimit
}

export declare const OPERATIONS: readonly MockOperation[]
export declare const DEFAULT_RATELIMIT: MockRateLimit
export declare function nowSeconds(): number
export declare function nextRequestId(): string
export declare function envelope(options?: {
  code?: number
  message?: string
  data?: unknown
  requestId?: string | null
  errorCode?: string
}): Record<string, unknown>
export declare function searchPayload(options?: {
  results?: readonly WireSearchResult[]
  totalResults?: number
  searchTimeMs?: number
  urlLessResults?: number
  droppedInvalidUrlResults?: number
}): WireSearchData
export declare function extractPayload(options?: {
  url?: string
  title?: string
  content?: string
}): { url: string; title: string; content: string }
export declare function domainsPayload(
  domains?: readonly { domain: string; description: string; sub_domain_count: number }[],
): { domains: readonly unknown[] }
export declare function subDomainsPayload(domains?: readonly unknown[]): { domains: readonly unknown[] }
export declare const DEFAULT_SEARCH_RESULTS: readonly WireSearchResult[]
export declare const URL_LESS_RESULTS: readonly WireSearchResult[]
export declare const INVALID_URL_RESULTS: readonly WireSearchResult[]
export declare const CONTENT_RESULTS: readonly WireSearchResult[]
export declare const MANY_RESULTS: readonly WireSearchResult[]
export declare const DEFAULT_DOMAINS: readonly { domain: string; description: string; sub_domain_count: number }[]
export declare const DEFAULT_SUB_DOMAINS: readonly unknown[]
export declare const SCENARIOS: Readonly<Record<string, ScenarioDefinition>>
export declare const SCENARIO_NAMES: readonly string[]
export declare const SUCCESS_SCENARIO_NAMES: readonly string[]
export declare const ERROR_SCENARIO_NAMES: readonly string[]
export declare const TRANSPORT_SCENARIO_NAMES: readonly string[]
export declare const DEFAULT_SCENARIO: string
export declare function getScenario(name: string): ScenarioDefinition
export declare function buildResponse(scenarioName: string, context: ScenarioContext): BuiltResponse
