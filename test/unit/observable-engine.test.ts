/**
 * Unit: the telemetry decorator.
 *
 * The wrapper must attribute every call to the endpoint that served it, and must
 * never swallow or reshape the error the core raised.
 */

import { describe, expect, it, vi } from 'vitest'
import { AnySearchError, type Engine } from '../../src/engine.js'
import { ObservableEngine } from '../../src/observable-engine.js'
import { TelemetryStore } from '../../src/telemetry.js'

const CALL = { requestId: 'req-1', signal: new AbortController().signal }

function fakeEngine(overrides: Partial<Engine>): Engine {
  const base = {
    async search() {
      return {
        endpointId: 'key-1',
        results: [{ title: 't' }],
        metadata: { totalResults: 1, searchTimeMs: 5 },
        quota: { account: 'key-1', limit: 1, used: 1, estimatedRemaining: 0, confidence: 'estimated' as const, resetAt: '2026-11-08T00:00:00Z' },
      }
    },
    async extract() {
      throw new Error('unused')
    },
    async listDomains() {
      throw new Error('unused')
    },
    async getSubDomains() {
      throw new Error('unused')
    },
    async batchSearch() {
      throw new Error('unused')
    },
    async quotaSnapshot() {
      throw new Error('unused')
    },
    cancel() {},
    async flush() {},
    async shutdown() {},
  }
  return { ...base, ...overrides } as unknown as Engine
}

describe('ObservableEngine', () => {
  it('records a successful call against the serving endpoint', async () => {
    const telemetry = new TelemetryStore()
    const engine = new ObservableEngine({ inner: fakeEngine({}), telemetry, now: () => 1_000 })
    const result = await engine.search({ query: 'q' }, CALL)
    expect(result.endpointId).toBe('key-1')
    const endpoint = telemetry.snapshot('key-1').endpoints[0]
    expect(endpoint?.succeeded).toBe(1)
    expect(endpoint?.recent[0]).toMatchObject({ operation: 'search', ok: true, resultCount: 1, latencyMs: 0 })
  })

  it('records a failure with the normalized error facts and rethrows it', async () => {
    const telemetry = new TelemetryStore()
    const failure = new AnySearchError('boom', { code: 'rate_limited', endpointId: 'key-2', httpStatus: 429, attempts: 3 })
    const engine = new ObservableEngine({
      inner: fakeEngine({
        async search() {
          throw failure
        },
      }),
      telemetry,
    })
    await expect(engine.search({ query: 'q' }, CALL)).rejects.toBe(failure)
    const endpoint = telemetry.snapshot('key-2').endpoints[0]
    expect(endpoint?.failed).toBe(1)
    expect(endpoint?.lastErrorCode).toBe('rate_limited')
    expect(endpoint?.recent[0]).toMatchObject({ ok: false, httpStatus: 429, attempts: 3 })
  })

  it('attributes a failure without an endpoint to the pool bucket', async () => {
    const telemetry = new TelemetryStore()
    const engine = new ObservableEngine({
      inner: fakeEngine({
        async search() {
          throw new AnySearchError('no candidate', { code: 'quota_exhausted' })
        },
      }),
      telemetry,
    })
    await expect(engine.search({ query: 'q' }, CALL)).rejects.toThrow()
    expect(telemetry.snapshot('unattributed').endpoints[0]?.failed).toBe(1)
  })

  it('records one entry per batch item', async () => {
    const telemetry = new TelemetryStore()
    const engine = new ObservableEngine({
      inner: fakeEngine({
        async batchSearch() {
          return {
            items: [
              {
                index: 0,
                query: 'a',
                ok: true,
                endpointId: 'key-1',
                results: [{ title: 't' }],
                metadata: { totalResults: 1, searchTimeMs: 1 },
              },
              { index: 1, query: 'b', ok: false, error: { code: 'timeout', message: 'slow', endpointId: 'key-3' } },
            ],
            summary: { total: 2, succeeded: 1, failed: 1 },
            renderedContentTruncated: false,
          }
        },
      }),
      telemetry,
    })
    await engine.batchSearch([], CALL)
    expect(telemetry.snapshot('key-1').endpoints[0]?.succeeded).toBe(1)
    expect(telemetry.snapshot('key-3').endpoints[0]?.failed).toBe(1)
  })

  it('does not record diagnostic quota snapshots', async () => {
    const telemetry = new TelemetryStore()
    const snapshotSpy = vi.fn(async () => ({
      generatedAt: '',
      day: '',
      resetAt: '',
      accounts: [],
      endpoints: [],
      summary: { accounts: 0, endpoints: 0, totalLimit: 0, totalUsed: 0, totalEstimatedRemaining: 0, exhaustedAccounts: 0, healthyEndpoints: 0 },
    }))
    const engine = new ObservableEngine({
      inner: fakeEngine({ quotaSnapshot: snapshotSpy as never }),
      telemetry,
    })
    await engine.quotaSnapshot({ probe: false }, CALL)
    expect(snapshotSpy).toHaveBeenCalledTimes(1)
    expect(telemetry.snapshot().endpoints).toEqual([])
  })

  it('records extract, domain and sub-domain calls with their endpoint', async () => {
    const telemetry = new TelemetryStore()
    const engine = new ObservableEngine({
      inner: fakeEngine({
        async extract() {
          return {
            endpointId: 'key-9',
            url: 'https://example.com',
            title: 't',
            content: 'body',
            quota: { account: 'key-9', limit: 1, used: 1, estimatedRemaining: 0, confidence: 'estimated' as const, resetAt: '2026-11-08T00:00:00Z' },
          }
        },
        async listDomains() {
          return { endpointId: 'key-9', domains: [{ domain: 'news', description: 'd', subDomainCount: 1 }] }
        },
        async getSubDomains() {
          return { endpointId: 'key-9', domains: [] }
        },
      }),
      telemetry,
    })
    await engine.extract({ url: 'https://example.com' }, CALL)
    await engine.listDomains(CALL)
    await engine.getSubDomains(['news'], CALL)
    const endpoint = telemetry.snapshot('key-9').endpoints[0]
    expect(endpoint?.succeeded).toBe(3)
    expect(endpoint?.recent.map((record) => record.operation)).toEqual(['sub_domains', 'domains', 'extract'])
  })

  it('forwards the endpoint-count hint and lifecycle calls', async () => {
    const telemetry = new TelemetryStore()
    const inner = fakeEngine({})
    ;(inner as unknown as { endpointCount: number }).endpointCount = 4
    const engine = new ObservableEngine({ inner, telemetry })
    expect(engine.endpointCount).toBe(4)
    await engine.flush()
    await engine.shutdown()
    engine.cancel('req-1')
  })
})
