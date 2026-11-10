/**
 * Bridge contract between the DSH-facing TypeScript adapter and the Rust core.
 *
 * The native implementation lives in `native.ts`; tests use a fake implementation.
 * All types here are lossless JSON-compatible DTOs so they can cross N-API.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/** One search request accepted by AnySearch /v1/search. */
export interface SearchRequest {
  query: string
  maxResults?: number
  tag?: string
  params?: Record<string, string | number | boolean>
  zone?: 'cn' | 'intl'
  language?: string
}

/** One canonical AnySearch search result. */
export interface SearchResultItem {
  title: string
  url?: string
  snippet?: string
  content?: string
}

/** Canonical search response returned to the DSH tool layer. */
export interface SearchResult {
  endpointId: string
  requestId?: string
  results: SearchResultItem[]
  metadata: {
    totalResults: number
    searchTimeMs: number
    urlLessResults?: number
    droppedInvalidUrlResults?: number
  }
  quota: QuotaHint
}

/** Extract request accepted by AnySearch /v1/extract. */
export interface ExtractRequest {
  url: string
}

/** Canonical extract response. */
export interface ExtractResult {
  endpointId: string
  requestId?: string
  url: string
  title: string
  content: string
  quota: QuotaHint
}

/** Top-level capability summary. */
export interface DomainSummary {
  domain: string
  description: string
  subDomainCount: number
}

/** One dynamic parameter definition. */
export interface ParamInfo {
  description: string
  required: boolean
  sortOrder?: number
}

/** One vertical capability. */
export interface SubDomain {
  subDomain: string
  description: string
  params: Record<string, ParamInfo>
}

/** One domain and its vertical capabilities. */
export interface DomainCapability {
  domain: string
  description: string
  subDomains: SubDomain[]
}

/** Result of GET /v1/domains. */
export interface DomainsResult {
  endpointId: string
  requestId?: string
  domains: DomainSummary[]
}

/** Result of GET /v1/sub-domains. */
export interface SubDomainsResult {
  endpointId: string
  requestId?: string
  domains: DomainCapability[]
}

/** One validated batch item. */
export interface BatchItem {
  request: SearchRequest
  includeContent: boolean
}

/** Successful batch item. */
export interface BatchSuccess {
  index: number
  query: string
  ok: true
  endpointId: string
  requestId?: string
  results: SearchResultItem[]
  metadata: SearchResult['metadata']
}

/** Failed batch item. */
export interface BatchFailure {
  index: number
  query: string
  ok: false
  error: {
    code: AnySearchErrorCode
    message: string
    endpointId?: string
    httpStatus?: number
    requestId?: string
    retryAfterMs?: number
    upstreamCode?: string
  }
}

/** Canonical batch response. */
export interface BatchResult {
  items: Array<BatchSuccess | BatchFailure>
  summary: { total: number; succeeded: number; failed: number }
}

/** Per-response quota hint exposed to the model-facing tools. */
export interface QuotaHint {
  account: string
  limit: number
  used: number
  estimatedRemaining: number
  confidence: 'estimated' | 'authoritative'
  resetAt: string
}

/** Request for a quota snapshot. */
export interface QuotaSnapshotRequest {
  endpointId?: string
  /**
   * Probe exactly these endpoints in one bounded-concurrency round.
   *
   * Mutually exclusive with {@link endpointId}. An explicit list is a manual
   * selection: every listed endpoint is attempted regardless of its health or
   * of the per-endpoint probe interval (disabled endpoints are reported as
   * `skipped`). The list is deduplicated by the adapter and bounded by the pool
   * endpoint limit; `${recovery.maxProbeConcurrency}` probes run at once.
   */
  endpointIds?: string[]
  probe?: boolean
  /** Force a targeted probe even when the endpoint is healthy/auth-failed. */
  force?: boolean
}

/** Account-level quota state. */
export interface AccountQuota {
  account: string
  limit: number
  used: number
  estimatedRemaining: number
  confidence: 'estimated' | 'authoritative'
  exhausted: boolean
  exhaustedAt?: string
  last402At?: string
  resetAt: string
}

/** One endpoint's health and rate-limit state. */
export interface EndpointQuota {
  id: string
  host: string
  account: string
  auth: 'anonymous' | 'credential' | 'unavailable'
  enabled: boolean
  priority: number
  health: 'healthy' | 'cooldown' | 'circuit-open' | 'auth-failed' | 'exhausted'
  cooldownUntil?: string
  consecutiveFailures: number
  lastSuccessAt?: string
  lastErrorKind?: AnySearchErrorCode
  lastErrorAt?: string
  latencyEwmaMs?: number
  rateLimit?: {
    limit: number
    remaining: number
    resetAt: string
  }
}

/** Aggregate quota summary. */
export interface QuotaSummary {
  accounts: number
  endpoints: number
  totalLimit: number
  totalUsed: number
  totalEstimatedRemaining: number
  exhaustedAccounts: number
  healthyEndpoints: number
}

/** One probe result. */
export interface ProbeResult {
  endpointId: string
  recovered: boolean
  /** True when the probe was deliberately not executed (disabled/busy/budget). */
  skipped?: boolean
  errorCode?: AnySearchErrorCode
  message: string
  consumedQuota: boolean
}

/** Canonical quota snapshot. */
export interface QuotaSnapshot {
  generatedAt: string
  day: string
  resetAt: string
  accounts: AccountQuota[]
  endpoints: EndpointQuota[]
  summary: QuotaSummary
  probe?: ProbeResult[]
  /** Normalized-configuration warnings; never contains secrets or query text. */
  warnings?: string[]
  /**
   * Where the daily ledger lives.
   *
   * `memory` means the state-file lock was unavailable and the ledger is
   * in-memory only: the estimate may under-count and is explicitly degraded.
   * Omitted means `file` (the normal durable ledger).
   */
  stateMode?: 'file' | 'memory'
}

/**
 * Stable error codes shared by the engine, the engine adapters and the tools.
 *
 * This is the single source of truth: `src/errors.ts`, `src/native-engine.ts`
 * and the tool schemas derive their lists from it instead of copying strings.
 */
export const ANYSEARCH_ERROR_CODES = [
  'aborted',
  'invalid_request',
  'auth_failed',
  'quota_exhausted',
  'rate_limited',
  'upstream_error',
  'network_error',
  'timeout',
  'internal',
  /**
   * No endpoint is eligible (all disabled, unavailable or exhausted): the pool
   * cannot serve the request. Distinct from `internal`, which means a genuine
   * programming/state corruption.
   */
  'no_eligible_endpoint',
] as const

/** Stable error codes. */
export type AnySearchErrorCode = (typeof ANYSEARCH_ERROR_CODES)[number]

/** Normalized error surfaced by the engine. */
export class AnySearchError extends Error {
  readonly code: AnySearchErrorCode
  readonly endpointId?: string
  readonly httpStatus?: number
  readonly retryAfterMs?: number
  readonly requestId?: string
  /** Upstream AnySearch business code when the response supplied one. */
  readonly upstreamCode?: string
  readonly attempts: number

  constructor(message: string, options: {
    code: AnySearchErrorCode
    endpointId?: string
    httpStatus?: number
    retryAfterMs?: number
    requestId?: string
    upstreamCode?: string
    attempts?: number
    cause?: unknown
  }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'AnySearchError'
    this.code = options.code
    this.endpointId = options.endpointId
    this.httpStatus = options.httpStatus
    this.retryAfterMs = options.retryAfterMs
    this.requestId = options.requestId
    this.upstreamCode = options.upstreamCode
    this.attempts = options.attempts ?? 0
  }
}

/** Call identity and cancellation for one engine operation. */
export interface EngineCallContext {
  requestId: string
  signal?: AbortSignal
}

/** Engine abstraction used by providers/tools and by tests. */
export interface Engine {
  search(request: SearchRequest, context: EngineCallContext): Promise<SearchResult>
  extract(request: ExtractRequest, context: EngineCallContext): Promise<ExtractResult>
  listDomains(context: EngineCallContext): Promise<DomainsResult>
  getSubDomains(domains: string[], context: EngineCallContext): Promise<SubDomainsResult>
  batchSearch(items: BatchItem[], context: EngineCallContext): Promise<BatchResult>
  quotaSnapshot(request: QuotaSnapshotRequest, context: EngineCallContext): Promise<QuotaSnapshot>
  cancel(requestId: string): void
  flush(): Promise<void>
  shutdown(): Promise<void>
}
