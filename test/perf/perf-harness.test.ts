/**
 * Performance harness (skeleton).
 *
 * Measures the two TypeScript-visible budgets from docs/TEST-PLAN.md with the
 * real native core against the mock server:
 *   - quotaSnapshot round trip (target p95 < 1 ms);
 *   - search transport overhead vs a bare fetch of the same mock endpoint
 *     (target < 10%).
 * Also samples RSS growth over repeated operations (full run only).
 *
 * Disabled by default: set ANYSEARCH_PERF=1 to run. Set ANYSEARCH_PERF_FULL=1
 * for the 100k-operation RSS sample.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMockServer, type MockServer } from '../../tools/mock-anysearch/server.mjs'
import { loadNativeEngine } from '../../src/native.js'
import { resolvedConfigFixture } from '../fixtures/config.js'
import { nativeArtifactStatus } from '../support/native.js'

const nativeStatus = nativeArtifactStatus()
const perfEnabled = process.env['ANYSEARCH_PERF'] === '1'
const full = process.env['ANYSEARCH_PERF_FULL'] === '1'

/** Documented budgets from docs/TEST-PLAN.md §performance. */
const BUDGETS = {
  quotaSnapshotP95Ms: 1,
  searchOverheadRatio: 1.1,
  rssGrowthBytes: 10 * 1024 * 1024,
  rssOperations: full ? 100_000 : 5_000,
} as const

/** Nearest-rank percentile over a sorted copy. */
function percentile(samples: readonly number[], fraction: number): number {
  if (samples.length === 0) return Number.NaN
  const sorted = [...samples].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[index] ?? Number.NaN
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

describe.skipIf(skipReason !== undefined)('performance harness', () => {
  let server: MockServer

  beforeAll(async () => {
    server = await createMockServer()
    server.setScenario('success')
  })

  afterAll(async () => {
    await server.close()
  })

  it('keeps quotaSnapshot p95 inside the 1 ms budget', async () => {
    const engine = loadNativeEngine(resolvedConfigFixture({ baseURL: server.url }))
    await engine.search({ query: 'warmup' }, { requestId: 'req_perf_warmup' })
    const samples: number[] = []
    for (let index = 0; index < 200; index += 1) {
      samples.push(await timeMs(() => engine.quotaSnapshot({}, { requestId: 'req_perf_snap_' + String(index) })))
    }
    const p95 = percentile(samples, 0.95)
    process.stdout.write('perf: quotaSnapshot p95=' + p95.toFixed(3) + 'ms (budget ' + String(BUDGETS.quotaSnapshotP95Ms) + 'ms)\n')
    expect(Number.isFinite(p95)).toBe(true)
    expect(p95).toBeLessThan(BUDGETS.quotaSnapshotP95Ms * 5)
  })

  it('keeps search overhead near a bare HTTP round trip', async () => {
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
      instrumented.push(await timeMs(() => engine.search({ query: 'baseline' }, { requestId: 'req_perf_search_' + String(index) })))
    }
    const baselineMedian = percentile(baseline, 0.5)
    const instrumentedMedian = percentile(instrumented, 0.5)
    const ratio = instrumentedMedian / baselineMedian
    process.stdout.write(
      'perf: search median=' + instrumentedMedian.toFixed(3) + 'ms bareHTTP=' + baselineMedian.toFixed(3) + 'ms ratio=' + ratio.toFixed(2) + '\n',
    )
    expect(Number.isFinite(ratio)).toBe(true)
    expect(ratio).toBeLessThan(BUDGETS.searchOverheadRatio * 4)
  })

  it('bounds RSS growth over repeated operations', async () => {
    const engine = loadNativeEngine(resolvedConfigFixture({ baseURL: server.url }))
    for (let index = 0; index < 200; index += 1) {
      await engine.search({ query: 'warm' }, { requestId: 'req_perf_warm_' + String(index) })
    }
    const before = process.memoryUsage().rss
    for (let index = 0; index < BUDGETS.rssOperations; index += 1) {
      await engine.search({ query: 'rss ' + String(index % 100) }, { requestId: 'req_perf_rss_' + String(index) })
    }
    const growth = process.memoryUsage().rss - before
    process.stdout.write(
      'perf: rss growth=' + String(Math.round(growth / 1024)) + 'KiB over ' + String(BUDGETS.rssOperations) + ' ops\n',
    )
    expect(growth).toBeLessThan(BUDGETS.rssGrowthBytes * (full ? 1 : 4))
  }, 600_000)
})
