/**
 * Per-key call telemetry.
 *
 * Operators need to answer "is this key healthy, or should I retire it?" without
 * reading logs. Records are deliberately narrow: no query text, no URLs, no
 * response bodies and no key material — only routing facts the plugin already
 * exposes (endpoint id, error code, latency, upstream request id).
 *
 * Growth is bounded twice: a fixed per-endpoint ring and a fixed endpoint cap,
 * so the worst case is a few hundred kilobytes regardless of uptime.
 */

import type { AnySearchErrorCode } from './engine.js'

/** Operations a record can describe. */
export type CallOperation = 'search' | 'extract' | 'domains' | 'sub_domains' | 'batch' | 'quota'

/** One recorded call. */
export interface CallRecord {
  /** ISO timestamp. */
  at: string
  operation: CallOperation
  endpointId: string
  ok: boolean
  latencyMs: number
  /** HTTP attempts the core spent on this operation. */
  attempts?: number
  /** Normalized error code on failure. */
  code?: AnySearchErrorCode
  /** Upstream HTTP status when one arrived. */
  httpStatus?: number
  /** Upstream request id, for support tickets. */
  requestId?: string
  /** Result count for a successful search/extract/batch. */
  resultCount?: number
  /**
   * Where the latency came from.
   *
   * `operation` marks a batch item, which only knows the whole operation's
   * duration: it is displayed but excluded from the latency distribution.
   */
  latencySource?: 'call' | 'operation'
}

/** Rolling view of one endpoint. */
export interface EndpointTelemetry {
  endpointId: string
  total: number
  succeeded: number
  failed: number
  /** Failures since the last success; drives the "needs attention" badge. */
  consecutiveFailures: number
  lastCallAt?: string
  lastSuccessAt?: string
  lastFailureAt?: string
  lastErrorCode?: AnySearchErrorCode
  /** Exponentially weighted mean latency in milliseconds. */
  latencyEwmaMs?: number
  /** 95th percentile over the retained samples, when at least 5 exist. */
  latencyP95Ms?: number
  /** Failure counts keyed by normalized error code. */
  byCode: Record<string, number>
  /** Newest first, at most RECORDS_PER_ENDPOINT. */
  recent: CallRecord[]
}

/** Counters for one UTC day, persisted across restarts. */
export interface DailyCounters {
  day: string
  calls: number
  succeeded: number
  failed: number
}

/** The UTC day key used by the quota ledger and the daily counters. */
export function utcDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

/** Empty counters for the current UTC day. */
export function emptyDaily(day: string = utcDayKey()): DailyCounters {
  return { day, calls: 0, succeeded: 0, failed: 0 }
}

/** Telemetry snapshot returned to the settings page. */
export interface TelemetrySnapshot {
  generatedAt: string
  /** This-process totals. */
  endpoints: EndpointTelemetry[]
  /** Persisted per-UTC-day totals, so "today" is a real number. */
  today: DailyCounters
  totals: {
    calls: number
    succeeded: number
    failed: number
    successRate: number
  }
}

/** Records kept per endpoint. */
export const RECORDS_PER_ENDPOINT = 30
/** Endpoints tracked at once; bounds memory even if ids churn. */
export const MAX_TRACKED_ENDPOINTS = 64
/** Bucket used when a failure cannot be attributed to one endpoint. */
export const UNATTRIBUTED = 'unattributed'
/** Longest endpoint id or request id kept verbatim. */
const MAX_ID_CHARS = 64
/** Latency EMA weight for a new sample. */
const EWMA_ALPHA = 0.2

interface MutableState {
  total: number
  succeeded: number
  failed: number
  consecutiveFailures: number
  lastCallAt?: string
  lastSuccessAt?: string
  lastFailureAt?: string
  lastErrorCode?: AnySearchErrorCode
  latencyEwmaMs?: number
  byCode: Map<string, number>
  recent: CallRecord[]
  /** Uncancelled latency samples for the percentile estimate. */
  latencies: number[]
}

/** Trim an upstream-controlled identifier to a safe, bounded form. */
function sanitizeId(value: string): string {
  const trimmed = value.trim()
  const bounded = trimmed.length > MAX_ID_CHARS ? trimmed.slice(0, MAX_ID_CHARS) : trimmed
  // Upstream ids reach the DOM: strip anything that is not printable.
  return bounded.replace(/[^\x20-\x7e]/gu, '?')
}

/** Nearest-rank percentile of a sample set, or undefined when too small. */
function percentile(samples: readonly number[], quantile: number): number | undefined {
  if (samples.length < 5) return undefined
  const sorted = [...samples].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1))
  return sorted[index]
}

/** Bounded, privacy-preserving call recorder. */
export class TelemetryStore {
  private readonly state = new Map<string, MutableState>()
  private daily: DailyCounters

  /** @param daily - counters restored from disk; a stale day is ignored. */
  constructor(daily?: DailyCounters) {
    const today = utcDayKey()
    this.daily = daily === undefined || daily.day !== today ? emptyDaily(today) : { ...daily }
  }

  /** Today's UTC counters, for persistence and for the overview tile. */
  dailyCounters(): DailyCounters {
    this.rollDay()
    return { ...this.daily }
  }

  /**
   * Record one completed call.
   *
   * A cancelled call is not a health signal: it counts towards "calls" but never
   * towards failures, the failure streak or the latency histogram, because the
   * operator cancelled it rather than the key failing.
   */
  record(entry: CallRecord): void {
    const at = entry.at === '' ? new Date().toISOString() : entry.at
    const sanitized: CallRecord = {
      ...entry,
      at,
      endpointId: sanitizeId(entry.endpointId),
      ...entry.requestId === undefined ? {} : { requestId: sanitizeId(entry.requestId) },
    }
    // Two outcomes say nothing about the key: the operator cancelled the call,
    // or the request never left this process because its input was invalid.
    const neutral = sanitized.code === 'aborted' || sanitized.code === 'invalid_request'
    this.rollDay()
    this.daily.calls += 1
    if (sanitized.ok) this.daily.succeeded += 1
    else if (!neutral) this.daily.failed += 1
    const state = this.stateFor(sanitized.endpointId)
    state.total += 1
    state.lastCallAt = at
    if (sanitized.ok) {
      state.succeeded += 1
      state.consecutiveFailures = 0
      state.lastSuccessAt = at
    } else if (!neutral) {
      state.failed += 1
      state.consecutiveFailures += 1
      state.lastFailureAt = at
      if (sanitized.code !== undefined) {
        state.lastErrorCode = sanitized.code
        state.byCode.set(sanitized.code, (state.byCode.get(sanitized.code) ?? 0) + 1)
      }
    }
    // A batch item shares the whole operation's latency, so it is shown but kept
    // out of the distribution: mixing it in would distort the percentiles.
    if (!neutral && sanitized.latencySource !== 'operation') {
      state.latencyEwmaMs =
        state.latencyEwmaMs === undefined
          ? sanitized.latencyMs
          : state.latencyEwmaMs + EWMA_ALPHA * (sanitized.latencyMs - state.latencyEwmaMs)
      state.latencies.push(sanitized.latencyMs)
      if (state.latencies.length > RECORDS_PER_ENDPOINT) state.latencies.shift()
    }
    state.recent.unshift(sanitized)
    if (state.recent.length > RECORDS_PER_ENDPOINT) state.recent.length = RECORDS_PER_ENDPOINT
  }

  /** Detached snapshot, optionally for one endpoint only. */
  snapshot(endpointId?: string): TelemetrySnapshot {
    const endpoints: EndpointTelemetry[] = []
    let calls = 0
    let succeeded = 0
    let failed = 0
    for (const [id, state] of this.state) {
      if (endpointId !== undefined && id !== endpointId) continue
      calls += state.total
      succeeded += state.succeeded
      failed += state.failed
      endpoints.push({
        endpointId: id,
        total: state.total,
        succeeded: state.succeeded,
        failed: state.failed,
        consecutiveFailures: state.consecutiveFailures,
        ...state.lastCallAt === undefined ? {} : { lastCallAt: state.lastCallAt },
        ...state.lastSuccessAt === undefined ? {} : { lastSuccessAt: state.lastSuccessAt },
        ...state.lastFailureAt === undefined ? {} : { lastFailureAt: state.lastFailureAt },
        ...state.lastErrorCode === undefined ? {} : { lastErrorCode: state.lastErrorCode },
        ...state.latencyEwmaMs === undefined ? {} : { latencyEwmaMs: Math.round(state.latencyEwmaMs) },
        ...percentile(state.latencies, 0.95) === undefined
          ? {}
          : { latencyP95Ms: percentile(state.latencies, 0.95) },
        byCode: Object.fromEntries(state.byCode),
        recent: state.recent.map((record) => ({ ...record })),
      })
    }
    endpoints.sort((left, right) => left.endpointId.localeCompare(right.endpointId))
    return {
      generatedAt: new Date().toISOString(),
      today: this.dailyCounters(),
      endpoints,
      totals: {
        calls,
        succeeded,
        failed,
        successRate: calls === 0 ? 1 : Math.round((succeeded / calls) * 1000) / 1000,
      },
    }
  }

  /** Drop the history of one endpoint (after a key is replaced or removed). */
  reset(endpointId: string): void {
    this.state.delete(endpointId)
  }

  /** Start a new day when the UTC date rolled over since the last write. */
  private rollDay(): void {
    const today = utcDayKey()
    if (this.daily.day !== today) this.daily = emptyDaily(today)
  }

  private stateFor(endpointId: string): MutableState {
    const existing = this.state.get(endpointId)
    if (existing !== undefined) return existing
    if (this.state.size >= MAX_TRACKED_ENDPOINTS) {
      // Drop the least recently active bucket so a churning endpoint list cannot
      // grow the store without bound.
      let oldestId: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [id, state] of this.state) {
        const at = state.lastCallAt === undefined ? 0 : Date.parse(state.lastCallAt)
        if (Number.isFinite(at) && at < oldestAt) {
          oldestAt = at
          oldestId = id
        }
      }
      if (oldestId !== undefined) this.state.delete(oldestId)
    }
    const created: MutableState = {
      total: 0,
      succeeded: 0,
      failed: 0,
      consecutiveFailures: 0,
      byCode: new Map(),
      recent: [],
      latencies: [],
    }
    this.state.set(endpointId, created)
    return created
  }
}
