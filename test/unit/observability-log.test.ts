/**
 * Unit: structured host logging (MASTER-PLAN §2 allow-list + throttling).
 *
 * The helper is the only place that decides what a host log line may contain, so
 * these tests pin the allow-list, the scrubbers and the throttle window instead
 * of trusting call sites.
 */

import { describe, expect, it } from 'vitest'
import {
  LOG_THROTTLE_MAX_KEYS,
  LOG_THROTTLE_WINDOW_MS,
  ObservabilityLog,
  createObservabilityLog,
  formatLogEvent,
  sanitizeHostValue,
  sanitizeLogFields,
  sanitizeTextValue,
} from '../../src/observability/log.js'

interface RecordingSink {
  readonly lines: string[]
  info(message: string): void
  warn(message: string): void
  debug(message: string): void
}

/** Sink that records every emitted line. */
function recordingSink(): RecordingSink {
  const lines: string[] = []
  return {
    lines,
    info(message: string): void {
      lines.push(`info ${message}`)
    },
    warn(message: string): void {
      lines.push(`warn ${message}`)
    },
    debug(message: string): void {
      lines.push(`debug ${message}`)
    },
  }
}

describe('sanitizeLogFields', () => {
  it('keeps only allow-listed fields and drops payload-shaped extras', () => {
    const fields = sanitizeLogFields({
      event: 'provider_failure',
      endpointId: 'key-1',
      host: 'api.example.com',
      status: 402,
      requestId: 'req_1',
      code: 'quota_exhausted',
      attempts: 2,
      durationMs: 15,
      route: '/api/anysearch-loop/pool',
      revision: 7,
      // None of these may ever be logged.
      query: 'private search text',
      url: 'https://api.example.com/v1/search?q=private',
      body: 'response body',
      note: 'operator note',
      apiKey: 'as_' + 'sk_test_placeholder',
    })
    expect(fields).toEqual({
      event: 'provider_failure',
      endpointId: 'key-1',
      host: 'api.example.com',
      status: 402,
      requestId: 'req_1',
      code: 'quota_exhausted',
      attempts: 2,
      durationMs: 15,
      route: '/api/anysearch-loop/pool',
      revision: 7,
    })
    const line = formatLogEvent(fields as NonNullable<typeof fields>)
    expect(line).not.toContain('private search text')
    expect(line).not.toContain('response body')
    expect(line).not.toContain('operator note')
    expect(line).not.toContain('as_' + 'sk_test_placeholder')
    expect(line).not.toContain('\n')
    expect(line).toBe(
      'event=provider_failure endpointId=key-1 host=api.example.com status=402 requestId=req_1 code=quota_exhausted attempts=2 durationMs=15 route=/api/anysearch-loop/pool revision=7',
    )
  })

  it('rejects an event that cannot be represented safely', () => {
    expect(sanitizeLogFields({ event: '' })).toBeUndefined()
    const truncated = sanitizeLogFields({ event: 'setting change '.repeat(10) })
    expect(truncated?.event.length).toBe(64)
    expect(truncated?.event.endsWith('…')).toBe(true)
    expect(sanitizeLogFields({ event: 'x'.repeat(500) })).toBeUndefined()
    expect(sanitizeLogFields({ event: 'https://example.com/?token=secret' })).toBeUndefined()
    expect(sanitizeLogFields({ event: 'leak', endpointId: 'https://example.com/a?b=c' })).toEqual({
      event: 'leak',
    })
  })

  it('scrubs control characters and bounds every string field', () => {
    const fields = sanitizeLogFields({
      event: 'line\u0000one',
      endpointId: 'key\none',
      requestId: '\u001b[31mreq',
      route: '/a\tb',
    })
    expect(fields).toEqual({
      event: 'line?one',
      endpointId: 'key one',
      requestId: '?[31mreq',
      route: '/a b',
    })
  })

  it('drops secret-looking values instead of writing them', () => {
    expect(sanitizeTextValue('as_' + 'sk_test_0123456789abcdef', 64)).toBe('')
    expect(sanitizeTextValue('Bearer abc.def.ghi', 64)).toBe('')
    expect(sanitizeTextValue('sk-0123456789abcdef', 64)).toBe('')
    expect(sanitizeTextValue('A'.repeat(48), 64)).toBe('')
    expect(sanitizeTextValue('api.anysearch.com', 64)).toBe('api.anysearch.com')
  })

  it('accepts only host-shaped hosts and rejects URLs with userinfo', () => {
    expect(sanitizeHostValue('api.anysearch.com')).toBe('api.anysearch.com')
    expect(sanitizeHostValue('API.ANYSEARCH.COM:443')).toBe('api.anysearch.com:443')
    expect(sanitizeHostValue('https://api.anysearch.com/v1/search?q=x')).toBe('api.anysearch.com')
    expect(sanitizeHostValue('https://user:pass@api.anysearch.com/v1')).toBeUndefined()
    expect(sanitizeHostValue('/relative/path')).toBeUndefined()
    expect(sanitizeHostValue('not a host')).toBeUndefined()
  })

  it('bounds numeric fields to their documented ranges', () => {
    expect(sanitizeLogFields({ event: 'e', status: 99 })).toEqual({ event: 'e' })
    expect(sanitizeLogFields({ event: 'e', status: 600 })).toEqual({ event: 'e' })
    expect(sanitizeLogFields({ event: 'e', status: 402 })).toEqual({ event: 'e', status: 402 })
    expect(sanitizeLogFields({ event: 'e', attempts: -1 })).toEqual({ event: 'e' })
    expect(sanitizeLogFields({ event: 'e', durationMs: 1.5 })).toEqual({ event: 'e' })
    expect(sanitizeLogFields({ event: 'e', revision: 0 })).toEqual({ event: 'e', revision: 0 })
  })

  it('drops a code that is not a stable error code', () => {
    expect(sanitizeLogFields({ event: 'e', code: 'quota_exhausted' })).toEqual({
      event: 'e',
      code: 'quota_exhausted',
    })
    expect(sanitizeLogFields({ event: 'e', code: 'NOT A CODE' })).toEqual({ event: 'e' })
    expect(sanitizeLogFields({ event: 'e', code: 'x'.repeat(40) })).toEqual({ event: 'e' })
  })
})

describe('ObservabilityLog throttling', () => {
  it('emits one line per endpoint+code window and reports suppression', () => {
    const sink = recordingSink()
    let now = 0
    const logger = createObservabilityLog(sink, { now: () => now, level: 'warn' })
    expect(logger.emit({ event: 'endpoint_failed', endpointId: 'key-1', code: 'upstream_error' })).toBe(true)
    expect(logger.emit({ event: 'endpoint_failed', endpointId: 'key-1', code: 'upstream_error' })).toBe(false)
    expect(sink.lines).toHaveLength(1)
    expect(logger.stats()).toEqual({ size: 1, suppressed: 1 })

    // A different endpoint or code is its own key.
    expect(logger.emit({ event: 'endpoint_failed', endpointId: 'key-2', code: 'upstream_error' })).toBe(true)
    expect(logger.emit({ event: 'endpoint_failed', endpointId: 'key-1', code: 'timeout' })).toBe(true)
    expect(sink.lines).toHaveLength(3)

    // Once the window elapsed the same key logs again.
    now += LOG_THROTTLE_WINDOW_MS
    expect(logger.emit({ event: 'endpoint_failed', endpointId: 'key-1', code: 'upstream_error' })).toBe(true)
    expect(logger.emit({ event: 'endpoint_failed', endpointId: 'key-1', code: 'upstream_error' })).toBe(false)
    expect(sink.lines).toHaveLength(4)
  })

  it('throttles holder events without endpoint/code by event name', () => {
    const sink = recordingSink()
    let now = 0
    const logger = createObservabilityLog(sink, { now: () => now })
    expect(logger.emit({ event: 'engine_degraded' })).toBe(true)
    expect(logger.emit({ event: 'engine_degraded' })).toBe(false)
    expect(logger.emit({ event: 'engine_degraded_retry' })).toBe(true)
    now += LOG_THROTTLE_WINDOW_MS
    expect(logger.emit({ event: 'engine_degraded' })).toBe(true)
    expect(sink.lines).toHaveLength(3)
  })

  it('bounds the throttle map and evicts the oldest key first', () => {
    const sink = recordingSink()
    const now = 0
    const logger = new ObservabilityLog(sink, { now: () => now, maxKeys: 2 })
    expect(logger.emit({ event: 'e', endpointId: 'a', code: 'internal' })).toBe(true)
    expect(logger.emit({ event: 'e', endpointId: 'b', code: 'internal' })).toBe(true)
    expect(logger.stats().size).toBe(2)
    expect(logger.emit({ event: 'e', endpointId: 'c', code: 'internal' })).toBe(true)
    expect(logger.stats().size).toBe(2)
    // The evicted key may log again; the surviving newest key is still throttled.
    expect(logger.emit({ event: 'e', endpointId: 'a', code: 'internal' })).toBe(true)
    expect(logger.emit({ event: 'e', endpointId: 'c', code: 'internal' })).toBe(false)
    expect(LOG_THROTTLE_MAX_KEYS).toBeGreaterThan(0)
  })

  it('keeps the default window at 60 s and never fails when the sink throws', () => {
    expect(LOG_THROTTLE_WINDOW_MS).toBe(60_000)
    const logger = createObservabilityLog(
      {
        info: (): void => {
          throw new Error('sink failure')
        },
        warn: (): void => {
          throw new Error('sink failure')
        },
        debug: (): void => {
          throw new Error('sink failure')
        },
      },
      { level: 'info' },
    )
    expect(logger.emit({ event: 'engine_degraded' })).toBe(true)
  })

  it('reset clears keys and counters', () => {
    const sink = recordingSink()
    const logger = createObservabilityLog(sink, { now: () => 0 })
    logger.emit({ event: 'e', code: 'internal' })
    logger.emit({ event: 'e', code: 'internal' })
    expect(logger.stats()).toEqual({ size: 1, suppressed: 1 })
    logger.reset()
    expect(logger.stats()).toEqual({ size: 0, suppressed: 0 })
    expect(logger.emit({ event: 'e', code: 'internal' })).toBe(true)
  })
})
