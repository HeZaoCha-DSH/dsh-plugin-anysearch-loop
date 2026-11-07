/**
 * Soak harness (strict budgets, Phase 2 / v0.3.0).
 *
 * Runs a mixed workload against the mock server for a bounded duration and
 * enforces the documented budgets with **zero tolerance**:
 *
 *   - 0 failures (any operation that throws fails the run);
 *   - 15 s and 1 h runs must both hold 0 failures;
 *   - RSS growth: <= 105 B/op for runs with >= 100k operations; short runs use
 *     the absolute 10 MiB budget (allocator/JIT warm-up dominates otherwise);
 *   - p95 latency is recorded as an observation.
 *
 * Never calls the public AnySearch API. Disabled by default: set
 * ANYSEARCH_SOAK=1 to run. Duration comes from ANYSEARCH_SOAK_SECONDS
 * (default 60; the 1 h acceptance soak sets 3600).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMockServer, type MockServer } from '../../tools/mock-anysearch/server.mjs'
import { loadNativeEngine } from '../../src/native.js'
import { resolvedConfigFixture } from '../fixtures/config.js'
import { nativeArtifactStatus } from '../support/native.js'

const nativeStatus = nativeArtifactStatus()
const soakEnabled = process.env['ANYSEARCH_SOAK'] === '1'
const durationSeconds = Number(process.env['ANYSEARCH_SOAK_SECONDS'] ?? '60')

/** Documented soak budgets (docs/TEST-PLAN.md §8): zero failures. */
const BUDGETS = {
  failures: 0,
  /** 10 MiB per 100k operations (~= 105 B/op). */
  bytesPerOp: 105,
  absoluteRssBytes: 10 * 1024 * 1024,
  /** Per-op budget is only statistically meaningful above this count. */
  perOpMinimumOperations: 100_000,
} as const

const skipReason = !nativeStatus.available
  ? nativeStatus.skipMessage
  : !soakEnabled
    ? 'SKIPPED: set ANYSEARCH_SOAK=1 (and ANYSEARCH_SOAK_SECONDS) to run the soak harness'
    : undefined

describe.skipIf(skipReason !== undefined)('soak harness (strict budgets)', () => {
  let server: MockServer

  beforeAll(async () => {
    // No per-request retention: a full record is ~2.8KB, so recording would make
    // the test process dominate the RSS behaviour this soak measures.
    server = await createMockServer({ recordRequests: false })
  })

  afterAll(async () => {
    await server.close()
  })

  it('sustains a mixed workload with 0 failures and the documented memory budget', async () => {
    // Fixed steady-state scenario: error paths have their own suites and a soak
    // asserts that the steady path never fails.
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
    const sorted = [...latencies].sort((left, right) => left - right)
    const p95 = sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0
    const bytesPerOp = operations === 0 ? 0 : Math.round(rssGrowth / operations)

    process.stdout.write(
      'soak: seconds=' +
        String(durationSeconds) +
        ' ops=' +
        String(operations) +
        ' failures=' +
        String(failures) +
        ' warmupOps=' +
        String(warmupOps) +
        ' p95=' +
        p95.toFixed(2) +
        'ms' +
        ' rssGrowth=' +
        String(Math.round(rssGrowth / 1024)) +
        'KiB (' +
        String(bytesPerOp) +
        ' B/op observation; per-op budget 105 B/op applies at >=100k ops, ' +
        'short runs assert the absolute 10MiB budget; gc=' +
        gcState +
        ', mock recording=off)\n',
    )

    expect(operations).toBeGreaterThan(0)
    // Strict: a soak run must not lose a single operation.
    expect(failures).toBe(BUDGETS.failures)
    if (operations >= BUDGETS.perOpMinimumOperations) {
      expect(bytesPerOp).toBeLessThanOrEqual(BUDGETS.bytesPerOp)
    }
    // Short runs use the absolute budget: allocator/JIT warm-up dominates them.
    expect(rssGrowth).toBeLessThan(BUDGETS.absoluteRssBytes)

    await engine.flush()
    await engine.shutdown()
  }, (durationSeconds + 120) * 1000)
})
