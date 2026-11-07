/**
 * Unit: native error envelope decoding and DSH web error mapping.
 *
 * The native bridge contract (docs/contracts/napi-api.md) is
 * 'AnySearchError:<code>:<json detail>'; the adapter must decode it without
 * throwing, bound the message, and never invent success.
 */

import { describe, expect, it } from 'vitest'
import { AnySearchError } from '../../src/engine.js'
import { mapNativeError, toAnySearchError, toWebError } from '../../src/errors.js'
import { MAX_NATIVE_ERROR_MESSAGE_CHARS } from '../../src/limits.js'

/** Build the frozen native error envelope. */
function nativeError(code: string, detail?: Record<string, unknown>): Error {
  return new Error('AnySearchError:' + code + ':' + JSON.stringify(detail ?? {}))
}

describe('toAnySearchError', () => {
  it('passes an already-normalized error through unchanged', () => {
    const original = new AnySearchError('boom', { code: 'upstream_error' })
    expect(toAnySearchError(original)).toBe(original)
  })

  it('decodes code and every optional detail field', () => {
    const error = toAnySearchError(
      nativeError('rate_limited', {
        code: 'rate_limited',
        message: 'slow down',
        endpointId: 'endpoint-2',
        httpStatus: 429,
        retryAfterMs: 2000,
        requestId: 'req_123',
        attempts: 3,
      }),
    )
    expect(error).toBeInstanceOf(AnySearchError)
    expect(error.code).toBe('rate_limited')
    expect(error.message).toBe('slow down')
    expect(error.endpointId).toBe('endpoint-2')
    expect(error.httpStatus).toBe(429)
    expect(error.retryAfterMs).toBe(2000)
    expect(error.requestId).toBe('req_123')
    expect(error.attempts).toBe(3)
    expect(error.cause).toBeInstanceOf(Error)
  })

  it('falls back to the prefix code when the detail omits one', () => {
    const error = toAnySearchError(nativeError('quota_exhausted', { message: 'no quota' }))
    expect(error.code).toBe('quota_exhausted')
  })

  it('accepts the no_eligible_endpoint pool code', () => {
    const error = toAnySearchError(
      nativeError('no_eligible_endpoint', { message: 'no endpoint is eligible' }),
    )
    expect(error.code).toBe('no_eligible_endpoint')
    expect(error.message).toBe('no endpoint is eligible')
  })

  it('lets the detail code win over the prefix code', () => {
    const error = toAnySearchError(nativeError('upstream_error', { code: 'timeout', message: 'late' }))
    expect(error.code).toBe('timeout')
  })

  it('maps an unknown code to internal without throwing', () => {
    const error = toAnySearchError(nativeError('weird_code', { code: 'weird_code', message: 'huh' }))
    expect(error.code).toBe('internal')
    expect(error.message).toBe('huh')
  })

  it('maps malformed detail JSON to internal', () => {
    const error = toAnySearchError(new Error('AnySearchError:timeout:{not json'))
    expect(error.code).toBe('internal')
  })

  it('maps a non-envelope Error to internal and keeps the message', () => {
    const error = toAnySearchError(new Error('plain failure'))
    expect(error.code).toBe('internal')
    expect(error.message).toBe('plain failure')
  })

  it('maps non-Error throwables to internal', () => {
    expect(toAnySearchError('a string').code).toBe('internal')
    expect(toAnySearchError(42).code).toBe('internal')
    expect(toAnySearchError({ code: 'timeout' }).code).toBe('internal')
  })

  it('bounds a very long message', () => {
    const error = toAnySearchError(new Error('x'.repeat(MAX_NATIVE_ERROR_MESSAGE_CHARS * 3)))
    expect(error.message.length).toBeLessThanOrEqual(MAX_NATIVE_ERROR_MESSAGE_CHARS)
    expect(error.message.endsWith('…')).toBe(true)
  })

  it('treats an empty message as a generic failure', () => {
    const error = toAnySearchError(nativeError('upstream_error', { code: 'upstream_error', message: '   ' }))
    expect(error.message.length).toBeGreaterThan(0)
  })

  it('behaves identically through the mapNativeError alias', () => {
    const envelope = nativeError('timeout', { code: 'timeout', message: 'late', attempts: 2 })
    const mapped = mapNativeError(envelope)
    expect(mapped.code).toBe('timeout')
    expect(mapped.attempts).toBe(2)
    expect(mapNativeError('plain').code).toBe('internal')
  })
})

describe('toWebError', () => {
  it('maps aborted to WEB_ABORTED', () => {
    const web = toWebError(new AnySearchError('cancelled', { code: 'aborted' }), 'search')
    expect(web.code).toBe('WEB_ABORTED')
  })

  it('maps fetch timeouts to WEB_FETCH_TIMEOUT', () => {
    const web = toWebError(new AnySearchError('too slow', { code: 'timeout' }), 'fetch')
    expect(web.code).toBe('WEB_FETCH_TIMEOUT')
  })

  it('keeps search timeouts as WEB_PROVIDER_ERROR', () => {
    const web = toWebError(new AnySearchError('too slow', { code: 'timeout' }), 'search')
    expect(web.code).toBe('WEB_PROVIDER_ERROR')
  })

  it('maps every other code to WEB_PROVIDER_ERROR', () => {
    for (const code of ['invalid_request', 'auth_failed', 'quota_exhausted', 'rate_limited', 'upstream_error', 'network_error', 'internal', 'no_eligible_endpoint'] as const) {
      const web = toWebError(new AnySearchError('failure', { code }), 'search')
      expect(web.code).toBe('WEB_PROVIDER_ERROR')
    }
  })

  it('maps no_eligible_endpoint to WEB_PROVIDER_ERROR for search and fetch', () => {
    const error = new AnySearchError('no endpoint is eligible', { code: 'no_eligible_endpoint' })
    expect(toWebError(error, 'search').code).toBe('WEB_PROVIDER_ERROR')
    expect(toWebError(error, 'fetch').code).toBe('WEB_PROVIDER_ERROR')
  })

  it('preserves the message and chains the cause', () => {
    const original = new AnySearchError('upstream exploded', { code: 'upstream_error' })
    const web = toWebError(original, 'search')
    expect(web.message).toBe('upstream exploded')
    expect(web.cause).toBe(original)
  })
})

describe('toWebError fetch upstream-code mapping', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['invalid_extract_url', 'WEB_INVALID_URL'],
    ['extract_target_blocked', 'WEB_BLOCKED_URL'],
    ['extract_content_too_large', 'WEB_FETCH_TOO_LARGE'],
    ['extract_unsupported_content', 'WEB_UNSUPPORTED_CONTENT_TYPE'],
    ['extract_timeout', 'WEB_FETCH_TIMEOUT'],
  ]

  for (const [upstreamCode, expected] of cases) {
    it('maps ' + upstreamCode + ' to ' + expected, () => {
      const error = new AnySearchError('failure', { code: 'upstream_error', upstreamCode })
      expect(toWebError(error, 'fetch').code).toBe(expected)
    })
  }

  it('maps extract_canceled to WEB_ABORTED', () => {
    const error = new AnySearchError('cancelled', { code: 'upstream_error', upstreamCode: 'extract_canceled' })
    expect(toWebError(error, 'fetch').code).toBe('WEB_ABORTED')
  })

  it('maps an unknown upstream code to WEB_PROVIDER_ERROR', () => {
    const error = new AnySearchError('failure', { code: 'upstream_error', upstreamCode: 'something_else' })
    expect(toWebError(error, 'fetch').code).toBe('WEB_PROVIDER_ERROR')
  })
})
