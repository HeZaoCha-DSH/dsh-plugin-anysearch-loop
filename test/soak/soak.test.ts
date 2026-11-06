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
    server = await createMockServer()
  })

  afterAll(async () => {
    await server.close()
  })

  it('sustains a mixed workload without failures, leaks or hangs', async () => {
    server.setScenario('success')
    const engine = loadNativeEngine(
      resolvedConfigFixture({
        baseURL: server.url,
        pool: { maxAttempts: 2, requestTimeoutMs: 2000, operationBudgetMs: 8000, retryBaseDelayMs: 10, retryMaxDelayMs: 100 },
        recovery: { mode: 'off' },
      }),
    )

    const deadline = Date.now() + durationSeconds * 1000
    const rssBefore = process.memoryUsage().rss
    let operations = 0
    let failures = 0
    const latencies: number[] = []

    while (Date.now() < deadline) {
      const kind = operations % 5
      const started = performance.now()
      try {
        if (kind === 0) await engine.search({ query: 'soak search' }, { requestId: 'req_soak_search_' + String(operations) })
        else if (kind === 1) await engine.extract({ url: 'https://example.com/alpha' }, { requestId: 'req_soak_extract_' + String(operations) })
        else if (kind === 2) await engine.listDomains({ requestId: 'req_soak_domains_' + String(operations) })
        else if (kind === 3) await engine.getSubDomains(['web'], { requestId: 'req_soak_sub_' + String(operations) })
        else await engine.quotaSnapshot({}, { requestId: 'req_soak_quota_' + String(operations) })
      } catch {
        failures += 1
      }
      latencies.push(performance.now() - started)
      operations += 1
    }

    const rssGrowth = process.memoryUsage().rss - rssBefore
    const failureRate = operations === 0 ? 0 : failures / operations
    const sorted = [...latencies].sort((left, right) => left - right)
    const p95 = sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0

    process.stdout.write(
      'soak: seconds=' + String(durationSeconds) +
        ' ops=' + String(operations) +
        ' failures=' + String(failures) +
        ' failureRate=' + (failureRate * 100).toFixed(2) + '%' +
        ' p95=' + p95.toFixed(2) + 'ms' +
        ' rssGrowth=' + String(Math.round(rssGrowth / 1024)) + 'KiB\n',
    )

    expect(operations).toBeGreaterThan(0)
    expect(failureRate).toBeLessThanOrEqual(maxFailureRate)
    expect(rssGrowth).toBeLessThan(rssGrowthBudgetBytes)

    await engine.flush()
    await engine.shutdown()
  }, (durationSeconds + 120) * 1000)
})
