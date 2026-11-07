/**
 * Performance harness (strict budgets, Phase 2 / v0.3.0).
 *
 * Measures the TypeScript-visible budgets from docs/TEST-PLAN.md with the real
 * native core against the mock server, at their **documented** values (no
 * tolerance multipliers, no retry masking):
 *
 *   - `quotaSnapshot` round trip: p95 < 1 ms;
 *   - search transport overhead vs a bare fetch of the same mock endpoint:
 *     instrumented / bare-HTTP median ratio < 1.10 (i.e. < 10% overhead);
 *   - heap growth after a forced GC: < 10 MB (100k operations in full mode,
 *     5k in the short mode). RSS is logged as an observation only: it retains
 *     V8/allocator arenas and is not a leak signal.
 *
 * Every operation runs against the fixed `success-open` scenario (no scenario
 * switching, no capacity retries): the harness measures the steady-state path
 * only. Error paths have their own suites.
 *
 * Disabled by default: set ANYSEARCH_PERF=1 to run. Set ANYSEARCH_PERF_FULL=1
 * for the 100k-operation sample.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMockServer, type MockServer } from '../../tools/mock-anysearch/server.mjs'
import { loadNativeEngine } from '../../src/native.js'
import { resolvedConfigFixture } from '../fixtures/config.js'
import { nativeArtifactStatus } from '../support/native.js'

const nativeStatus = nativeArtifactStatus()
const perfEnabled = process.env['ANYSEARCH_PERF'] === '1'
const full = process.env['ANYSEARCH_PERF_FULL'] === '1'

/** Documented budgets from docs/TEST-PLAN.md §8 (strict, no multiplier). */
const BUDGETS = {
  quotaSnapshotP95Ms: 1,
  searchOverheadRatio: 1.1,
  heapGrowthBytes: 10 * 1024 * 1024,
  operations: full ? 100_000 : 5_000,
  warmupOperations: full ? 10_000 : 200,
} as const

/** Nearest-rank percentile over a sorted copy. */
function percentile(samples: readonly number[], fraction: number): number {
  if (samples.length === 0) return Number.NaN
  const sorted = [...samples].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[index] ?? Number.NaN
}

/**
 * Run the garbage collector when the process exposes it.
 *
 * Exact heap samples need node --expose-gc (for example
 * node --expose-gc ./node_modules/vitest/vitest.mjs run test/perf); without it
 * the measurement is reported as gc=unavailable.
 */
function collectGarbage(): string {
  const gc = (globalThis as { gc?: () => void }).gc
  if (typeof gc !== 'function') return 'unavailable'
  gc()
  gc()
  return 'collected'
}

/** Time one async operation in milliseconds. */
async function timeMs(operation: () => Promise<unknown>): Promise<number> {
  const started = performance.now()
  await operation()
  return performance.now() - started
}

const skipReason = !nativeStatus.available
  ? nativeStatus.skipMessage
  : !perfEnabled
    ? 'SKIPPED: set ANYSEARCH_PERF=1 to run the performance harness'
    : undefined

describe.skipIf(skipReason !== undefined)('performance harness (strict budgets)', () => {
  let server: MockServer

  beforeAll(async () => {
    // No per-request retention: a full record is ~2.8KB, which would make the
    // test process (not the core) dominate the heap measurement.
    server = await createMockServer({ recordRequests: false })
    // Fixed steady-state scenario: wide-open rate-limit headers, so this measures
    // transport/N-API overhead rather than waiting for a QPS window.
    server.setScenario('success-open')
  })

  afterAll(async () => {
    await server.close()
  })

  it('keeps quotaSnapshot p95 inside the documented 1 ms budget', async () => {
    const engine = loadNativeEngine(resolvedConfigFixture({ baseURL: server.url }))
    await engine.search({ query: 'warmup' }, { requestId: 'req_perf_warmup' })
    const samples: number[] = []
    for (let index = 0; index < 200; index += 1) {
      samples.push(await timeMs(() => engine.quotaSnapshot({}, { requestId: 'req_perf_snap_' + String(index) })))
    }
    const p95 = percentile(samples, 0.95)
    process.stdout.write(
      'perf: quotaSnapshot p95=' + p95.toFixed(3) + 'ms (budget ' + String(BUDGETS.quotaSnapshotP95Ms) + 'ms)\n',
    )
    expect(Number.isFinite(p95)).toBe(true)
    // Strict documented budget: no ×5 tolerance.
    expect(p95).toBeLessThan(BUDGETS.quotaSnapshotP95Ms)
  })

  it('keeps search overhead below the documented 10% (ratio < 1.10)', async () => {
    const engine = loadNativeEngine(resolvedConfigFixture({ baseURL: server.url }))
    const baseline: number[] = []
    const instrumented: number[] = []
    for (let index = 0; index < 40; index += 1) {
      baseline.push(
        await timeMs(async () => {
          const response = await fetch(server.url + '/v1/search', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: 'baseline' }),
          })
          await response.text()
        }),
      )
      instrumented.push(
        await timeMs(() => engine.search({ query: 'baseline' }, { requestId: 'req_perf_search_' + String(index) })),
      )
    }
    const baselineMedian = percentile(baseline, 0.5)
    const instrumentedMedian = percentile(instrumented, 0.5)
    const ratio = instrumentedMedian / baselineMedian
    process.stdout.write(
      'perf: search median=' +
        instrumentedMedian.toFixed(3) +
        'ms bareHTTP=' +
        baselineMedian.toFixed(3) +
        'ms ratio=' +
        ratio.toFixed(3) +
        '\n',
    )
    expect(Number.isFinite(ratio)).toBe(true)
    // Strict documented budget: ratio < 1.10, no ×4 tolerance.
    expect(ratio).toBeLessThan(BUDGETS.searchOverheadRatio)
  })

  it('keeps 100k (full) / 5k (short) heap growth inside the 10 MB budget', async () => {
    // The local ledger is real: give it headroom so this measures memory, not quota.
    const engine = loadNativeEngine(
      resolvedConfigFixture({ baseURL: server.url, quota: { defaultDailyLimit: 1_000_000, persist: false } }),
    )
    for (let index = 0; index < BUDGETS.warmupOperations; index += 1) {
      await engine.search({ query: 'warm' }, { requestId: 'req_perf_warm_' + String(index) })
    }
    const gcState = collectGarbage()
    const memoryBefore = process.memoryUsage()
    const heapBefore = memoryBefore.heapUsed
    const rssBefore = memoryBefore.rss
    // No capacity retries: a transient internal error is a harness failure, not
    // something to hide. The fixed success-open scenario keeps the pool eligible.
    for (let index = 0; index < BUDGETS.operations; index += 1) {
      await engine.search({ query: 'rss ' + String(index % 100) }, { requestId: 'req_perf_rss_' + String(index) })
    }
    collectGarbage()
    const memoryAfter = process.memoryUsage()
    const heapGrowth = memoryAfter.heapUsed - heapBefore
    const rssGrowth = memoryAfter.rss - rssBefore
    process.stdout.write(
      'perf: operations=' +
        String(BUDGETS.operations) +
        ' heap growth=' +
        String(Math.round(heapGrowth / 1024)) +
        'KiB (budget ' +
        String(Math.round(BUDGETS.heapGrowthBytes / 1024)) +
        'KiB), rss observation=' +
        String(Math.round(rssGrowth / 1024)) +
        'KiB (not asserted; V8/allocator retention), gc=' +
        gcState +
        ', mock recording=off\n',
    )
    // Heap after a forced GC is the leak signal; RSS is an observation only.
    expect(heapGrowth).toBeLessThan(BUDGETS.heapGrowthBytes)
  }, 600_000)
})
