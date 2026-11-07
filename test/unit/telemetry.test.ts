/**
 * Unit: per-key call telemetry.
 *
 * The settings page decides "keep, watch or retire this key" from this data, so
 * the counters, the bounded ring and the privacy rules are pinned here.
 */

import { describe, expect, it } from 'vitest'
import { MAX_TRACKED_ENDPOINTS, RECORDS_PER_ENDPOINT, TelemetryStore, type CallRecord } from '../../src/telemetry.js'

function record(overrides: Partial<CallRecord> = {}): CallRecord {
  return {
    at: '2026-11-07T10:00:00Z',
    operation: 'search',
    endpointId: 'key-1',
    ok: true,
    latencyMs: 100,
    ...overrides,
  }
}

describe('TelemetryStore', () => {
  it('starts empty with a neutral success rate', () => {
    const snapshot = new TelemetryStore().snapshot()
    expect(snapshot.endpoints).toEqual([])
    expect(snapshot.totals).toEqual({ calls: 0, succeeded: 0, failed: 0, successRate: 1 })
  })

  it('counts successes and failures per endpoint', () => {
    const store = new TelemetryStore()
    store.record(record())
    store.record(record({ ok: false, code: 'rate_limited' }))
    store.record(record({ ok: false, code: 'upstream_error' }))
    const snapshot = store.snapshot('key-1')
    const endpoint = snapshot.endpoints[0]
    expect(endpoint?.total).toBe(3)
    expect(endpoint?.succeeded).toBe(1)
    expect(endpoint?.failed).toBe(2)
    expect(endpoint?.consecutiveFailures).toBe(2)
    expect(endpoint?.byCode).toEqual({ rate_limited: 1, upstream_error: 1 })
    expect(snapshot.totals.successRate).toBeCloseTo(0.333, 3)
  })

  it('resets the failure streak on success and keeps the newest record first', () => {
    const store = new TelemetryStore()
    store.record(record({ ok: false, code: 'timeout' }))
    store.record(record({ at: '2026-11-07T10:00:01Z' }))
    const endpoint = store.snapshot('key-1').endpoints[0]
    expect(endpoint?.consecutiveFailures).toBe(0)
    expect(endpoint?.recent[0]?.at).toBe('2026-11-07T10:00:01Z')
    expect(endpoint?.lastErrorCode).toBe('timeout')
  })

  it('smooths latency instead of storing every sample', () => {
    const store = new TelemetryStore()
    store.record(record({ latencyMs: 100 }))
    store.record(record({ latencyMs: 200 }))
    const endpoint = store.snapshot('key-1').endpoints[0]
    // EMA with alpha 0.2: 100 -> 120
    expect(endpoint?.latencyEwmaMs).toBe(120)
  })

  it('bounds the ring per endpoint', () => {
    const store = new TelemetryStore()
    for (let index = 0; index < RECORDS_PER_ENDPOINT + 15; index += 1) store.record(record())
    const endpoint = store.snapshot('key-1').endpoints[0]
    expect(endpoint?.recent).toHaveLength(RECORDS_PER_ENDPOINT)
    expect(endpoint?.total).toBe(RECORDS_PER_ENDPOINT + 15)
  })

  it('keeps endpoints independent and can reset one of them', () => {
    const store = new TelemetryStore()
    store.record(record({ endpointId: 'key-1' }))
    store.record(record({ endpointId: 'key-2', ok: false, code: 'auth_failed' }))
    expect(store.snapshot().endpoints.map((endpoint) => endpoint.endpointId)).toEqual(['key-1', 'key-2'])
    store.reset('key-2')
    expect(store.snapshot().endpoints.map((endpoint) => endpoint.endpointId)).toEqual(['key-1'])
  })

  it('does not count an invalid-input rejection as a key failure', () => {
    const store = new TelemetryStore()
    store.record(record({ ok: false, code: 'invalid_request' }))
    const endpoint = store.snapshot('key-1').endpoints[0]
    expect(endpoint?.total).toBe(1)
    expect(endpoint?.failed).toBe(0)
    expect(endpoint?.consecutiveFailures).toBe(0)
    expect(store.dailyCounters()).toMatchObject({ calls: 1, succeeded: 0, failed: 0 })
  })

  it('does not count a cancelled call as a key failure', () => {
    const store = new TelemetryStore()
    store.record(record({ ok: false, code: 'aborted' }))
    const endpoint = store.snapshot('key-1').endpoints[0]
    expect(endpoint?.total).toBe(1)
    expect(endpoint?.failed).toBe(0)
    expect(endpoint?.consecutiveFailures).toBe(0)
    expect(endpoint?.lastErrorCode).toBeUndefined()
  })

  it('reports a p95 once enough samples exist', () => {
    const store = new TelemetryStore()
    for (const latencyMs of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]) store.record(record({ latencyMs }))
    const endpoint = store.snapshot('key-1').endpoints[0]
    expect(endpoint?.latencyP95Ms).toBe(100)
    const few = new TelemetryStore()
    few.record(record())
    expect(few.snapshot('key-1').endpoints[0]?.latencyP95Ms).toBeUndefined()
  })

  it('keeps batch items out of the latency distribution', () => {
    const store = new TelemetryStore()
    for (const latencyMs of [10, 10, 10, 10, 10]) store.record(record({ latencyMs }))
    store.record(record({ latencyMs: 9_000, latencySource: 'operation' }))
    const endpoint = store.snapshot('key-1').endpoints[0]
    expect(endpoint?.latencyP95Ms).toBe(10)
  })

  it('sanitizes upstream-controlled identifiers', () => {
    const store = new TelemetryStore()
    store.record(record({ endpointId: 'a'.repeat(200), requestId: 'bad\u0000id' }))
    const endpoint = store.snapshot().endpoints[0]
    expect(endpoint?.endpointId.length).toBeLessThanOrEqual(64)
    expect(endpoint?.recent[0]?.requestId).toBe('bad?id')
  })

  it('bounds the number of tracked endpoints', () => {
    const store = new TelemetryStore()
    for (let index = 0; index < MAX_TRACKED_ENDPOINTS + 10; index += 1) {
      store.record(record({ endpointId: 'k' + String(index), at: new Date(Date.UTC(2026, 10, 7, 0, index)).toISOString() }))
    }
    expect(store.snapshot().endpoints.length).toBeLessThanOrEqual(MAX_TRACKED_ENDPOINTS)
  })

  it('carries no query text, URL or key material', () => {
    const store = new TelemetryStore()
    store.record(record({ requestId: 'req-1', resultCount: 3, attempts: 2, httpStatus: 200 }))
    const serialized = JSON.stringify(store.snapshot())
    expect(serialized).not.toContain('http://')
    expect(serialized).not.toContain('https://')
    expect(serialized).not.toContain('as_sk_')
    expect(serialized).not.toContain('query')
    expect(serialized).toContain('req-1')
  })
})
