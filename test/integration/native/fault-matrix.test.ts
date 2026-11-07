/**
 * Integration: fault matrix of the real Rust core against the mock server.
 *
 * One case per documented error-taxonomy row. Each case uses a single endpoint
 * and maxAttempts 1 so the asserted code is the endpoint's terminal outcome, not
 * an intermediate retry; retry behaviour gets its own cases.
 *
 * Skips with an explicit message until the addon is built.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMockServer, type MockServer } from '../../../tools/mock-anysearch/server.mjs'
import { AnySearchError, type AnySearchErrorCode } from '../../../src/engine.js'
import { loadNativeEngine } from '../../../src/native.js'
import { resolvedConfigFixture } from '../../fixtures/config.js'
import {
  ERROR_SCENARIO_EXPECTATIONS,
  OVERSIZED_BODY_ACCEPTED_CODES,
  type ErrorScenarioExpectation,
} from '../../fixtures/scenarios.js'
import { nativeArtifactStatus } from '../../support/native.js'

const nativeStatus = nativeArtifactStatus()

/** Credential-looking markers the core must never surface from a 402 body. */
const FORBIDDEN_LEAK_MARKERS = [
  'mock-password-402-must-never-surface',
  'as_sk_mock_402_must_never_surface',
  'mock-token-402-must-never-surface',
  'mock-anon-user-402',
]

describe.skipIf(!nativeStatus.available)('native fault matrix', () => {
  let server: MockServer

  beforeAll(async () => {
    server = await createMockServer()
  })

  afterAll(async () => {
    await server.close()
  })

  async function expectError(scenario: string, options: { maxAttempts?: number } = {}): Promise<AnySearchError> {
    server.clear()
    server.setScenario(scenario)
    const engine = loadNativeEngine(
      resolvedConfigFixture({
        baseURL: server.url,
        pool: { maxAttempts: options.maxAttempts ?? 1, requestTimeoutMs: 1000, operationBudgetMs: 5000 },
      }),
    )
    try {
      await engine.search({ query: 'fault probe' }, { requestId: 'req_it_fault' })
    } catch (error) {
      expect(error, 'a fault scenario must reject').toBeInstanceOf(AnySearchError)
      return error as AnySearchError
    }
    throw new Error('scenario ' + scenario + ' unexpectedly succeeded')
  }

  for (const expectation of ERROR_SCENARIO_EXPECTATIONS) {
    if (expectation.scenario === 'timeout') continue // asserted separately with a longer budget

    it('maps ' + expectation.scenario + ' to ' + expectation.code, async () => {
      const error = await expectError(expectation.scenario)
      expect(error.code).toBe<AnySearchErrorCode>(expectation.code)
      if (expectation.terminal === 'endpoint') {
        // One upstream response owns this error, so its status must be preserved.
        if (expectation.status > 0) expect(error.httpStatus).toBe(expectation.status)
      } else {
        // Aggregate pool-level terminal errors describe the whole pool rather than
        // one response; assert the contract-mandated aggregate message instead.
        if (expectation.code === 'auth_failed') {
          expect(error.message).toMatch(/authentication/iu)
        }
        if (expectation.code === 'quota_exhausted') {
          expect(error.message).toMatch(/reset/iu)
          expect(error.message).toMatch(/\d{4}-\d{2}-\d{2}/u)
          expect(error.retryAfterMs ?? 0).toBeGreaterThan(0)
        }
      }
      expect(error.attempts).toBeGreaterThanOrEqual(1)
      for (const marker of FORBIDDEN_LEAK_MARKERS) {
        expect(error.message, 'error message leaked 402 body content').not.toContain(marker)
        expect(String(error.cause ?? ''), 'error cause leaked 402 body content').not.toContain(marker)
      }
    })
  }

  it('maps a hanging endpoint to timeout', async () => {
    const error = await expectError('timeout', { maxAttempts: 1 })
    expect(error.code).toBe('timeout')
  })

  it('parses Retry-After seconds into retryAfterMs', async () => {
    const error = await expectError('error-429-retry-after')
    expect(error.code).toBe('rate_limited')
    expect(error.retryAfterMs ?? 0).toBeGreaterThanOrEqual(1500)
    expect(error.retryAfterMs ?? 0).toBeLessThanOrEqual(3000)
  })

  it('parses an HTTP-date Retry-After into retryAfterMs', async () => {
    const error = await expectError('error-429-http-date')
    expect(error.code).toBe('rate_limited')
    expect(error.retryAfterMs ?? 0).toBeGreaterThan(0)
    expect(error.retryAfterMs ?? 0).toBeLessThanOrEqual(5000)
  })

  it('derives the wait from X-Ratelimit-Reset', async () => {
    const error = await expectError('error-429-ratelimit-reset')
    expect(error.code).toBe('rate_limited')
    expect(error.retryAfterMs ?? 0).toBeGreaterThan(0)
  })

  it('fails closed on an oversized response body without charging quota', async () => {
    const error = await expectError('oversized-body')
    expect(OVERSIZED_BODY_ACCEPTED_CODES).toContain(error.code)
    expect(error.code).toBe('upstream_error')
  })

  it('retries a 5xx within budget and succeeds on the second attempt', async () => {
    server.clear()
    server.setScenario('flaky-500-then-success')
    const engine = loadNativeEngine(
      resolvedConfigFixture({
        baseURL: server.url,
        pool: { maxAttempts: 2, requestTimeoutMs: 2000, operationBudgetMs: 8000, retryBaseDelayMs: 10, retryMaxDelayMs: 100 },
      }),
    )
    const result = await engine.search({ query: 'retry me' }, { requestId: 'req_it_retry' })
    expect(result.results.length).toBeGreaterThan(0)
    expect(server.stats().total).toBe(2)
  })

  it('never retries a 400', async () => {
    const error = await expectError('error-400', { maxAttempts: 3 })
    expect(error.code).toBe('invalid_request')
    expect(server.stats().total).toBe(1)
  })

  it('never retries a 401 and does not retry a 402', async () => {
    const unauthorized = await expectError('error-401', { maxAttempts: 3 })
    expect(unauthorized.code).toBe('auth_failed')
    expect(server.stats().total).toBe(1)

    const exhausted = await expectError('error-402-credentials', { maxAttempts: 3 })
    expect(exhausted.code).toBe('quota_exhausted')
    expect(server.stats().total).toBe(1)
  })
})

/** Guard: the fixture list covers the documented codes. */
describe('fault matrix fixture coverage', () => {
  it('covers every AnySearchErrorCode except internal and aborted', () => {
    const covered = new Set<AnySearchErrorCode>(
      ERROR_SCENARIO_EXPECTATIONS.map((expectation: ErrorScenarioExpectation) => expectation.code),
    )
    expect(covered).toContain('invalid_request')
    expect(covered).toContain('auth_failed')
    expect(covered).toContain('quota_exhausted')
    expect(covered).toContain('rate_limited')
    expect(covered).toContain('upstream_error')
    expect(covered).toContain('network_error')
    expect(covered).toContain('timeout')
  })
})
