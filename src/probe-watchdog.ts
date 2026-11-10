/**
 * Host-side failure watchdog: re-probe endpoints whose last real call failed.
 *
 * The Rust core already re-probes unhealthy endpoints on its own recovery
 * schedule, but it only runs while an operation is in flight. This watchdog is
 * the complementary host driver: while the plugin is loaded (settings page
 * closed included) it asks the core for a snapshot and probes the endpoints
 * whose **last real outcome** was a failure, at most
 * {@link ProbeWatchdogOptions.maxPerRound} per round and no more often than
 * `retryMs` per endpoint.
 *
 * Safety properties:
 *
 * - Dependency-free (injected clock, timers and probes), so it is testable in
 *   plain Node without the native addon and without real time.
 * - The only network I/O is the probe itself; the snapshot is a local read.
 * - A probe is a **real search call**: a successful non-empty probe consumes one
 *   chargeable call. The caller wires the core's bounded `endpointIds` round so
 *   the batch runs with core-side concurrency and never unbounded fan-out.
 * - Cooldown / exhausted-before-reset / caller-error outcomes are skipped so the
 *   watchdog cannot manufacture 402/429 traffic.
 * - Every error is swallowed and logged with safe fields only (endpoint ids and
 *   error codes — never keys, queries or URLs). A broken core cannot make the
 *   timer spin faster than `retryMs`.
 */

import { AnySearchError, type QuotaSnapshot } from './engine.js'

/** Default per-endpoint retry threshold (5 minutes). */
export const DEFAULT_PROBE_WATCHDOG_RETRY_MS = 300_000

/** Default scheduler tick (30 seconds); the per-endpoint gate is `retryMs`. */
export const DEFAULT_PROBE_WATCHDOG_TICK_MS = 30_000

/** Default upper bound for probes launched in one round. */
export const DEFAULT_PROBE_WATCHDOG_MAX_PER_ROUND = 3

/** Longest error-code key kept in the warn throttle. */
const MAX_THROTTLE_KEY_CHARS = 64

/** Warn throttle window per endpoint+code (one hour). */
const WARN_THROTTLE_MS = 3_600_000

/** Hard bound for the throttle table (one entry per endpoint+code). */
const MAX_THROTTLE_ENTRIES = 64

/**
 * Error kinds that describe the caller's request rather than key health.
 *
 * A failed probe caused by `invalid_request`/`aborted` says nothing about the
 * credential or the account, so retrying it would only burn another call.
 */
const CALLER_ERROR_KINDS: ReadonlySet<string> = new Set(['invalid_request', 'aborted'])

/** Injectable timer seam (real `setInterval`/`clearInterval` by default). */
export interface ProbeWatchdogTimers {
  setInterval(handler: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

/** A timer handle that may expose Node's `unref`. */
interface UnrefHandle {
  unref?: () => void
}

/** Options for {@link ProbeWatchdog}. */
export interface ProbeWatchdogOptions {
  /**
   * Local quota read; records the last real outcome of every endpoint. Must not
   * perform network I/O (the engine's `quotaSnapshot({})` is such a read).
   */
  snapshot: () => Promise<QuotaSnapshot>
  /**
   * Probe exactly these endpoints in one core-side round.
   *
   * A batch is a real, chargeable-on-success search per endpoint; the core runs
   * it with bounded concurrency.
   */
  probe: (endpointIds: string[]) => Promise<QuotaSnapshot>
  /** Per-endpoint retry threshold; defaults to 5 minutes. */
  retryMs?: number
  /**
   * Scheduler tick; defaults to 30 seconds.
   *
   * The per-endpoint gate is `retryMs`, so a tick only *checks* for due
   * endpoints: the snapshot read is local and bounded, and no probe is launched
   * before an endpoint's retry window has elapsed.
   */
  tickMs?: number
  /** Upper bound for probes launched in one round; defaults to 3. */
  maxPerRound?: number
  /** Millisecond clock, injectable for tests. */
  now?: () => number
  /** Timer factory, injectable for tests. */
  timers?: ProbeWatchdogTimers
  /** Warning sink; safe fields only. */
  warn?: (message: string) => void
  /** Debug sink; counts only. */
  debug?: (message: string) => void
}

/** Result of one {@link ProbeWatchdog.tick} call. */
export interface ProbeWatchdogTickResult {
  /** Endpoints this round handed to the probe. */
  probed: string[]
  /**
   * Abnormally due endpoints left for a later round (the `maxPerRound` bound) or
   * skipped for a safety reason (cooldown, exhausted account, caller error, ...).
   */
  skipped: string[]
}

/** Read-only diagnostics snapshot (no secrets, no endpoint payloads). */
export interface ProbeWatchdogView {
  retryMs: number
  lastRunAt?: string
  /** Endpoints probed in the last round. */
  lastProbed: number
  /** Endpoints skipped in the last round (cooldown/exhausted/disabled/...). */
  lastSkipped: number
  /** Endpoints whose probe recovered, accumulated over the watchdog lifetime. */
  lastRecovered: number
}

/** Process-default timer seam. */
const PROCESS_TIMERS: ProbeWatchdogTimers = {
  setInterval: (handler, ms) => setInterval(handler, ms),
  clearInterval: (handle) => {
    clearInterval(handle as ReturnType<typeof setInterval>)
  },
}

/**
 * Bounded, timer-driven failure re-prober.
 *
 * Create one instance per plugin fiber, `start()` it inside the lifecycle
 * effect and `stop()` it in the disposer before flushing the engine.
 */
export class ProbeWatchdog {
  private readonly snapshot: () => Promise<QuotaSnapshot>
  private readonly probeBatch: (endpointIds: string[]) => Promise<QuotaSnapshot>
  private readonly now: () => number
  private readonly timers: ProbeWatchdogTimers
  private readonly warnSink: ((message: string) => void) | undefined
  private readonly debugSink: ((message: string) => void) | undefined
  /** Per-endpoint retry threshold; exposed for diagnostics. */
  readonly retryMs: number
  /** Scheduler tick period. */
  readonly tickMs: number
  /** Upper bound for probes launched in one round. */
  readonly maxPerRound: number
  /** Last successful probe start per endpoint id (survives across rounds). */
  private readonly lastAttemptAt = new Map<string, number>()
  /** One bounded warn per endpoint+code per hour. */
  private readonly warnedAt = new Map<string, number>()
  private handle: unknown
  private running = false
  private stopped = false
  private started = false
  private lastRunAt: number | undefined
  private lastProbed = 0
  private lastSkipped = 0
  private recovered = 0

  constructor(options: ProbeWatchdogOptions) {
    this.snapshot = options.snapshot
    this.probeBatch = options.probe
    this.now = options.now ?? ((): number => Date.now())
    this.timers = options.timers ?? PROCESS_TIMERS
    this.retryMs = normalizeDuration(options.retryMs, DEFAULT_PROBE_WATCHDOG_RETRY_MS)
    this.tickMs = normalizeDuration(options.tickMs, DEFAULT_PROBE_WATCHDOG_TICK_MS)
    this.maxPerRound = normalizeCount(options.maxPerRound, DEFAULT_PROBE_WATCHDOG_MAX_PER_ROUND)
    this.warnSink = options.warn
    this.debugSink = options.debug
  }

  /** Start the timer; idempotent, and safe to call after {@link stop}. */
  start(): void {
    this.stopped = false
    if (this.started) return
    let handle: unknown
    try {
      handle = this.timers.setInterval(() => {
        void this.tick()
      }, this.tickMs)
    } catch {
      // Keep the state consistent: a throwing timer factory must not leave the
      // watchdog thinking it is running with no handle to clear.
      this.warnKey('timer', 'internal')
      return
    }
    this.started = true
    this.handle = handle
    // Never keep the host process alive solely for the watchdog.
    ;(handle as UnrefHandle | undefined)?.unref?.()
  }

  /** Stop the timer; idempotent and ignores an in-flight round's completion. */
  stop(): void {
    this.stopped = true
    this.started = false
    if (this.handle === undefined) return
    this.timers.clearInterval(this.handle)
    this.handle = undefined
  }

  /**
   * Run one round now.
   *
   * Never throws: a failing snapshot, probe or log sink is reported and absorbed
   * so the timer keeps a stable cadence.
   */
  async tick(): Promise<ProbeWatchdogTickResult> {
    const empty: ProbeWatchdogTickResult = { probed: [], skipped: [] }
    if (this.stopped || this.running) return empty
    this.running = true
    try {
      let snapshot: QuotaSnapshot
      try {
        snapshot = await this.snapshot()
      } catch (error) {
        this.warnKey('snapshot', errorCodeOf(error))
        this.debug(`watchdog snapshot failed: ${errorCodeOf(error)}`)
        this.lastRunAt = this.now()
        this.lastProbed = 0
        this.lastSkipped = 0
        return empty
      }
      if (this.stopped) return empty

      const now = this.now()
      const accounts = new Map(snapshot.accounts.map((account) => [account.account, account]))
      const candidates: string[] = []
      const skipped: string[] = []
      for (const endpoint of snapshot.endpoints) {
        const decision = this.classify(endpoint, accounts, now)
        if (decision.kind === 'skip') {
          skipped.push(endpoint.id)
          continue
        }
        candidates.push(decision.endpointId)
      }
      const due = candidates.slice(0, this.maxPerRound)
      const overflow = candidates.slice(this.maxPerRound)
      // Everything that did not get probed: safety skips plus the endpoints the
      // per-round bound deferred (they stay due for a later round).
      const reportedSkipped = [...skipped, ...overflow]
      this.lastRunAt = now
      this.lastProbed = due.length
      this.lastSkipped = reportedSkipped.length
      if (due.length === 0) {
        this.debug(`watchdog round: 0 probed, ${String(reportedSkipped.length)} skipped`)
        return { probed: [], skipped: reportedSkipped }
      }

      // Record the attempt before the call: even a throwing core must not make
      // the endpoint due again on the very next tick.
      for (const endpointId of due) this.lastAttemptAt.set(endpointId, now)
      let probedSnapshot: QuotaSnapshot
      try {
        probedSnapshot = await this.probeBatch(due)
      } catch (error) {
        this.warnEndpoints(due, errorCodeOf(error))
        this.debug(`watchdog probe failed: ${errorCodeOf(error)} (${String(due.length)} endpoint(s))`)
        return { probed: due, skipped: reportedSkipped }
      }
      let lastRecovered = 0
      for (const result of probedSnapshot.probe ?? []) {
        if (result.recovered) lastRecovered += 1
      }
      this.recovered += lastRecovered
      this.debug(`watchdog round: ${String(due.length)} probed, ${String(lastRecovered)} recovered, ${String(reportedSkipped.length)} skipped`)
      return { probed: due, skipped: reportedSkipped }
    } catch {
      // Defensive: no path above should throw, but the timer must never reject.
      this.warnKey('round', 'internal')
      return empty
    } finally {
      this.running = false
    }
  }

  /** Read-only diagnostics; never contains endpoint payloads or secrets. */
  view(): ProbeWatchdogView {
    return {
      retryMs: this.retryMs,
      ...(this.lastRunAt === undefined ? {} : { lastRunAt: new Date(this.lastRunAt).toISOString() }),
      lastProbed: this.lastProbed,
      lastSkipped: this.lastSkipped,
      lastRecovered: this.recovered,
    }
  }

  /**
   * Decide whether one snapshot endpoint is due for a failure re-probe.
   *
   * Only enabled, credential-authenticated endpoints whose last real outcome was
   * a failure qualify; cooldown and an exhausted account before its reset are
   * skipped to avoid pointless 402/429 traffic.
   */
  private classify(
    endpoint: QuotaSnapshot['endpoints'][number],
    accounts: ReadonlyMap<string, QuotaSnapshot['accounts'][number]>,
    now: number,
  ): { kind: 'skip' } | { kind: 'probe'; endpointId: string } {
    if (endpoint.enabled !== true || endpoint.auth !== 'credential') return { kind: 'skip' }
    if (!isAbnormal(endpoint)) return { kind: 'skip' }
    if (isCallerError(endpoint)) return { kind: 'skip' }
    const cooldownUntil = parseInstant(endpoint.cooldownUntil)
    if (cooldownUntil !== undefined && cooldownUntil > now) return { kind: 'skip' }
    if (endpoint.health === 'exhausted') {
      const resetAt = parseInstant(accounts.get(endpoint.account)?.resetAt)
      if (resetAt !== undefined && resetAt > now) return { kind: 'skip' }
    }
    const lastAttempt = this.lastAttemptAt.get(endpoint.id) ?? 0
    const lastErrorAt = parseInstant(endpoint.lastErrorAt) ?? 0
    const lastOutcome = Math.max(lastErrorAt, lastAttempt)
    // A zero reference means "decades ago": due immediately.
    if (lastOutcome > 0 && now - lastOutcome < this.retryMs) return { kind: 'skip' }
    return { kind: 'probe', endpointId: endpoint.id }
  }

  /**
   * Log at most once per hour for one throttle key.
   *
   * The key is bounded and the message carries only the endpoint id and the error
   * code (both explicitly allowed log fields): never keys, queries, URLs or the
   * upstream error text.
   */
  private warnKey(throttleKey: string, code: string): void {
    const key = `${throttleKey.slice(0, MAX_THROTTLE_KEY_CHARS)}|${code}`
    const now = this.now()
    const previous = this.warnedAt.get(key)
    if (previous !== undefined && now - previous < WARN_THROTTLE_MS) return
    this.warnedAt.set(key, now)
    // Bound the throttle table: drop expired entries first, then the oldest
    // ones, so endpoint churn cannot grow the map without limit.
    if (this.warnedAt.size > MAX_THROTTLE_ENTRIES) {
      for (const [entry, at] of this.warnedAt) {
        if (now - at >= WARN_THROTTLE_MS) this.warnedAt.delete(entry)
      }
      for (const entry of this.warnedAt.keys()) {
        if (this.warnedAt.size <= MAX_THROTTLE_ENTRIES) break
        this.warnedAt.delete(entry)
      }
    }
    try {
      this.warnSink?.(`failure-retry watchdog error (target=${key}, code=${code})`)
    } catch {
      // A broken log sink must not fail the watchdog.
    }
  }

  /**
   * Report one failed probe batch: one throttled warning per endpoint+code.
   *
   * A batch that throws says nothing about which endpoint failed, so every
   * attempted endpoint gets its own entry; the throttle keeps a persistent
   * failure to one line per endpoint and hour.
   */
  private warnEndpoints(endpointIds: readonly string[], code: string): void {
    for (const endpointId of endpointIds) this.warnKey(endpointId, code)
  }

  private debug(message: string): void {
    try {
      this.debugSink?.(message)
    } catch {
      // A broken log sink must not fail the watchdog.
    }
  }
}

/** Normalize one duration option to a positive finite integer. */
function normalizeDuration(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.trunc(value)
}

/** Normalize one count option to a positive finite integer. */
function normalizeCount(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.max(1, Math.trunc(value))
}

/** Parse an RFC 3339 instant; malformed values are ignored (not "due"). */
function parseInstant(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Whether the endpoint's last real outcome failed.
 *
 * The two documented signals are the core's health classification and the
 * timestamps: a healthy endpoint is still abnormal when its most recent recorded
 * outcome is an error (`lastErrorAt` newer than `lastSuccessAt`, or no success
 * recorded at all). A healthy endpoint with **no** recorded error is never
 * abnormal — probing it would burn a real, chargeable search for nothing.
 */
function isAbnormal(endpoint: QuotaSnapshot['endpoints'][number]): boolean {
  if (endpoint.health !== 'healthy') return true
  const lastError = parseInstant(endpoint.lastErrorAt)
  if (lastError === undefined) return false
  const lastSuccess = parseInstant(endpoint.lastSuccessAt)
  return lastSuccess === undefined || lastError > lastSuccess
}

/** Whether the newest recorded outcome is a caller error rather than key health. */
function isCallerError(endpoint: QuotaSnapshot['endpoints'][number]): boolean {
  const kind = endpoint.lastErrorKind
  if (kind === undefined || !CALLER_ERROR_KINDS.has(kind)) return false
  const lastSuccess = parseInstant(endpoint.lastSuccessAt)
  const lastError = parseInstant(endpoint.lastErrorAt)
  if (lastError === undefined) return false
  // Only the newest outcome matters: a later success clears the caller error.
  return lastSuccess === undefined || lastError >= lastSuccess
}

/** Normalized error code for logs (never the raw message). */
function errorCodeOf(error: unknown): string {
  return error instanceof AnySearchError ? error.code : 'internal'
}
