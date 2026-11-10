/**
 * Pure row/validation/display helpers for the settings page.
 *
 * Kept free of React and DOM so they can be unit tested in Node; the page
 * component imports these instead of duplicating mapping rules.
 */

import type { PoolEndpoint, PoolEndpointStatus, PoolStrategy } from '../pool-schema.js'
import type { EndpointTelemetry } from '../telemetry.js'

export interface Row {
  /** Immutable identity: React key, drafts, expanded and delete-confirm all use it. */
  uid: string
  id: string
  apiKeyEnv: string
  /** 归属服务: AnySearch-compatible base URL; empty inherits the composition value. */
  baseURL: string
  account: string
  dailyQuota: string
  /** Rotation priority 0..100; lower runs first. Empty means 0. */
  priority: string
  label: string
  note: string
  enabled: boolean
}

export interface KeyDraft {
  value: string
  saving: boolean
  done: boolean
  error: string
}

/** Monotonic suffix so a new row never collides with an existing one. */
let rowCounter = 0

/** Fresh identity for a row the user just added. */
export function nextUid(): string {
  rowCounter += 1
  return 'r' + String(rowCounter) + '-' + String(Math.floor(Math.random() * 1e6))
}

/** First id/ref suffix not already used by the given rows. */
export function nextSuffix(rows: readonly Row[]): number {
  const used = new Set<string>()
  for (const row of rows) {
    used.add(row.id)
    used.add(row.apiKeyEnv)
  }
  let suffix = rows.length + 1
  while (used.has('key-' + String(suffix)) || used.has('ANYSEARCH_KEY_' + String(suffix))) suffix += 1
  return suffix
}

/** Stable row uid for an endpoint that is already persisted. */
export function stableUid(endpointId: string): string {
  return 'saved-' + endpointId
}

export function toRows(endpoints: readonly PoolEndpoint[]): Row[] {
  const rows: Row[] = []
  for (let index = 0; index < endpoints.length; index += 1) {
    const endpoint = endpoints[index]
    if (endpoint === undefined) continue
    rows.push({
      // Derived from the persisted id, never the array index: reordering or
      // saving again must not restart a saved row's drafts/delete confirmation.
      uid: stableUid(endpoint.id),
      id: endpoint.id,
      apiKeyEnv: endpoint.apiKeyEnv,
      baseURL: endpoint.baseURL ?? '',
      account: endpoint.account ?? '',
      dailyQuota: endpoint.dailyQuota === undefined ? '' : String(endpoint.dailyQuota),
      priority: endpoint.priority === undefined ? '' : String(endpoint.priority),
      label: endpoint.label ?? '',
      note: endpoint.note ?? '',
      enabled: endpoint.enabled !== false,
    })
  }
  return rows
}

export function toEndpoints(rows: readonly Row[]): unknown[] {
  const endpoints: unknown[] = []
  for (const row of rows) {
    const entry: Record<string, unknown> = { id: row.id, apiKeyEnv: row.apiKeyEnv }
    if (row.baseURL.trim().length > 0) entry.baseURL = row.baseURL.trim()
    if (row.account.trim().length > 0) entry.account = row.account
    if (row.dailyQuota.trim().length > 0) entry.dailyQuota = Number(row.dailyQuota)
    if (row.priority.trim().length > 0) entry.priority = Number(row.priority)
    if (row.label.trim().length > 0) entry.label = row.label
    if (row.note.trim().length > 0) entry.note = row.note
    if (!row.enabled) entry.enabled = false
    endpoints.push(entry)
  }
  return endpoints
}

export function strategyLabel(t: (key: string) => string, strategy: PoolStrategy): string {
  if (strategy === 'round-robin') return t('roundRo')
  if (strategy === 'least-used') return t('leastUsed')
  return t('latency')
}

/**
 * Health precedence used by both the badge and the overview counter:
 * stopped > missing credential > issue > watch > idle > healthy.
 * A key that has never been called is 'idle', not 'healthy': claiming health
 * without evidence is the same mistake as showing 100% on zero calls.
 */
export function healthOf(
  telemetry: EndpointTelemetry | undefined,
  configured: boolean,
  enabled: boolean,
): 'stopped' | 'missing' | 'issue' | 'watch' | 'idle' | 'healthy' {
  if (!enabled) return 'stopped'
  if (!configured) return 'missing'
  if (telemetry === undefined || telemetry.total === 0) return 'idle'
  const rate = telemetry.total === 0 ? 0 : telemetry.succeeded / telemetry.total
  // A latched auth failure only matters while it is still the latest outcome.
  const lastFailureWins =
    telemetry.lastFailureAt !== undefined &&
    (telemetry.lastSuccessAt === undefined || telemetry.lastFailureAt > telemetry.lastSuccessAt)
  const fatal =
    lastFailureWins &&
    (telemetry.lastErrorCode === 'auth_failed' || telemetry.lastErrorCode === 'quota_exhausted')
  if (telemetry.consecutiveFailures >= 3 || fatal || (telemetry.total >= 5 && rate < 0.8)) return 'issue'
  if (rate < 0.95 || telemetry.consecutiveFailures > 0) return 'watch'
  return 'healthy'
}

export function formatTime(iso: string): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  return parsed.toISOString().slice(11, 19)
}

/** Badge states shared by the row badge and the overview counter. */
export type StatusKind = 'stopped' | 'missing' | 'issue' | 'watch' | 'idle' | 'healthy'

/**
 * One badge decision: a kind plus a machine-readable detail token.
 *
 * `detail` stays an untranslated code (`auth_failed`, `quota_exhausted`,
 * `circuit_open`, `cooldown`, an `AnySearchErrorCode`, or the `lastSuccess` /
 * `lastFailure` markers). The page localizes it; an unknown code is shown
 * verbatim, which is still more useful than hiding it. An empty detail means
 * the kind label alone says enough.
 */
export interface StatusView {
  kind: StatusKind
  detail: string
  /** Timestamp the detail refers to, when one explains it. */
  at?: string
}

/** Codes that say nothing about the key: the operator cancelled or the input was bad. */
const NEUTRAL_ERROR_CODES: readonly string[] = ['invalid_request', 'aborted']

/**
 * Whether the newest recorded outcome was a real failure.
 *
 * ISO-8601 UTC timestamps compare lexicographically, so no parsing is needed.
 * A neutral code is excluded: cancelling a call or sending invalid input is a
 * fact about the request, never about the key.
 *
 * @param lastSuccessAt - last real success, if any.
 * @param lastErrorAt - last real failure, if any.
 * @param lastErrorKind - normalized code of that failure.
 * @returns true when a failure is newer than every success.
 */
function newestOutcomeFailed(
  lastSuccessAt: string | undefined,
  lastErrorAt: string | undefined,
  lastErrorKind: string | undefined,
): boolean {
  if (lastErrorAt === undefined) return false
  if (lastErrorKind !== undefined && NEUTRAL_ERROR_CODES.includes(lastErrorKind)) return false
  return lastSuccessAt === undefined || lastErrorAt > lastSuccessAt
}

/**
 * Precedence for one endpoint badge: stopped > missing > core issue > cooldown >
 * newest-failed > healthy > idle.
 *
 * The core snapshot (`PoolEndpointStatus`, from `GET /pool`) wins because it
 * records every real call *and* every probe, including hints restored from the
 * state file after a restart. Call telemetry is only a fallback for hosts
 * without a live engine, and it must not claim more than it knows: a key that
 * was never called is 'idle', not 'healthy'.
 *
 * @param status - per-endpoint status from the pool view, when the host has one.
 * @param telemetry - process-local call counters for the same endpoint.
 * @param configured - whether a credential is stored for the row's reference.
 * @param enabled - whether the row takes part in rotation.
 * @returns the badge kind, its detail token and the timestamp behind it.
 */
export function statusOf(
  status: PoolEndpointStatus | undefined,
  telemetry: EndpointTelemetry | undefined,
  configured: boolean,
  enabled: boolean,
): StatusView {
  if (!enabled) return { kind: 'stopped', detail: '' }
  if (!configured) return { kind: 'missing', detail: '' }
  if (status === undefined) return legacyStatus(telemetry)
  // A latched classification outranks the outcome comparison: the core already
  // decided this key cannot serve (latch, exhaustion, open circuit, cooldown).
  if (status.health === 'auth-failed') return { kind: 'issue', detail: 'auth_failed' }
  if (status.health === 'exhausted') return { kind: 'issue', detail: 'quota_exhausted' }
  if (status.health === 'circuit-open') {
    return { kind: 'issue', detail: status.lastErrorKind ?? 'circuit_open' }
  }
  if (status.health === 'cooldown') return { kind: 'watch', detail: 'cooldown' }
  if (newestOutcomeFailed(status.lastSuccessAt, status.lastErrorAt, status.lastErrorKind)) {
    return {
      kind: 'issue',
      detail: status.lastErrorKind ?? 'lastFailure',
      ...(status.lastErrorAt === undefined ? {} : { at: status.lastErrorAt }),
    }
  }
  if (status.lastSuccessAt !== undefined) {
    return { kind: 'healthy', detail: 'lastSuccess', at: status.lastSuccessAt }
  }
  return { kind: 'idle', detail: '' }
}

/**
 * Map the legacy telemetry-only health onto the same badge kinds.
 *
 * Used when the host cannot report runtime status at all. The detail is the
 * recorded error code, which is exactly as much as telemetry can prove.
 */
function legacyStatus(telemetry: EndpointTelemetry | undefined): StatusView {
  const health = healthOf(telemetry, true, true)
  if (health === 'issue') {
    return {
      kind: 'issue',
      detail: telemetry === undefined ? 'lastFailure' : telemetry.lastErrorCode ?? 'lastFailure',
      ...(telemetry === undefined || telemetry.lastFailureAt === undefined ? {} : { at: telemetry.lastFailureAt }),
    }
  }
  if (health === 'watch') return { kind: 'watch', detail: '' }
  if (health === 'healthy') {
    return {
      kind: 'healthy',
      detail: 'lastSuccess',
      ...(telemetry === undefined || telemetry.lastSuccessAt === undefined ? {} : { at: telemetry.lastSuccessAt }),
    }
  }
  return { kind: 'idle', detail: '' }
}
