/**
 * Soak harness (skeleton).
 *
 * Runs a mixed workload against the mock server for a bounded duration and
 * records failure rate, latency drift and RSS growth. Never calls the public
 * AnySearch API.
 *
 * Disabled by default: set ANYSEARCH_SOAK=1 to run. Duration comes from
 * ANYSEARCH_SOAK_SECONDS (default 60; the 1h acceptance soak sets 3600).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMockServer, type MockServer } from '../../tools/mock-anysearch/server.mjs'
import { loadNativeEngine } from '../../src/native.js'
import { resolvedConfigFixture } from '../fixtures/config.js'
import { nativeArtifactStatus } from '../support/native.js'

const nativeStatus = nativeArtifactStatus()
const soakEnabled = process.env['ANYSEARCH_SOAK'] === '1'
const durationSeconds = Number(process.env['ANYSEARCH_SOAK_SECONDS'] ?? '60')
const maxFailureRate = 0.05
const rssGrowthBudgetBytes = 10 * 1024 * 1024

const skipReason = !nativeStatus.available
  ? nativeStatus.skipMessage
  : !soakEnabled
    ? 'SKIPPED: set ANYSEARCH_SOAK=1 (and ANYSEARCH_SOAK_SECONDS) to run the soak harness'
    : undefined

describe.skipIf(skipReason !== undefined)('soak harness', () => {
  let server: MockServer

  beforeAll(async () => {
    // No per-request retention: a full record is ~2.8KB, so recording would make
    // the test process dominate the RSS behaviour this soak measures.
    server = await createMockServer({ recordRequests: false })
  })

  afterAll(async () => {
    await server.close()
  })

  it('sustains a mixed workload without failures, leaks or hangs', async () => {
    // Wide-open rate-limit headers keep the soak about stability rather than
    // about QPS-window refills; error paths have their own suites.
    server.setScenario('success-open')
    const engine = loadNativeEngine(
      resolvedConfigFixture({
        baseURL: server.url,
        pool: { maxAttempts: 2, requestTimeoutMs: 2000, operationBudgetMs: 8000, retryBaseDelayMs: 10, retryMaxDelayMs: 100 },
        recovery: { mode: 'off' },
        // The local ledger is real: a soak exceeds one day's default quota.
        quota: { persist: false, defaultDailyLimit: 1_000_000 },
      }),
    )

    const gc = (globalThis as { gc?: () => void }).gc
    const gcState = typeof gc === 'function' ? 'available' : 'unavailable'

    /** Run one mixed-workload operation; returns whether it failed. */
    async function runOne(index: number): Promise<boolean> {
      const kind = index % 5
      try {
        if (kind === 0) await engine.search({ query: 'soak search' }, { requestId: 'req_soak_search_' + String(index) })
        else if (kind === 1) await engine.extract({ url: 'https://example.com/alpha' }, { requestId: 'req_soak_extract_' + String(index) })
        else if (kind === 2) await engine.listDomains({ requestId: 'req_soak_domains_' + String(index) })
        else if (kind === 3) await engine.getSubDomains(['web'], { requestId: 'req_soak_sub_' + String(index) })
        else await engine.quotaSnapshot({}, { requestId: 'req_soak_quota_' + String(index) })
        return false
      } catch {
        return true
      }
    }

    // Warm-up before sampling: JIT and allocator warm-up dominate the first few
    // thousand operations, and measuring through them would report harness
    // warm-up as plugin growth (see also test/soak/measure-rss.mjs).
    const warmupEnd = Date.now() + Math.min(2000, durationSeconds * 250)
    let warmupOps = 0
    while (Date.now() < warmupEnd) {
      await runOne(warmupOps)
      warmupOps += 1
    }
    if (typeof gc === 'function') {
      gc()
      gc()
    }
    const deadline = Date.now() + durationSeconds * 1000
    const rssBefore = process.memoryUsage().rss
    let operations = 0
    let failures = 0
    // Bounded latency sample: the harness must not become the memory trend.
    const latencies: number[] = []
    const maxLatencySamples = 20_000

    while (Date.now() < deadline) {
      const started = performance.now()
      if (await runOne(operations)) failures += 1
      if (latencies.length < maxLatencySamples) latencies.push(performance.now() - started)
      operations += 1
    }

    if (typeof gc === 'function') {
      gc()
      gc()
    }
    const rssGrowth = process.memoryUsage().rss - rssBefore
    const failureRate = operations === 0 ? 0 : failures / operations
    const sorted = [...latencies].sort((left, right) => left - right)
    const p95 = sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0

    const bytesPerOp = operations === 0 ? 0 : Math.round(rssGrowth / operations)
    process.stdout.write(
      'soak: seconds=' + String(durationSeconds) +
        ' ops=' + String(operations) +
        ' failures=' + String(failures) +
        ' failureRate=' + (failureRate * 100).toFixed(2) + '%' +
        ' warmupOps=' + String(warmupOps) +
        ' p95=' + p95.toFixed(2) + 'ms' +
        ' rssGrowth=' + String(Math.round(rssGrowth / 1024)) + 'KiB' +
        ' (' + String(bytesPerOp) + ' B/op; budget 10MiB per 100k ops ~= 105 B/op; gc=' + gcState +
        ', mock recording=off)\n',
    )

    expect(operations).toBeGreaterThan(0)
    expect(failureRate).toBeLessThanOrEqual(maxFailureRate)
    // The budget is 10 MiB per 100k ops (~105 B/op), not a fixed absolute cap:
    // a 1-hour run legitimately executes millions of operations. Compare both
    // the per-op rate and a duration-scaled absolute allowance.
    const bytesPerOpBudget = Math.floor(rssGrowthBudgetBytes / 100_000)
    const scaledRssBudget = Math.max(rssGrowthBudgetBytes, operations * bytesPerOpBudget)
    // Per-op growth is only statistically meaningful for a large sample; short
    // runs are dominated by allocator/JIT warm-up and use the absolute budget.
    if (operations >= 100_000) {
      expect(bytesPerOp).toBeLessThanOrEqual(bytesPerOpBudget)
    }
    expect(rssGrowth).toBeLessThan(scaledRssBudget)

    await engine.flush()
    await engine.shutdown()
  }, (durationSeconds + 120) * 1000)
})
