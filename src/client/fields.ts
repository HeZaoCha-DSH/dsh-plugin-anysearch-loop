/**
 * Pure row/validation/display helpers for the settings page.
 *
 * Kept free of React and DOM so they can be unit tested in Node; the page
 * component imports these instead of duplicating mapping rules.
 */

import type { PoolEndpoint, PoolStrategy } from '../pool-schema.js'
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
