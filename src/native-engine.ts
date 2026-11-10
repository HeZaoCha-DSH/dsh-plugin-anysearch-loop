/**
 * Engine implementation over the N-API bridge.
 *
 * This module owns the JSON DTO boundary: it validates and normalizes engine
 * inputs, forwards one operation to `AnySearchCore`, parses and validates the
 * JSON response, and maps native failures through `toAnySearchError`.
 *
 * Credentials are resolved through the injected resolver on every operation so
 * credential rotation and env changes apply to the next request. The credential
 * map is never cached, logged, or persisted.
 */

import { randomUUID } from 'node:crypto'
import {
  ANYSEARCH_ERROR_CODES,
  AnySearchError,
  type AccountQuota,
  type AnySearchErrorCode,
  type BatchItem,
  type BatchResult,
  type DomainsResult,
  type EndpointQuota,
  type Engine,
  type EngineCallContext,
  type ExtractRequest,
  type ExtractResult,
  type ProbeResult,
  type QuotaHint,
  type QuotaSnapshot,
  type QuotaSnapshotRequest,
  type SearchRequest,
  type SearchResult,
  type SearchResultItem,
  type SubDomainsResult,
} from './engine.js'
import { toAnySearchError } from './errors.js'
import {
  FORBIDDEN_JSON_KEYS,
  MAX_BATCH_SEARCH_ITEMS,
  MAX_CAPABILITY_DOMAINS,
  MAX_PROBE_TARGETS,
  MAX_PROBE_TARGET_CHARS,
  MAX_SEARCH_RESULTS,
} from './limits.js'

/** Longest single core warning kept verbatim. */
const MAX_WARNING_CHARS = 200
/** Maximum number of core warnings surfaced at once. */
const MAX_WARNINGS = 32
/** Longest core version string kept verbatim. */
const MAX_CORE_VERSION_CHARS = 64

/**
 * Shape of the napi-rs generated `AnySearchCore` class.
 *
 * All payloads are JSON strings to keep the ABI stable (see
 * `docs/contracts/napi-api.md`). Methods reject with a JS `Error` whose
 * message starts with `AnySearchError:<code>:`.
 *
 * `warnings()`/`coreVersion()` are optional so the TypeScript adapter keeps
 * working against an older native artifact (the host then simply has no core
 * diagnostics to log).
 */
export interface NativeCore {
  search(requestJson: string, credentialsJson: string, requestId: string): Promise<string> | string
  extract(requestJson: string, credentialsJson: string, requestId: string): Promise<string> | string
  listDomains(credentialsJson: string, requestId: string): Promise<string> | string
  getSubDomains(domainsJson: string, credentialsJson: string, requestId: string): Promise<string> | string
  batchSearch(itemsJson: string, credentialsJson: string, requestId: string): Promise<string> | string
  quotaSnapshot(optionsJson: string, credentialsJson: string, requestId: string): Promise<string> | string
  cancel(requestId: string): void
  flush(): Promise<void> | void
  shutdown(): Promise<void> | void
  /** Normalized core warnings (never secrets/query/URLs); optional on old artifacts. */
  warnings?(): string[]
  /** Core build version for diagnostics; optional on old artifacts. */
  coreVersion?(): string
}

/** Options for {@link NativeEngineImpl}. */
export interface NativeEngineImplOptions {
  core: NativeCore
  /** Resolved per operation; missing/undefined entries mean anonymous access. */
  resolveCredentials: () => Promise<Record<string, string | undefined>>
  /** Number of enabled endpoints (renderer hint only). */
  endpointCount?: number
  /**
   * Bounded wait for in-flight operations during `shutdown()`.
   *
   * The core cancels its cancellation registry first, so this only bounds how
   * long a stuck call may delay release of the native core. Defaults to 2 s.
   */
  drainTimeoutMs?: number
}

/** Default bounded wait for in-flight calls while shutting down. */
export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 2_000

/** Engine implementation backed by the Rust N-API core. */
export class NativeEngineImpl implements Engine {
  /** Number of configured endpoints; the search renderer uses this only to decide whether to show the endpoint id. */
  readonly endpointCount: number

  private readonly core: NativeCore
  private readonly resolveCredentials: () => Promise<Record<string, string | undefined>>
  private readonly drainTimeoutMs: number
  /** Request ids accepted but not settled yet; cancelled on shutdown. */
  private readonly inFlight = new Set<string>()
  private readonly settleWaiters = new Set<() => void>()
  private shutdownTask: Promise<void> | undefined
  private stopping = false
  private closed = false

  constructor(options: NativeEngineImplOptions) {
    this.core = options.core
    this.resolveCredentials = options.resolveCredentials
    this.endpointCount = Number.isSafeInteger(options.endpointCount) && (options.endpointCount ?? 0) > 0 ? (options.endpointCount as number) : 1
    this.drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS
  }

  async search(request: SearchRequest, context: EngineCallContext): Promise<SearchResult> {
    const dto = normalizeSearchRequest(request)
    return this.invoke('search', context, async (requestId, credentialsJson) => {
      return parseSearchResult(await this.core.search(JSON.stringify(dto), credentialsJson, requestId))
    })
  }

  async extract(request: ExtractRequest, context: EngineCallContext): Promise<ExtractResult> {
    const dto = normalizeExtractRequest(request)
    return this.invoke('extract', context, async (requestId, credentialsJson) => {
      return parseExtractResult(await this.core.extract(JSON.stringify(dto), credentialsJson, requestId))
    })
  }

  async listDomains(context: EngineCallContext): Promise<DomainsResult> {
    return this.invoke('domains', context, async (requestId, credentialsJson) => {
      return parseDomainsResult(await this.core.listDomains(credentialsJson, requestId))
    })
  }

  async getSubDomains(domains: string[], context: EngineCallContext): Promise<SubDomainsResult> {
    const dto = normalizeDomains(domains)
    return this.invoke('sub_domains', context, async (requestId, credentialsJson) => {
      return parseSubDomainsResult(await this.core.getSubDomains(JSON.stringify(dto), credentialsJson, requestId))
    })
  }

  async batchSearch(items: BatchItem[], context: EngineCallContext): Promise<BatchResult> {
    const dto = normalizeBatchItems(items)
    return this.invoke('batch', context, async (requestId, credentialsJson) => {
      return parseBatchResult(await this.core.batchSearch(JSON.stringify(dto), credentialsJson, requestId))
    })
  }

  async quotaSnapshot(request: QuotaSnapshotRequest, context: EngineCallContext): Promise<QuotaSnapshot> {
    const dto = normalizeQuotaSnapshotRequest(request)
    return this.invoke('quota', context, async (requestId, credentialsJson) => {
      return parseQuotaSnapshot(await this.core.quotaSnapshot(JSON.stringify(dto), credentialsJson, requestId))
    })
  }

  /**
   * Bounded, sanitized diagnostics from the native core.
   *
   * The host logs these and never renders them to the model. Control characters
   * are replaced, each entry is bounded, duplicates are removed and at most
   * {@link MAX_WARNINGS} entries are returned; a failing/absent method is not an
   * error (older native artifacts have no diagnostics accessor).
   *
   * @returns safe warning strings, newest artifact first, bounded.
   */
  warnings(): string[] {
    const read = this.core.warnings
    if (typeof read !== 'function') return []
    let raw: string[]
    try {
      raw = read.call(this.core)
    } catch {
      return []
    }
    const values = Array.isArray(raw) ? raw : []
    const cleaned: string[] = []
    const seen = new Set<string>()
    for (const value of values) {
      if (typeof value !== 'string') continue
      const warning = sanitizeCoreText(value, MAX_WARNING_CHARS)
      if (warning.length === 0 || seen.has(warning)) continue
      seen.add(warning)
      cleaned.push(warning)
      if (cleaned.length >= MAX_WARNINGS) break
    }
    return cleaned
  }

  /** Native core build version, bounded; `undefined` on old artifacts. */
  coreVersion(): string | undefined {
    const read = this.core.coreVersion
    if (typeof read !== 'function') return undefined
    try {
      const value = read.call(this.core)
      if (typeof value !== 'string') return undefined
      const version = sanitizeCoreText(value, MAX_CORE_VERSION_CHARS)
      return version.length === 0 ? undefined : version
    } catch {
      return undefined
    }
  }

  cancel(requestId: string): void {
    try {
      this.core.cancel(requestId)
    } catch {
      // Cancellation is best-effort and must never surface a new failure.
    }
  }

  async flush(): Promise<void> {
    if (this.closed) return
    const flush = this.core.flush
    if (typeof flush !== 'function') return
    try {
      await flush.call(this.core)
    } catch (error) {
      throw toAnySearchError(error)
    }
  }

  async shutdown(): Promise<void> {
    this.shutdownTask ??= this.performShutdown()
    return this.shutdownTask
  }

  /**
   * Stop accepting calls, cancel the accepted ones, then close the native core.
   *
   * Cancellation goes through the core registry so every in-flight operation
   * settles through its normal completion path (`aborted`); the bounded wait only
   * protects disposal latency, after which the core is closed regardless.
   */
  private async performShutdown(): Promise<void> {
    if (this.closed) return
    this.stopping = true
    // Snapshot is implicit: deleting the current entry during Set iteration is safe.
    for (const requestId of this.inFlight) {
      try {
        this.core.cancel(requestId)
      } catch {
        // Best effort: the core shutdown below still cancels its registry.
      }
    }
    await this.waitForInFlight(this.drainTimeoutMs)
    this.stopping = false
    this.closed = true
    const shutdown = this.core.shutdown
    if (typeof shutdown !== 'function') return
    try {
      await shutdown.call(this.core)
    } catch (error) {
      throw toAnySearchError(error)
    }
  }

  /** Resolve once every accepted call settled, or after the bound elapses. */
  private waitForInFlight(timeoutMs: number): Promise<void> {
    if (this.inFlight.size === 0) return Promise.resolve()
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        this.settleWaiters.delete(waiter)
        clearTimeout(timer)
        resolve()
      }
      const waiter = (): void => finish()
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      this.settleWaiters.add(waiter)
      if (this.inFlight.size === 0) finish()
    })
  }

  private releaseSettleWaiters(): void {
    for (const waiter of this.settleWaiters) waiter()
  }

  private async invoke<T>(
    operation: string,
    context: EngineCallContext,
    call: (requestId: string, credentialsJson: string) => Promise<T>,
  ): Promise<T> {
    if (this.closed) {
      throw new AnySearchError('AnySearch engine is shut down', { code: 'internal' })
    }
    if (this.stopping) {
      throw new AnySearchError('AnySearch engine is shutting down', { code: 'internal' })
    }
    const requestId = normalizeRequestId(context.requestId)
    const signal = context.signal
    if (isAborted(signal)) {
      throw new AnySearchError(`AnySearch ${operation} aborted`, { code: 'aborted', requestId })
    }
    const onAbort = (): void => {
      try {
        this.core.cancel(requestId)
      } catch {
        // Best-effort; the completion path still settles.
      }
    }
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
    this.inFlight.add(requestId)
    try {
      const credentialsJson = JSON.stringify(await this.resolveCredentialMap())
      // Shutdown may have started while the credential store was resolved: do not
      // hand the id to the core after it was cancelled for shutdown.
      this.assertRunning()
      if (isAborted(signal)) {
        throw new AnySearchError(`AnySearch ${operation} aborted`, { code: 'aborted', requestId })
      }
      const result = await call(requestId, credentialsJson)
      if (isAborted(signal)) {
        throw new AnySearchError(`AnySearch ${operation} aborted`, { code: 'aborted', requestId })
      }
      // The engine may have been closed while the call was in flight: never report
      // a success that the host already gave up on (shutdown waits for this path).
      this.assertRunning()
      return result
    } catch (error) {
      throw toAnySearchError(error)
    } finally {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      this.inFlight.delete(requestId)
      if (this.inFlight.size === 0) this.releaseSettleWaiters()
    }
  }

  /** Reject work that arrives while shutdown is in progress. */
  private assertRunning(): void {
    if (this.closed) throw new AnySearchError('AnySearch engine is shut down', { code: 'internal' })
    if (this.stopping) throw new AnySearchError('AnySearch engine is shutting down', { code: 'internal' })
  }

  private async resolveCredentialMap(): Promise<Record<string, string>> {
    let resolved: Record<string, string | undefined>
    try {
      resolved = await this.resolveCredentials()
    } catch (error) {
      throw toAnySearchError(error)
    }
    const entries: Array<[string, string]> = []
    for (const [endpointId, value] of Object.entries(resolved)) {
      if (typeof value === 'string' && value.length > 0) entries.push([endpointId, value])
    }
    return Object.fromEntries(entries) as Record<string, string>
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function normalizeRequestId(requestId: string): string {
  return typeof requestId === 'string' && requestId.trim().length > 0 ? requestId : randomUUID()
}

function invalid(message: string): AnySearchError {
  return new AnySearchError(message, { code: 'invalid_request' })
}

function normalizeSearchRequest(request: SearchRequest): SearchRequest {
  if (typeof request !== 'object' || request === null) throw invalid('search request must be an object')
  if (typeof request.query !== 'string') throw invalid('query must be a string')
  const query = request.query.trim()
  if (query.length === 0) throw invalid('query must be a non-empty string')
  const dto: SearchRequest = { query }
  if (request.maxResults !== undefined) {
    if (!Number.isSafeInteger(request.maxResults) || request.maxResults < 1 || request.maxResults > MAX_SEARCH_RESULTS) {
      throw invalid(`maxResults must be an integer from 1 to ${MAX_SEARCH_RESULTS}`)
    }
    dto.maxResults = request.maxResults
  }
  if (request.tag !== undefined) {
    if (typeof request.tag !== 'string' || request.tag.trim().length === 0) throw invalid('tag must be a non-empty string')
    dto.tag = request.tag.trim()
  }
  if (request.language !== undefined) {
    if (typeof request.language !== 'string' || request.language.trim().length === 0) {
      throw invalid('language must be a non-empty string')
    }
    dto.language = request.language.trim()
  }
  if (request.zone !== undefined) {
    if (request.zone !== 'cn' && request.zone !== 'intl') throw invalid('zone must be cn or intl')
    dto.zone = request.zone
  }
  if (request.params !== undefined) {
    dto.params = normalizeParams(request.params)
  }
  return dto
}

function normalizeParams(params: Record<string, string | number | boolean>): Record<string, string | number | boolean> {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw invalid('params must be an object')
  const normalized: Record<string, string | number | boolean> = Object.create(null) as Record<
    string,
    string | number | boolean
  >
  for (const [key, value] of Object.entries(params)) {
    if (key.trim().length === 0) throw invalid('params keys must be non-empty strings')
    if (FORBIDDEN_JSON_KEYS.has(key)) throw invalid(`params.${key} is not an allowed parameter name`)
    if (typeof value === 'string' || typeof value === 'boolean') {
      normalized[key] = value
      continue
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      normalized[key] = value
      continue
    }
    throw invalid(`params.${key} must be a string, finite number, or boolean`)
  }
  return normalized
}

function normalizeExtractRequest(request: ExtractRequest): ExtractRequest {
  if (typeof request !== 'object' || request === null || typeof request.url !== 'string') {
    throw invalid('extract request must carry a URL string')
  }
  const url = request.url.trim()
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw invalid('extract URL must be an absolute HTTP(S) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid('extract URL must use HTTP or HTTPS')
  }
  return { url }
}

function normalizeDomains(domains: string[]): string[] {
  if (!Array.isArray(domains)) throw invalid('domains must be an array')
  if (domains.length === 0) throw invalid('domains must contain at least one domain')
  if (domains.length > MAX_CAPABILITY_DOMAINS) throw invalid(`domains must contain at most ${MAX_CAPABILITY_DOMAINS} domains`)
  return domains.map((domain) => {
    if (typeof domain !== 'string' || domain.trim().length === 0) throw invalid('domains must not contain blank values')
    return domain.trim()
  })
}

function normalizeBatchItems(items: BatchItem[]): BatchItem[] {
  if (!Array.isArray(items)) throw invalid('batch items must be an array')
  if (items.length === 0) throw invalid('batch items must contain at least one search')
  if (items.length > MAX_BATCH_SEARCH_ITEMS) throw invalid(`batch items must contain at most ${MAX_BATCH_SEARCH_ITEMS} searches`)
  return items.map((item, index) => {
    if (typeof item !== 'object' || item === null) throw invalid(`batch item ${index} must be an object`)
    if (typeof item.includeContent !== 'boolean') throw invalid(`batch item ${index} must declare includeContent`)
    return { request: normalizeSearchRequest(item.request), includeContent: item.includeContent }
  })
}

function normalizeQuotaSnapshotRequest(request: QuotaSnapshotRequest): {
  endpointId?: string
  endpointIds?: string[]
  probe: boolean
  force: boolean
} {
  if (typeof request !== 'object' || request === null) throw invalid('quota request must be an object')
  const dto: { endpointId?: string; endpointIds?: string[]; probe: boolean; force: boolean } = {
    probe: request.probe === true,
    force: request.force === true,
  }
  if (request.endpointId !== undefined) {
    if (typeof request.endpointId !== 'string' || request.endpointId.trim().length === 0) {
      throw invalid('endpointId must be a non-empty string')
    }
    dto.endpointId = request.endpointId.trim()
  }
  if (request.endpointIds !== undefined) {
    if (dto.endpointId !== undefined) {
      throw invalid('endpointId and endpointIds are mutually exclusive')
    }
    dto.endpointIds = normalizeProbeTargets(request.endpointIds)
  }
  return dto
}

/**
 * Validate one explicit probe batch.
 *
 * The list is deduplicated (order preserved) and bounded so a single request
 * can never fan out past the pool limit. Each id obeys the same grammar as a
 * configured endpoint id; the core rejects ids that are not configured.
 */
function normalizeProbeTargets(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalid('endpointIds must be an array')
  if (value.length === 0) throw invalid('endpointIds must not be empty')
  if (value.length > MAX_PROBE_TARGETS) {
    throw invalid(`endpointIds must contain at most ${MAX_PROBE_TARGETS} ids`)
  }
  const seen = new Set<string>()
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') throw invalid('endpointIds must contain strings')
    const trimmed = entry.trim()
    if (trimmed.length === 0) throw invalid('endpointIds must not contain blank values')
    if (trimmed.length > MAX_PROBE_TARGET_CHARS) throw invalid('endpointIds contains an id that is too long')
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    ids.push(trimmed)
  }
  return ids
}

// ---------------------------------------------------------------------------
// Native payload validation
// ---------------------------------------------------------------------------

function parseSearchResult(raw: unknown): SearchResult {
  const record = parsePayload(raw, 'search')
  const result: SearchResult = {
    endpointId: requireString(record, 'endpointId', 'SearchResult'),
    results: requireArray(record, 'results', 'SearchResult').map((item, index) => parseSearchItem(item, `SearchResult.results[${index}]`)),
    metadata: parseMetadata(requireRecordField(record, 'metadata', 'SearchResult'), 'SearchResult.metadata'),
    quota: parseQuotaHint(requireRecordField(record, 'quota', 'SearchResult'), 'SearchResult.quota'),
    ...optionalStringField(record, 'requestId') === undefined ? {} : { requestId: optionalStringField(record, 'requestId') },
  }
  return result
}

function parseSearchItem(value: unknown, path: string): SearchResultItem {
  const record = requireRecord(value, path)
  const item: SearchResultItem = { title: requireString(record, 'title', path) }
  const url = optionalStringField(record, 'url')
  if (url !== undefined) item.url = url
  const snippet = optionalStringField(record, 'snippet')
  if (snippet !== undefined) item.snippet = snippet
  const content = optionalStringField(record, 'content')
  if (content !== undefined) item.content = content
  return item
}

function parseMetadata(value: Record<string, unknown>, path: string): SearchResult['metadata'] {
  const metadata: SearchResult['metadata'] = {
    totalResults: requireInteger(value, 'totalResults', path, 0),
    searchTimeMs: requireInteger(value, 'searchTimeMs', path, 0),
  }
  const urlLess = optionalIntegerField(value, 'urlLessResults', path, 0)
  if (urlLess !== undefined) metadata.urlLessResults = urlLess
  const dropped = optionalIntegerField(value, 'droppedInvalidUrlResults', path, 0)
  if (dropped !== undefined) metadata.droppedInvalidUrlResults = dropped
  return metadata
}

function parseQuotaHint(value: Record<string, unknown>, path: string): QuotaHint {
  return {
    account: requireString(value, 'account', path),
    limit: requireInteger(value, 'limit', path, 0),
    used: requireInteger(value, 'used', path, 0),
    estimatedRemaining: requireInteger(value, 'estimatedRemaining', path, 0),
    confidence: requireEnum(value, 'confidence', path, ['estimated', 'authoritative'] as const),
    resetAt: requireString(value, 'resetAt', path),
  }
}

function parseExtractResult(raw: unknown): ExtractResult {
  const record = parsePayload(raw, 'extract')
  return {
    endpointId: requireString(record, 'endpointId', 'ExtractResult'),
    url: requireString(record, 'url', 'ExtractResult'),
    title: requireString(record, 'title', 'ExtractResult'),
    content: requireString(record, 'content', 'ExtractResult'),
    quota: parseQuotaHint(requireRecordField(record, 'quota', 'ExtractResult'), 'ExtractResult.quota'),
    ...optionalStringField(record, 'requestId') === undefined ? {} : { requestId: optionalStringField(record, 'requestId') },
  }
}

function parseDomainsResult(raw: unknown): DomainsResult {
  const record = parsePayload(raw, 'domains')
  return {
    endpointId: requireString(record, 'endpointId', 'DomainsResult'),
    domains: requireArray(record, 'domains', 'DomainsResult').map((value, index) => {
      const path = `DomainsResult.domains[${index}]`
      const domain = requireRecord(value, path)
      return {
        domain: requireString(domain, 'domain', path),
        description: requireString(domain, 'description', path),
        subDomainCount: requireInteger(domain, 'subDomainCount', path, 0),
      }
    }),
    ...optionalStringField(record, 'requestId') === undefined ? {} : { requestId: optionalStringField(record, 'requestId') },
  }
}

function parseSubDomainsResult(raw: unknown): SubDomainsResult {
  const record = parsePayload(raw, 'sub_domains')
  return {
    endpointId: requireString(record, 'endpointId', 'SubDomainsResult'),
    domains: requireArray(record, 'domains', 'SubDomainsResult').map((value, index) => {
      const path = `SubDomainsResult.domains[${index}]`
      const domain = requireRecord(value, path)
      return {
        domain: requireString(domain, 'domain', path),
        description: requireString(domain, 'description', path),
        subDomains: requireArray(domain, 'subDomains', path).map((rawSubDomain, subIndex) => {
          const subPath = `${path}.subDomains[${subIndex}]`
          const subDomain = requireRecord(rawSubDomain, subPath)
          const rawParams = requireRecordField(subDomain, 'params', subPath)
          const params: Record<string, { description: string; required: boolean; sortOrder?: number }> = {}
          for (const [name, rawInfo] of Object.entries(rawParams)) {
            const infoPath = `${subPath}.params.${name}`
            const info = requireRecord(rawInfo, infoPath)
            const entry: { description: string; required: boolean; sortOrder?: number } = {
              description: requireString(info, 'description', infoPath),
              required: requireBoolean(info, 'required', infoPath),
            }
            const sortOrder = optionalIntegerField(info, 'sortOrder', infoPath, Number.MIN_SAFE_INTEGER)
            if (sortOrder !== undefined) entry.sortOrder = sortOrder
            params[name] = entry
          }
          return {
            subDomain: requireString(subDomain, 'subDomain', subPath),
            description: requireString(subDomain, 'description', subPath),
            params,
          }
        }),
      }
    }),
    ...optionalStringField(record, 'requestId') === undefined ? {} : { requestId: optionalStringField(record, 'requestId') },
  }
}

function parseBatchResult(raw: unknown): BatchResult {
  const record = parsePayload(raw, 'batch')
  const items = requireArray(record, 'items', 'BatchResult').map((value, index) => {
    const path = `BatchResult.items[${index}]`
    const item = requireRecord(value, path)
    const itemIndex = requireInteger(item, 'index', path, 0)
    const query = requireString(item, 'query', path)
    if (item.ok === true) {
      return {
        index: itemIndex,
        query,
        ok: true as const,
        endpointId: requireString(item, 'endpointId', path),
        results: requireArray(item, 'results', path).map((entry, resultIndex) =>
          parseSearchItem(entry, `${path}.results[${resultIndex}]`),
        ),
        metadata: parseMetadata(requireRecordField(item, 'metadata', path), `${path}.metadata`),
        ...optionalStringField(item, 'requestId') === undefined ? {} : { requestId: optionalStringField(item, 'requestId') },
      }
    }
    if (item.ok !== false) throw invalidPayload(`${path}.ok must be a boolean`)
    const errorPath = `${path}.error`
    const error = requireRecordField(item, 'error', errorPath)
    const retryAfterMs = optionalIntegerField(error, 'retryAfterMs', errorPath, 0)
    return {
      index: itemIndex,
      query,
      ok: false as const,
      error: {
        code: requireErrorCode(error, 'code', errorPath),
        message: requireString(error, 'message', errorPath),
        ...optionalStringField(error, 'endpointId') === undefined ? {} : { endpointId: optionalStringField(error, 'endpointId') },
        ...optionalIntegerField(error, 'httpStatus', errorPath, 100) === undefined ? {} : { httpStatus: optionalIntegerField(error, 'httpStatus', errorPath, 100) },
        ...optionalStringField(error, 'requestId') === undefined ? {} : { requestId: optionalStringField(error, 'requestId') },
        ...optionalStringField(error, 'upstreamCode') === undefined ? {} : { upstreamCode: optionalStringField(error, 'upstreamCode') },
        ...retryAfterMs === undefined ? {} : { retryAfterMs },
      },
    }
  })
  const summary = requireRecordField(record, 'summary', 'BatchResult')
  return {
    items,
    summary: {
      total: requireInteger(summary, 'total', 'BatchResult.summary', 0),
      succeeded: requireInteger(summary, 'succeeded', 'BatchResult.summary', 0),
      failed: requireInteger(summary, 'failed', 'BatchResult.summary', 0),
    },
  }
}

function parseQuotaSnapshot(raw: unknown): QuotaSnapshot {
  const record = parsePayload(raw, 'quota')
  const snapshot: QuotaSnapshot = {
    generatedAt: requireString(record, 'generatedAt', 'QuotaSnapshot'),
    day: requireString(record, 'day', 'QuotaSnapshot'),
    resetAt: requireString(record, 'resetAt', 'QuotaSnapshot'),
    accounts: requireArray(record, 'accounts', 'QuotaSnapshot').map((value, index) => parseAccountQuota(value, `QuotaSnapshot.accounts[${index}]`)),
    endpoints: requireArray(record, 'endpoints', 'QuotaSnapshot').map((value, index) => parseEndpointQuota(value, `QuotaSnapshot.endpoints[${index}]`)),
    summary: parseQuotaSummary(requireRecordField(record, 'summary', 'QuotaSnapshot'), 'QuotaSnapshot.summary'),
  }
  if (record.probe !== undefined) {
    snapshot.probe = requireArray(record, 'probe', 'QuotaSnapshot').map((value, index) => parseProbeResult(value, `QuotaSnapshot.probe[${index}]`))
  }
  if (record.warnings !== undefined) {
    snapshot.warnings = requireArray(record, 'warnings', 'QuotaSnapshot').map((value, index) => {
      if (typeof value !== 'string') throw invalidPayload(`QuotaSnapshot.warnings[${index}] must be a string`)
      return value
    })
  }
  // Optional additive field: `memory` marks an in-memory ledger (degraded
  // estimate). Unknown values are ignored so a newer core cannot break this host.
  if (record.stateMode === 'file' || record.stateMode === 'memory') {
    snapshot.stateMode = record.stateMode
  }
  return snapshot
}

function parseAccountQuota(value: unknown, path: string): AccountQuota {
  const record = requireRecord(value, path)
  const account: AccountQuota = {
    account: requireString(record, 'account', path),
    limit: requireInteger(record, 'limit', path, 0),
    used: requireInteger(record, 'used', path, 0),
    estimatedRemaining: requireInteger(record, 'estimatedRemaining', path, 0),
    confidence: requireEnum(record, 'confidence', path, ['estimated', 'authoritative'] as const),
    exhausted: requireBoolean(record, 'exhausted', path),
    resetAt: requireString(record, 'resetAt', path),
  }
  const exhaustedAt = optionalStringField(record, 'exhaustedAt')
  if (exhaustedAt !== undefined) account.exhaustedAt = exhaustedAt
  const last402At = optionalStringField(record, 'last402At')
  if (last402At !== undefined) account.last402At = last402At
  return account
}

function parseEndpointQuota(value: unknown, path: string): EndpointQuota {
  const record = requireRecord(value, path)
  const endpoint: EndpointQuota = {
    id: requireString(record, 'id', path),
    host: requireString(record, 'host', path),
    account: requireString(record, 'account', path),
    auth: requireEnum(record, 'auth', path, ['anonymous', 'credential', 'unavailable'] as const),
    enabled: requireBoolean(record, 'enabled', path),
    priority: requireInteger(record, 'priority', path, 0),
    health: requireEnum(record, 'health', path, ['healthy', 'cooldown', 'circuit-open', 'auth-failed', 'exhausted'] as const),
    consecutiveFailures: requireInteger(record, 'consecutiveFailures', path, 0),
  }
  const cooldownUntil = optionalStringField(record, 'cooldownUntil')
  if (cooldownUntil !== undefined) endpoint.cooldownUntil = cooldownUntil
  const lastSuccessAt = optionalStringField(record, 'lastSuccessAt')
  if (lastSuccessAt !== undefined) endpoint.lastSuccessAt = lastSuccessAt
  if (record.lastErrorKind !== undefined) endpoint.lastErrorKind = requireErrorCode(record, 'lastErrorKind', path)
  const lastErrorAt = optionalStringField(record, 'lastErrorAt')
  if (lastErrorAt !== undefined) endpoint.lastErrorAt = lastErrorAt
  const latencyEwmaMs = optionalNumberField(record, 'latencyEwmaMs', path)
  if (latencyEwmaMs !== undefined) endpoint.latencyEwmaMs = latencyEwmaMs
  if (record.rateLimit !== undefined) {
    const ratePath = `${path}.rateLimit`
    const rateLimit = requireRecord(record.rateLimit, ratePath)
    endpoint.rateLimit = {
      limit: requireInteger(rateLimit, 'limit', ratePath, 0),
      remaining: requireInteger(rateLimit, 'remaining', ratePath, 0),
      resetAt: requireString(rateLimit, 'resetAt', ratePath),
    }
  }
  return endpoint
}

function parseQuotaSummary(value: Record<string, unknown>, path: string): QuotaSnapshot['summary'] {
  return {
    accounts: requireInteger(value, 'accounts', path, 0),
    endpoints: requireInteger(value, 'endpoints', path, 0),
    totalLimit: requireInteger(value, 'totalLimit', path, 0),
    totalUsed: requireInteger(value, 'totalUsed', path, 0),
    totalEstimatedRemaining: requireInteger(value, 'totalEstimatedRemaining', path, 0),
    exhaustedAccounts: requireInteger(value, 'exhaustedAccounts', path, 0),
    healthyEndpoints: requireInteger(value, 'healthyEndpoints', path, 0),
  }
}

function parseProbeResult(value: unknown, path: string): ProbeResult {
  const record = requireRecord(value, path)
  const result: ProbeResult = {
    endpointId: requireString(record, 'endpointId', path),
    recovered: requireBoolean(record, 'recovered', path),
    message: requireString(record, 'message', path),
    consumedQuota: requireBoolean(record, 'consumedQuota', path),
  }
  if (record.errorCode !== undefined) result.errorCode = requireErrorCode(record, 'errorCode', path)
  if (record.skipped !== undefined) {
    if (typeof record.skipped !== 'boolean') throw invalidPayload(`${path}.skipped must be a boolean`)
    result.skipped = record.skipped
  }
  return result
}

function parsePayload(raw: unknown, operation: string): Record<string, unknown> {
  if (typeof raw !== 'string') {
    throw new AnySearchError(`AnySearch ${operation} returned a non-text native payload`, { code: 'internal' })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new AnySearchError(`AnySearch ${operation} returned invalid JSON from the native core`, {
      code: 'internal',
      cause: error,
    })
  }
  return requireRecord(parsed, `${operation} payload`)
}

function invalidPayload(message: string): AnySearchError {
  return new AnySearchError(`AnySearch native payload is invalid: ${message}`, { code: 'internal' })
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidPayload(`${path} must be an object`)
  }
  return value as Record<string, unknown>
}

function requireRecordField(record: Record<string, unknown>, key: string, path: string): Record<string, unknown> {
  return requireRecord(record[key], `${path}.${key}`)
}

function requireArray(record: Record<string, unknown>, key: string, path: string): unknown[] {
  const value = record[key]
  if (!Array.isArray(value)) throw invalidPayload(`${path}.${key} must be an array`)
  return value
}

function requireString(record: Record<string, unknown>, key: string, path: string): string {
  const value = record[key]
  if (typeof value !== 'string') throw invalidPayload(`${path}.${key} must be a string`)
  return value
}

function optionalStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function requireInteger(record: Record<string, unknown>, key: string, path: string, min: number): number {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw invalidPayload(`${path}.${key} must be an integer >= ${min}`)
  }
  return value
}

function optionalIntegerField(record: Record<string, unknown>, key: string, path: string, min: number): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw invalidPayload(`${path}.${key} must be an integer >= ${min}`)
  }
  return value
}

function optionalNumberField(record: Record<string, unknown>, key: string, path: string): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidPayload(`${path}.${key} must be a finite number`)
  }
  return value
}

function requireBoolean(record: Record<string, unknown>, key: string, path: string): boolean {
  const value = record[key]
  if (typeof value !== 'boolean') throw invalidPayload(`${path}.${key} must be a boolean`)
  return value
}

function requireEnum<const T extends readonly string[]>(record: Record<string, unknown>, key: string, path: string, allowed: T): T[number] {
  const value = record[key]
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw invalidPayload(`${path}.${key} must be one of: ${allowed.join(', ')}`)
  }
  return value as T[number]
}

function requireErrorCode(record: Record<string, unknown>, key: string, path: string): AnySearchErrorCode {
  const value = record[key]
  if (typeof value !== 'string' || !(ANYSEARCH_ERROR_CODES as readonly string[]).includes(value)) {
    throw invalidPayload(`${path}.${key} must be a known error code`)
  }
  return value as AnySearchErrorCode
}

/** Strip control characters and bound one core-provided diagnostic string. */
function sanitizeCoreText(value: string, maxChars: number): string {
  let out = ''
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code === 0x0a || code === 0x0d || code === 0x09 || code === 0x20) {
      out += ' '
      continue
    }
    out += code < 0x20 || code === 0x7f ? '?' : character
  }
  const trimmed = out.trim()
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed
}
