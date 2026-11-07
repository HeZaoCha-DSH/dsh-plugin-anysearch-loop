/**
 * Structured host logging with a strict field allow-list and throttling.
 *
 * MASTER-PLAN §2 fixes the fields a host log line may carry:
 * `event`, `endpointId`, `host`, `status`, `requestId`, `code`, `attempts`,
 * `durationMs`, `route`, `revision`. Query text, full URLs, credentials, request
 * or response bodies and the settings `note` field are never log fields; this
 * module enforces that in one place instead of trusting every call site.
 *
 * The host logger (`ctx.logger`) is the persistence mechanism; this module only
 * formats safe lines and decides when a repeated failure is worth re-logging:
 * the same `endpointId|code` pair (or the same event when neither exists) is
 * emitted at most once per {@link LOG_THROTTLE_WINDOW_MS}. The throttle map is
 * bounded, so a churning endpoint/error space cannot grow it without limit.
 *
 * @module src/observability/log
 */

/** The only fields a host log event may carry. */
export const LOG_FIELD_WHITELIST = [
  'event',
  'endpointId',
  'host',
  'status',
  'requestId',
  'code',
  'attempts',
  'durationMs',
  'route',
  'revision',
] as const

/** One of {@link LOG_FIELD_WHITELIST}. */
export type LogField = (typeof LOG_FIELD_WHITELIST)[number]

/** Structured host event before sanitization. */
export interface LogEvent {
  /** Stable event name, for example `engine_degraded`. */
  event: string
  /** Endpoint that produced the event, when known. */
  endpointId?: string
  /** Endpoint host only (never a full URL). */
  host?: string
  /** HTTP status, when one arrived. */
  status?: number
  /** Upstream request id, for support tickets. */
  requestId?: string
  /** Normalized error code. */
  code?: string
  /** Attempts the engine spent on the operation. */
  attempts?: number
  /** Elapsed milliseconds for the operation or wait. */
  durationMs?: number
  /** Route path (no query string). */
  route?: string
  /** Pool document revision, when relevant. */
  revision?: number
}

/**
 * Event shape accepted from call sites.
 *
 * Extra keys are dropped by {@link sanitizeLogFields}; the type keeps them out
 * of the compile-time contract while still allowing defensive tests.
 */
export type LogEventInput = LogEvent & Readonly<Record<string, unknown>>

/** Event guaranteed to contain only allow-listed, sanitized fields. */
export type SafeLogFields = Pick<LogEvent, 'event'> & Partial<Omit<LogEvent, 'event'>>

/** Window in which the same throttle key is emitted only once. */
export const LOG_THROTTLE_WINDOW_MS = 60_000

/** Upper bound of remembered throttle keys. */
export const LOG_THROTTLE_MAX_KEYS = 128

/** Text budget per string field; longer values are truncated, not split. */
const TEXT_LIMITS: Readonly<Record<'event' | 'endpointId' | 'requestId' | 'route' | 'code' | 'host', number>> = {
  event: 64,
  endpointId: 64,
  requestId: 64,
  route: 64,
  code: 32,
  host: 253,
}

/** Integer budget per numeric field, as `[min, max]`. */
const INTEGER_LIMITS: Readonly<Record<'status' | 'attempts' | 'durationMs' | 'revision', readonly [number, number]>> = {
  status: [100, 599],
  attempts: [0, 1_000_000],
  durationMs: [0, 86_400_000],
  revision: [0, 1_000_000],
}

/** Whitespace controls are folded to a space so fields stay readable. */
const WHITESPACE_CONTROL = /[\t\n\r\f\v]+/gu
/** Remaining control characters are replaced instead of written into a line. */
const NON_PRINTABLE = /[^\x20-\x7e]/gu
/** Collapse runs of whitespace so one event is always one line. */
const WHITESPACE_RUN = /\s+/gu
/** A full URL, query string, fragment or userinfo is never a safe log value. */
const URL_LIKE = /:\/\/|\?|#|@/u
/** Labels that indicate a credential or opaque secret rather than a safe field. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /as_sk_[A-Za-z0-9_-]{6,}/u,
  /sk-[A-Za-z0-9_-]{8,}/u,
  /Bearer\s+\S+/iu,
  /[A-Za-z0-9_-]{48,}/u,
]
/** Stable error-code shape accepted for `code`. */
const CODE_PATTERN = /^[a-z][a-z0-9_]{0,31}$/u
/** Host[:port] / [IPv6][:port] shape accepted for `host`. */
const HOST_PATTERN = /^(?:[A-Za-z0-9.-]+(?::\d{1,5})?|\[[0-9A-Fa-f:.]+\](?::\d{1,5})?)$/u

/** Minimal logger surface this module writes through (`ctx.logger(name)`). */
export interface LogSink {
  info(message: string): void
  warn(message: string): void
  debug(message: string): void
}

/** Options for {@link ObservabilityLog}. */
export interface ObservabilityLogOptions {
  /** Throttle window; defaults to {@link LOG_THROTTLE_WINDOW_MS}. */
  windowMs?: number
  /** Maximum remembered keys; defaults to {@link LOG_THROTTLE_MAX_KEYS}. */
  maxKeys?: number
  /** Sink method used for every event; defaults to `warn`. */
  level?: 'info' | 'warn' | 'debug'
  /** Millisecond clock, injectable for tests. */
  now?: () => number
}

/** Diagnostics for a logger instance (tests and maintenance). */
export interface ObservabilityLogStats {
  /** Number of remembered throttle keys. */
  size: number
  /** Number of suppressed emissions since construction/reset. */
  suppressed: number
}

/** Format one sanitized event as a single key=value line. */
export function formatLogEvent(fields: SafeLogFields): string {
  const parts = [`event=${formatToken(fields.event)}`]
  for (const field of LOG_FIELD_WHITELIST) {
    if (field === 'event') continue
    const value = fields[field]
    if (value === undefined) continue
    parts.push(`${field}=${formatToken(String(value))}`)
  }
  return parts.join(' ')
}

/**
 * Reduce any string to a bounded, single-token log value.
 *
 * Secrets, URLs, query strings and control characters are rejected rather than
 * partially written; the caller drops the field entirely in that case.
 *
 * @param value - candidate string field.
 * @param maxChars - field budget.
 * @returns a safe value, or an empty string when the value must be dropped.
 */
export function sanitizeTextValue(value: string, maxChars: number): string {
  if (looksLikeSecret(value) || URL_LIKE.test(value)) return ''
  const cleaned = value
    .replace(WHITESPACE_CONTROL, ' ')
    .replace(NON_PRINTABLE, '?')
    .replace(WHITESPACE_RUN, ' ')
    .trim()
  if (cleaned.length === 0) return ''
  return truncateTokens(cleaned, maxChars)
}

/**
 * Sanitize a host value.
 *
 * A full URL is reduced to its host (the contract allows the host only); values
 * carrying userinfo are dropped because they may contain a credential.
 *
 * @param value - host or URL string.
 * @returns host[:port], or `undefined` when no safe host can be derived.
 */
export function sanitizeHostValue(value: string): string | undefined {
  const raw = value.trim()
  if (raw.length === 0 || raw.includes('@')) return undefined
  let candidate = raw
  if (raw.includes('://')) {
    try {
      candidate = new URL(raw).host
    } catch {
      return undefined
    }
  } else if (/[/?#]/u.test(raw)) {
    return undefined
  }
  if (!HOST_PATTERN.test(candidate)) return undefined
  return truncateTokens(candidate.toLowerCase(), TEXT_LIMITS.host)
}

/**
 * Sanitize one structured event.
 *
 * @param input - event fields from a call site; unknown keys are ignored.
 * @returns safe fields, or `undefined` when the event itself is unusable.
 */
export function sanitizeLogFields(input: LogEventInput): SafeLogFields | undefined {
  const record = input as Readonly<Record<string, unknown>>
  const event = optionalText(record, 'event', TEXT_LIMITS.event)
  if (event === undefined) return undefined
  const fields: SafeLogFields = { event }
  const endpointId = optionalText(record, 'endpointId', TEXT_LIMITS.endpointId)
  if (endpointId !== undefined) fields.endpointId = endpointId
  const host = typeof record.host === 'string' ? sanitizeHostValue(record.host) : undefined
  if (host !== undefined) fields.host = host
  const requestId = optionalText(record, 'requestId', TEXT_LIMITS.requestId)
  if (requestId !== undefined) fields.requestId = requestId
  const code = optionalText(record, 'code', TEXT_LIMITS.code)
  if (code !== undefined && CODE_PATTERN.test(code)) fields.code = code
  const route = optionalText(record, 'route', TEXT_LIMITS.route)
  if (route !== undefined) fields.route = route
  const status = optionalInteger(record, 'status', INTEGER_LIMITS.status)
  if (status !== undefined) fields.status = status
  const attempts = optionalInteger(record, 'attempts', INTEGER_LIMITS.attempts)
  if (attempts !== undefined) fields.attempts = attempts
  const durationMs = optionalInteger(record, 'durationMs', INTEGER_LIMITS.durationMs)
  if (durationMs !== undefined) fields.durationMs = durationMs
  const revision = optionalInteger(record, 'revision', INTEGER_LIMITS.revision)
  if (revision !== undefined) fields.revision = revision
  return fields
}

/**
 * Throttled structured logger over a host {@link LogSink}.
 *
 * One instance per plugin fiber; the map is bounded and the clock injectable.
 */
export class ObservabilityLog {
  private readonly sink: LogSink
  private readonly windowMs: number
  private readonly maxKeys: number
  private readonly level: 'info' | 'warn' | 'debug'
  private readonly now: () => number
  private readonly seen = new Map<string, number>()
  private suppressed = 0

  constructor(sink: LogSink, options: ObservabilityLogOptions = {}) {
    this.sink = sink
    const windowMs = options.windowMs ?? LOG_THROTTLE_WINDOW_MS
    const maxKeys = options.maxKeys ?? LOG_THROTTLE_MAX_KEYS
    this.windowMs = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : LOG_THROTTLE_WINDOW_MS
    this.maxKeys = Number.isSafeInteger(maxKeys) && maxKeys > 0 ? maxKeys : LOG_THROTTLE_MAX_KEYS
    this.level = options.level ?? 'warn'
    this.now = options.now ?? ((): number => Date.now())
  }

  /**
   * Emit one event unless the same throttle key was emitted recently.
   *
   * @param input - event fields; unsafe or unusable fields are dropped.
   * @returns true when the line reached the sink.
   */
  emit(input: LogEventInput): boolean {
    const fields = sanitizeLogFields(input)
    if (fields === undefined) return false
    const now = this.now()
    const key = throttleKey(fields)
    const previous = this.seen.get(key)
    if (previous !== undefined && now - previous < this.windowMs) {
      this.suppressed += 1
      return false
    }
    if (previous !== undefined) this.seen.delete(key)
    this.seen.set(key, now)
    this.evict(now)
    try {
      this.sink[this.level](formatLogEvent(fields))
    } catch {
      // Logging must never fail the operation that reported it.
    }
    return true
  }

  /** Forget every throttle entry and the suppression counter. */
  reset(): void {
    this.seen.clear()
    this.suppressed = 0
  }

  /** Diagnostics for tests and maintenance. */
  stats(): ObservabilityLogStats {
    return { size: this.seen.size, suppressed: this.suppressed }
  }

  /** Drop expired keys, then the oldest ones above {@link maxKeys}. */
  private evict(now: number): void {
    for (const [key, at] of this.seen) {
      if (now - at >= this.windowMs) this.seen.delete(key)
    }
    while (this.seen.size > this.maxKeys) {
      const oldest = this.seen.keys().next()
      if (oldest.done === true) return
      this.seen.delete(oldest.value)
    }
  }
}

/**
 * Create one throttled structured logger.
 *
 * @param sink - host logger surface (`ctx.logger(name)`).
 * @param options - window/key bounds, level and test clock.
 * @returns a fresh logger instance.
 */
export function createObservabilityLog(
  sink: LogSink,
  options: ObservabilityLogOptions = {},
): ObservabilityLog {
  return new ObservabilityLog(sink, options)
}

/**
 * Throttle key: `endpointId|code` when either exists (one failing endpoint/code
 * pair logs once per window), otherwise `event:<event>` so distinct holder
 * events are not collapsed into each other.
 */
function throttleKey(fields: SafeLogFields): string {
  if (fields.endpointId !== undefined || fields.code !== undefined) {
    return `${fields.endpointId ?? ''}|${fields.code ?? ''}`
  }
  return `event:${fields.event}`
}

/** Read one sanitized text field, dropping empty and secret-looking values. */
function optionalText(
  record: Readonly<Record<string, unknown>>,
  key: string,
  maxChars: number,
): string | undefined {
  const value = record[key]
  if (typeof value !== 'string') return undefined
  const text = sanitizeTextValue(value, maxChars)
  return text.length === 0 ? undefined : text
}

/** Read one bounded integer field. */
function optionalInteger(
  record: Readonly<Record<string, unknown>>,
  key: string,
  bounds: readonly [number, number],
): number | undefined {
  const value = record[key]
  const [min, max] = bounds
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return undefined
  return value
}

/** True when a value looks like a credential or opaque token rather than text. */
function looksLikeSecret(value: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(value))
}

/** Truncate to a field budget, never splitting a surrogate pair blindly. */
function truncateTokens(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return value.slice(0, Math.max(0, maxChars - 1)) + '…'
}

/** Values are already single-line; spaces become `_` so a line stays tokenizable. */
function formatToken(value: string): string {
  return value.replace(/ /gu, '_')
}
