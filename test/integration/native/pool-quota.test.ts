/**
 * Integration: endpoint pool rotation, quota ledger, snapshot, cancellation and
 * concurrency bounds of the real Rust core against the mock server.
 *
 * Skips with an explicit message until the addon is built.
 */

import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMockServer, type MockServer } from '../../../tools/mock-anysearch/server.mjs'
import { AnySearchError } from '../../../src/engine.js'
import { loadNativeEngine } from '../../../src/native.js'
import { resolvedConfigFixture } from '../../fixtures/config.js'
import { endpointFixture } from '../../fixtures/scenarios.js'
import { nativeArtifactStatus } from '../../support/native.js'

const nativeStatus = nativeArtifactStatus()

describe.skipIf(!nativeStatus.available)('native pool, quota, cancel and concurrency', () => {
  let server: MockServer

  beforeAll(async () => {
    server = await createMockServer()
  })

  afterAll(async () => {
    await server.close()
  })

  function twoEndpointConfig(pool: Record<string, unknown> = {}): ReturnType<typeof resolvedConfigFixture> {
    return resolvedConfigFixture({
      endpoints: [endpointFixture(server, 'a'), endpointFixture(server, 'b')],
      pool: { maxAttempts: 3, maxConcurrentPerEndpoint: 2, requestTimeoutMs: 2000, operationBudgetMs: 8000, ...pool },
    })
  }

  it('rotates to another endpoint when one account is exhausted (402)', async () => {
    server.clear()
    server.setEndpointScenario('a', 'error-402-credentials')
    server.setEndpointScenario('b', 'success')
    const engine = loadNativeEngine(twoEndpointConfig())
    const result = await engine.search({ query: 'rotate' }, { requestId: 'req_it_rotate' })

    expect(result.endpointId).toBe('b')
    expect(server.filterRequests({ endpointId: 'a' })).toHaveLength(1)
    expect(server.filterRequests({ endpointId: 'b' })).toHaveLength(1)
  })

  it('rotates away from an endpoint with an auth failure (401)', async () => {
    server.clear()
    server.setEndpointScenario('a', 'error-401')
    server.setEndpointScenario('b', 'success')
    const engine = loadNativeEngine(twoEndpointConfig())
    const first = await engine.search({ query: 'auth rotate' }, { requestId: 'req_it_auth_1' })
    expect(first.endpointId).toBe('b')

    server.clear()
    const second = await engine.search({ query: 'auth rotate again' }, { requestId: 'req_it_auth_2' })
    expect(second.endpointId).toBe('b')
    expect(server.filterRequests({ endpointId: 'a' })).toHaveLength(0)
  })

  it('reports quota_exhausted with a reset hint when every account is exhausted', async () => {
    server.clear()
    server.setEndpointScenario('a', 'error-402-credentials')
    server.setEndpointScenario('b', 'error-402-credentials')
    const engine = loadNativeEngine(twoEndpointConfig({ maxAttempts: 2 }))
    try {
      await engine.search({ query: 'all exhausted' }, { requestId: 'req_it_all_exhausted' })
      throw new Error('expected quota exhaustion')
    } catch (error) {
      expect(error).toBeInstanceOf(AnySearchError)
      const typed = error as AnySearchError
      // ADR 0003 / error-taxonomy: the terminal exhaustion error names the
      // next UTC reset instant so the caller knows when to retry.
      expect(typed.code).toBe('quota_exhausted')
      expect(typed.message.toLowerCase()).toContain('reset')
      expect(typed.message).toMatch(/\d{4}-\d{2}-\d{2}/u)
      // The wait until the next UTC reset is actionable, not just descriptive.
      expect(typed.retryAfterMs ?? 0).toBeGreaterThan(0)
    }
  })

  it('meters daily quota only for chargeable successes', async () => {
    server.clear()
    server.clearEndpointScenarios()
    server.setScenario('success')
    const engine = loadNativeEngine(
      resolvedConfigFixture({ baseURL: server.url, quota: { defaultDailyLimit: 100, persist: false } }),
    )

    const before = await engine.quotaSnapshot({}, { requestId: 'req_it_quota_0' })
    expect(before.accounts).toHaveLength(1)
    const beforeAccount = before.accounts[0]
    expect(beforeAccount?.account).toBe('endpoint-1')
    expect(beforeAccount?.limit).toBe(100)
    expect(beforeAccount?.used).toBe(0)
    expect(beforeAccount?.confidence).toBe('estimated')

    await engine.search({ query: 'charge me' }, { requestId: 'req_it_quota_1' })
    const afterSearch = await engine.quotaSnapshot({}, { requestId: 'req_it_quota_2' })
    expect(afterSearch.accounts[0]?.used).toBe(1)

    server.setScenario('success-empty')
    await engine.search({ query: 'free empty' }, { requestId: 'req_it_quota_3' })
    const afterEmpty = await engine.quotaSnapshot({}, { requestId: 'req_it_quota_4' })
    expect(afterEmpty.accounts[0]?.used).toBe(1)

    server.setScenario('success')
    await engine.listDomains({ requestId: 'req_it_quota_5' })
    await engine.getSubDomains(['web'], { requestId: 'req_it_quota_6' })
    const afterCapabilities = await engine.quotaSnapshot({}, { requestId: 'req_it_quota_7' })
    expect(afterCapabilities.accounts[0]?.used).toBe(1)
  })

  it('marks an account authoritative after HTTP 402', async () => {
    server.clear()
    server.setScenario('error-402-credentials')
    const engine = loadNativeEngine(resolvedConfigFixture({ baseURL: server.url, pool: { maxAttempts: 1 } }))
    await expect(engine.search({ query: 'exhaust' }, { requestId: 'req_it_402' })).rejects.toMatchObject({
      code: 'quota_exhausted',
    })
    const snapshot = await engine.quotaSnapshot({}, { requestId: 'req_it_402_snap' })
    const account = snapshot.accounts[0]
    expect(account?.exhausted).toBe(true)
    expect(account?.estimatedRemaining).toBe(0)
    expect(account?.confidence).toBe('authoritative')
    expect(account?.last402At).toBeDefined()
    const endpoint = snapshot.endpoints[0]
    expect(endpoint?.health).toBe('exhausted')
  })

  it('produces a well-formed quota snapshot', async () => {
    server.clear()
    server.setScenario('success')
    const engine = loadNativeEngine(twoEndpointConfig())
    await engine.search({ query: 'snapshot' }, { requestId: 'req_it_snap' })
    const snapshot = await engine.quotaSnapshot({}, { requestId: 'req_it_snap_2' })

    expect(snapshot.generatedAt.endsWith('Z')).toBe(true)
    expect(snapshot.resetAt.endsWith('Z')).toBe(true)
    expect(snapshot.day).toMatch(/^\d{4}-\d{2}-\d{2}$/u)
    expect(snapshot.accounts.length).toBe(2)
    expect(snapshot.endpoints.length).toBe(2)
    expect(snapshot.summary.accounts).toBe(2)
    expect(snapshot.summary.endpoints).toBe(2)
    expect(snapshot.summary.healthyEndpoints).toBeGreaterThanOrEqual(1)
    for (const endpoint of snapshot.endpoints) {
      expect(endpoint.host.length).toBeGreaterThan(0)
      expect(endpoint.host).not.toContain('://')
    }
    expect(JSON.stringify(snapshot)).not.toContain('mock-secret')
  })

  it('restricts a snapshot to one endpoint when asked', async () => {
    server.clear()
    server.setScenario('success')
    const engine = loadNativeEngine(twoEndpointConfig())
    const snapshot = await engine.quotaSnapshot({ endpointId: 'b' }, { requestId: 'req_it_snap_one' })
    expect(snapshot.endpoints.map((endpoint) => endpoint.id)).toEqual(['b'])
  })

  it('cancels an in-flight search and never charges quota', async () => {
    server.clear()
    server.setScenario('timeout')
    const engine = loadNativeEngine(
      resolvedConfigFixture({ baseURL: server.url, pool: { maxAttempts: 1, requestTimeoutMs: 5000, operationBudgetMs: 8000 } }),
    )
    const pending = engine.search({ query: 'cancel me' }, { requestId: 'req_it_cancel' })
    await delay(100)
    engine.cancel('req_it_cancel')
    await expect(pending).rejects.toMatchObject({ code: 'aborted' })

    const snapshot = await engine.quotaSnapshot({}, { requestId: 'req_it_cancel_snap' })
    expect(snapshot.accounts[0]?.used).toBe(0)
  })

  it('treats cancel for an unknown request id as a no-op', async () => {
    server.clear()
    server.setScenario('success')
    const engine = loadNativeEngine(resolvedConfigFixture({ baseURL: server.url }))
    engine.cancel('req_it_unknown')
    const result = await engine.search({ query: 'still works' }, { requestId: 'req_it_after_unknown_cancel' })
    expect(result.results.length).toBeGreaterThan(0)
  })

  it('waits for the advertised QPS window instead of failing the caller', async () => {
    server.clear()
    // First response advertises zero remaining with a one-second reset; the next
    // call must wait for that window (well inside the operation budget) rather
    // than reject with an internal pool error.
    server.setScenario('success-qps-exhausted')
    const engine = loadNativeEngine(
      resolvedConfigFixture({
        baseURL: server.url,
        pool: { maxAttempts: 1, requestTimeoutMs: 2000, operationBudgetMs: 9000 },
      }),
    )
    const first = await engine.search({ query: 'first' }, { requestId: 'req_it_qps_1' })
    expect(first.results.length).toBeGreaterThan(0)

    server.setScenario('success')
    const waited = await engine.search({ query: 'second' }, { requestId: 'req_it_qps_2' })
    expect(waited.results.length).toBeGreaterThan(0)
    expect(server.stats().total).toBe(2)
  })

  it('bounds per-endpoint concurrency without failing saturated callers', async () => {
    server.clear()
    // Wide-open rate-limit headers isolate the endpoint concurrency limiter from
    // QPS-window throttling.
    server.setScenario('success-open')
    const engine = loadNativeEngine(
      resolvedConfigFixture({
        baseURL: server.url,
        pool: { maxAttempts: 1, maxConcurrentPerEndpoint: 2, maxConcurrent: 4, requestTimeoutMs: 5000, operationBudgetMs: 9000 },
      }),
    )
    const results = await Promise.all(
      Array.from({ length: 6 }, (_value, index) =>
        engine.search({ query: 'parallel ' + String(index) }, { requestId: 'req_it_parallel_' + String(index) }),
      ),
    )
    expect(results).toHaveLength(6)
    expect(server.stats().total).toBe(6)
    expect(server.stats().maxConcurrency).toBeLessThanOrEqual(2)
  })

  it('batches independent searches, preserving order and per-item failures', async () => {
    server.clear()
    server.setScenario('success')
    const engine = loadNativeEngine(resolvedConfigFixture({ baseURL: server.url }))
    const result = await engine.batchSearch(
      [
        { request: { query: 'first' }, includeContent: false },
        { request: { query: 'second' }, includeContent: false },
      ],
      { requestId: 'req_it_batch' },
    )
    expect(result.summary).toEqual({ total: 2, succeeded: 2, failed: 0 })
    expect(result.items.map((item) => item.index)).toEqual([0, 1])
    for (const item of result.items) {
      expect(item.ok).toBe(true)
    }
  })
})
