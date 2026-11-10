/**
 * Key-pool document shared by the host half and the browser half.
 *
 * One shape, one set of limits, one validator: the settings page imports the
 * same module the HTTP handler uses, so the two halves cannot drift.
 *
 * The document only ever carries credential *references*; key material lives in
 * the DSH credential store and never enters this file, the page or the logs.
 *
 * Versioning: the on-disk document is v2. A missing `version` or `version: 1` is
 * the legacy shape and is still accepted; it is normalized to the current version
 * in memory, so every consumer works with one shape and the next save writes v2.
 * A document declaring a version newer than this plugin supports is rejected
 * instead of being silently mangled.
 *
 * Endpoint field rules (id, credential reference, account, base URL, priority,
 * label/note) live in `src/endpoint-rules.ts`; this module only maps them onto
 * field errors for the settings page.
 */

import {
  ENDPOINT_LIMITS,
  ENDPOINT_PRIORITY_RANGE,
  parseEndpointRow,
  type EndpointRow,
} from './endpoint-rules.js'

/** Selection strategies accepted by the pool. */
export const POOL_STRATEGIES = ['round-robin', 'least-used', 'latency'] as const

/** One strategy from {@link POOL_STRATEGIES}. */
export type PoolStrategy = (typeof POOL_STRATEGIES)[number]

/**
 * Current on-disk pool document version.
 *
 * Absent or `1` is the legacy shape (accepted and normalized); `2` is current.
 */
export const POOL_DOCUMENT_VERSION = 2

/** Hard limits mirrored from docs/contracts/config.md, derived from the rule module. */
export const POOL_LIMITS = {
  maxEndpoints: ENDPOINT_LIMITS.maxEndpoints,
  maxIdChars: ENDPOINT_LIMITS.maxIdChars,
  maxAccountChars: ENDPOINT_LIMITS.maxAccountChars,
  maxBaseURLChars: ENDPOINT_LIMITS.maxBaseURLChars,
  maxDailyLimit: ENDPOINT_LIMITS.maxDailyQuota,
  /** Operator-facing label length bound. */
  maxLabelChars: ENDPOINT_LIMITS.maxLabelChars,
  /** Free-form note length bound. */
  maxNoteChars: ENDPOINT_LIMITS.maxNoteChars,
  /** Lowest selection priority (preferred). */
  minPriority: ENDPOINT_PRIORITY_RANGE.min,
  /** Highest selection priority (last resort). */
  maxPriority: ENDPOINT_PRIORITY_RANGE.max,
} as const

/** One endpoint row. */
export type PoolEndpoint = EndpointRow

/** One credential reference plus whether a value is stored (never the value). */
export interface PoolReferenceState {
  name: string
  configured: boolean
}/** Persisted pool document. */
export interface PoolDocument {
  /** Document version; {@link POOL_DOCUMENT_VERSION} after validation/save. */
  version: number
  revision: number
  strategy: PoolStrategy
  endpoints: PoolEndpoint[]
}

/** Field-level validation failure surfaced to the page. */
export interface PoolFieldError {
  path: string
  message: string
}

/**
 * One endpoint's runtime status, derived from the core quota snapshot.
 *
 * This is the **only** source the page uses for the healthy/abnormal badge: the
 * core records every real call (and every probe) and persists the last success
 * and error hints, so a badge never claims a state that contradicts the last
 * actual outcome. Call telemetry stays a separate, process-local view (counts,
 * latency, recent history).
 */
export interface PoolEndpointStatus {
  endpointId: string
  /** Whether the endpoint participates in selection. */
  enabled: boolean
  /** Whether this operation carried a credential for the endpoint. */
  auth: 'anonymous' | 'credential' | 'unavailable'
  /** Core health classification (circuit/cooldown/auth latch/quota exhaustion). */
  health: 'healthy' | 'cooldown' | 'circuit-open' | 'auth-failed' | 'exhausted'
  /** Failures since the last success. */
  consecutiveFailures: number
  /** Last real successful call or probe (persisted across restarts). */
  lastSuccessAt?: string
  /** Last real failed call or probe (persisted across restarts). */
  lastErrorAt?: string
  /** Normalized error code of {@link lastErrorAt}. */
  lastErrorKind?: string
  /** Rate-limit cooldown end, when the upstream asked for one. */
  cooldownUntil?: string
  /** Exponentially weighted mean latency in milliseconds. */
  latencyEwmaMs?: number
}

/** Response body of both pool routes. */
export interface PoolView {
  /** Document version the view was built from ({@link POOL_DOCUMENT_VERSION}). */
  version: number
  revision: number
  strategy: PoolStrategy
  endpoints: PoolEndpoint[]
  refs: PoolReferenceState[]
  limits: typeof POOL_LIMITS
  warnings: string[]
  /**
   * True when a valid document exists but carries no endpoint rows.
   *
   * The composition endpoints keep serving; the document only overrides the
   * strategy. The page must say so instead of pretending the pool is empty.
   */
  strategyOnly: boolean
  /**
   * Per-endpoint runtime status from the core snapshot; absent when the host
   * has no live engine or the snapshot failed (the page then falls back to call
   * telemetry, and must say nothing stronger than that).
   */
  status?: PoolEndpointStatus[]
  /** Host features the settings page may use; absent on older hosts. */
  capabilities?: readonly string[]
}

/** Empty document used when nothing has been saved yet. */
export function emptyPoolDocument(): PoolDocument {
  return { version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'round-robin', endpoints: [] }
}

/** Whether a value is an accepted strategy. */
export function isPoolStrategy(value: unknown): value is PoolStrategy {
  return typeof value === 'string' && (POOL_STRATEGIES as readonly string[]).includes(value)
}

/**
 * Whether a value carries a C0 control character or DEL.
 *
 * Re-exported for the historical public surface. The implementation lives in
 * `src/endpoint-rules.ts`; the browser bundler resolves this re-export through
 * the module that already defines the function (it strips no runtime aliases).
 */
export { hasControlCharacter } from './endpoint-rules.js'

/**
 * Validate and normalize one pool document from untrusted JSON.
 *
 * Returns every field error instead of throwing so the page can highlight each
 * cell; the host additionally asks the Rust core to accept the document before
 * anything is persisted.
 *
 * @param input - parsed JSON body or an on-disk document.
 * @returns the normalized document (version = current), or the field errors that rejected it.
 */
export function validatePoolDocument(
  input: unknown,
): { ok: true; document: PoolDocument } | { ok: false; fields: PoolFieldError[] } {
  const fields: PoolFieldError[] = []
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, fields: [{ path: '', message: 'document must be an object' }] }
  }
  const root = input as Record<string, unknown>

  const version = validateDocumentVersion(root.version)
  if (!version.ok) fields.push({ path: 'version', message: version.message })

  const strategy = root.strategy
  if (!isPoolStrategy(strategy)) {
    fields.push({ path: 'strategy', message: `must be one of: ${POOL_STRATEGIES.join(', ')}` })
  }
  const revision = root.revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    fields.push({ path: 'revision', message: 'must be a non-negative integer' })
  }
  const rawEndpoints = root.endpoints
  if (!Array.isArray(rawEndpoints)) {
    fields.push({ path: 'endpoints', message: 'must be an array' })
    return { ok: false, fields }
  }
  if (rawEndpoints.length > POOL_LIMITS.maxEndpoints) {
    fields.push({
      path: 'endpoints',
      message: `must contain at most ${POOL_LIMITS.maxEndpoints} endpoints`,
    })
  }
  const endpoints: PoolEndpoint[] = []
  const seen = new Set<string>()
  for (const [index, raw] of rawEndpoints.entries()) {
    const path = `endpoints[${index}]`
    const result = parseEndpointRow(raw)
    if (!result.ok) {
      for (const issue of result.errors) {
        fields.push({ path: issue.field.length === 0 ? path : `${path}.${issue.field}`, message: issue.message })
      }
      continue
    }
    if (seen.has(result.endpoint.id)) {
      fields.push({ path: `${path}.id`, message: `duplicate endpoint id "${result.endpoint.id}"` })
      continue
    }
    seen.add(result.endpoint.id)
    endpoints.push(result.endpoint)
  }
  const enabledCount = endpoints.filter((endpoint) => endpoint.enabled !== false).length
  if (endpoints.length > 0 && enabledCount === 0) {
    fields.push({
      path: 'endpoints',
      message: 'at least one endpoint must stay enabled; disable the pool by removing the entry instead',
    })
  }
  if (fields.length > 0) return { ok: false, fields }
  return {
    ok: true,
    document: {
      version: POOL_DOCUMENT_VERSION,
      revision: revision as number,
      strategy: strategy as PoolStrategy,
      endpoints,
    },
  }
}

/**
 * Accept legacy documents (missing/1) and the current version; reject newer ones.
 *
 * @param raw - untrusted `version` field.
 * @returns the current version, or why the document cannot be read.
 */
function validateDocumentVersion(raw: unknown): { ok: true; version: number } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, version: POOL_DOCUMENT_VERSION }
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    return { ok: false, message: `must be 1 or ${POOL_DOCUMENT_VERSION}` }
  }
  if (raw > POOL_DOCUMENT_VERSION) {
    return {
      ok: false,
      message: `document version ${raw} is newer than this plugin supports (max ${POOL_DOCUMENT_VERSION})`,
    }
  }
  return { ok: true, version: POOL_DOCUMENT_VERSION }
}
