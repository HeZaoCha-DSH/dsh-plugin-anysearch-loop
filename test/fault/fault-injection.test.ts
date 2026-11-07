/**
 * Fault-injection harness (skeleton).
 *
 * Runs the real Rust core against the mock server through scripted failure
 * storms: rotating faults, bounded retry accounting, cancellation under load and
 * unhandled-rejection detection. Fast enough for the default test run when the
 * native addon exists; skips otherwise.
 *
 * Scale the chaos matrix with ANYSEARCH_FAULT_ITERATIONS (default 3).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMockServer, type MockServer } from '../../tools/mock-anysearch/server.mjs'
import { AnySearchError } from '../../src/engine.js'
import { loadNativeEngine } from '../../src/native.js'
import type { NativeEngine } from '../../src/native.js'
import { resolvedConfigFixture } from '../fixtures/config.js'
import { endpointFixture, ERROR_SCENARIO_EXPECTATIONS } from '../fixtures/scenarios.js'
import { nativeArtifactStatus } from '../support/native.js'

const nativeStatus = nativeArtifactStatus()
const iterations = Number(process.env['ANYSEARCH_FAULT_ITERATIONS'] ?? '3')

/** Fault scenarios that must be survivable through rotation. */
const ROTATION_FAULT_SCENARIOS = ERROR_SCENARIO_EXPECTATIONS.filter((expectation) =>
  ['error-401', 'error-402-credentials', 'error-403', 'error-429-retry-after', 'error-500', 'error-502', 'malformed-json', 'network-reset'].includes(expectation.scenario),
)

describe.skipIf(!nativeStatus.available)('fault injection: rotation survives one faulty endpoint', () => {
  let server: MockServer

  beforeAll(async () => {
    server = await createMockServer()
  })

  afterAll(async () => {
    await server.close()
  })

  function engineFor(pool: Record<string, unknown> = {}): NativeEngine {
    return loadNativeEngine(
      resolvedConfigFixture({
        endpoints: [endpointFixture(server, 'a'), endpointFixture(server, 'b')],
        pool: { maxAttempts: 2, requestTimeoutMs: 2000, operationBudgetMs: 8000, retryBaseDelayMs: 10, retryMaxDelayMs: 100, ...pool },
      }),
    )
  }

  for (const fault of ROTATION_FAULT_SCENARIOS) {
    it('rotates away from ' + fault.scenario + ' to a healthy endpoint', async () => {
      for (let iteration = 0; iteration < iterations; iteration += 1) {
        server.clear()
        server.setEndpointScenario('a', fault.scenario)
        server.setEndpointScenario('b', 'success')
        const engine = engineFor()
        const result = await engine.search({ query: 'chaos ' + String(iteration) }, { requestId: 'req_fault_' + String(iteration) })
        expect(result.endpointId).toBe('b')
        expect(server.stats().total).toBeLessThanOrEqual(2 * 2)
      }
    }, 30_000)
  }

  it('bounds total attempts when every endpoint fails', async () => {
    server.clear()
    server.setEndpointScenario('a', 'error-500')
    server.setEndpointScenario('b', 'error-502')
    const engine = engineFor({ maxAttempts: 2 })
    const error = await engine
      .search({ query: 'all failing' }, { requestId: 'req_fault_all' })
      .then(() => undefined)
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AnySearchError)
    expect((error as AnySearchError).code).toBe('upstream_error')
    expect(server.stats().total).toBeLessThanOrEqual(4)
  })

  it('cancels a burst of in-flight operations without charging quota', async () => {
    server.clear()
    server.setScenario('timeout')
    const engine = loadNativeEngine(
      resolvedConfigFixture({
        baseURL: server.url,
        // Keep every operation genuinely in flight: this case isolates cancellation
        // from pool saturation, which has its own suite.
        pool: { maxAttempts: 1, maxConcurrentPerEndpoint: 8, maxConcurrent: 32, requestTimeoutMs: 5000, operationBudgetMs: 8000 },
      }),
    )
    const searches = Array.from({ length: 6 }, (_value, index) => {
      const requestId = 'req_fault_cancel_' + String(index)
      const pending = engine.search({ query: 'cancel burst' }, { requestId })
      // Attach the settlement handler immediately so an early rejection can never
      // surface as an unhandled rejection.
      const outcome = pending.then(
        () => 'resolved',
        (caught: unknown) => (caught as AnySearchError).code,
      )
      return { requestId, outcome }
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    for (const search of searches) engine.cancel(search.requestId)
    const outcomes = await Promise.all(searches.map((search) => search.outcome))
    for (const outcome of outcomes) expect(outcome).toBe('aborted')

    const snapshot = await engine.quotaSnapshot({}, { requestId: 'req_fault_cancel_snap' })
    expect(snapshot.accounts[0]?.used).toBe(0)
  })

  it('produces no unhandled rejections during a failure storm', async () => {
    const unhandled: unknown[] = []
    const listener = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', listener)
    try {
      server.clear()
      server.setScenario('error-500')
      const engine = engineFor({ maxAttempts: 1 })
      const outcomes = await Promise.allSettled(
        Array.from({ length: 8 }, (_value, index) =>
          engine.search({ query: 'storm ' + String(index) }, { requestId: 'req_fault_storm_' + String(index) }),
        ),
      )
      expect(outcomes.every((outcome) => outcome.status === 'rejected')).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', listener)
    }
  })
})
