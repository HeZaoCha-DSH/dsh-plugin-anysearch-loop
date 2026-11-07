/**
 * Phase 2 HOST-01: core diagnostics, quota/batch contract additions and
 * render robustness.
 *
 * Covers the additive contract items approved for v0.3.0: native
 * `warnings()`/`coreVersion()`, `QuotaSnapshot.stateMode`, the
 * `no_eligible_endpoint` code, quota tool timeout/confidence rendering, batch
 * failure codes and malformed-URL rendering.
 */

import { describe, expect, it, vi } from 'vitest'
import { createCoreDiagnosticsReporter } from '../../src/bootstrap.js'
import { ANYSEARCH_ERROR_CODES, type Engine, type QuotaSnapshot } from '../../src/engine.js'
import { ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS } from '../../src/limits.js'
import { NativeEngineImpl, type NativeCore } from '../../src/native-engine.js'
import { ObservableEngine } from '../../src/observable-engine.js'
import { TelemetryStore } from '../../src/telemetry.js'
import {
  ANYSEARCH_BATCH_SEARCH_TOOL_NAME,
  executeBatchSearch,
  formatBatchSearchOutput,
  parseBatchSearchItems,
  registerBatchSearchTool,
} from '../../src/tools/batch.js'
import { formatAdvancedSearchOutput, type AdvancedSearchOutput } from '../../src/tools/search.js'
import {
  ANYSEARCH_QUOTA_TOOL_NAME,
  formatQuotaSnapshot,
  quotaConfidence,
  registerQuotaTool,
} from '../../src/tools/quota.js'
import { resolvedConfigFixture } from '../fixtures/config.js'
import { createFakeEngine } from '../support/fake-engine.js'
import { createContractHarness } from '../support/cordis.js'
import { invokeTool, renderToolContent, requireTool, validateToolOutput } from '../support/tools.js'

const CALL = { requestId: 'req-1', signal: new AbortController().signal }

/** Minimal canonical quota snapshot payload accepted by the native parser. */
function quotaSnapshotPayload(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    generatedAt: '2026-11-07T00:00:00Z',
    day: '2026-11-07',
    resetAt: '2026-11-08T00:00:00Z',
    accounts: [],
    endpoints: [],
    summary: {
      accounts: 0,
      endpoints: 0,
      totalLimit: 0,
      totalUsed: 0,
      totalEstimatedRemaining: 0,
      exhaustedAccounts: 0,
      healthyEndpoints: 0,
    },
    ...patch,
  }
}

function fakeCore(overrides: Partial<NativeCore> = {}): NativeCore {
  const base: NativeCore = {
    search: async () => '{}',
    extract: async () => '{}',
    listDomains: async () => '{}',
    getSubDomains: async () => '{}',
    batchSearch: async () => '{}',
    quotaSnapshot: async () => JSON.stringify(quotaSnapshotPayload()),
    cancel() {},
    async flush() {},
    async shutdown() {},
  }
  return { ...base, ...overrides }
}

function engineWith(core: NativeCore): NativeEngineImpl {
  return new NativeEngineImpl({ core, resolveCredentials: async () => ({}) })
}

describe('native core diagnostics', () => {
  it('sanitizes, dedupes and bounds warnings and exposes the core version', () => {
    const core = fakeCore({
      warnings: () => ['line1\nline2', 'x'.repeat(500), 'ok', 'line1\nline2'],
      coreVersion: () => '0.3.0',
    })
    const engine = engineWith(core)
    const warnings = engine.warnings()
    expect(warnings).toHaveLength(3)
    expect(warnings[0]).toBe('line1 line2')
    expect(warnings[1]).toHaveLength(200)
    expect(warnings[2]).toBe('ok')
    expect(engine.coreVersion()).toBe('0.3.0')
  })

  it('caps the warning list at 32 distinct entries', () => {
    const many = Array.from({ length: 40 }, (_value, index) => `warning-${index}`)
    const engine = engineWith(fakeCore({ warnings: () => many }))
    expect(engine.warnings()).toHaveLength(32)
  })

  it('treats absent or throwing diagnostics as empty', () => {
    const absent = engineWith(fakeCore())
    expect(absent.warnings()).toEqual([])
    expect(absent.coreVersion()).toBeUndefined()

    const throwing = engineWith(
      fakeCore({
        warnings: () => {
          throw new Error('boom')
        },
        coreVersion: () => {
          throw new Error('boom')
        },
      }),
    )
    expect(throwing.warnings()).toEqual([])
    expect(throwing.coreVersion()).toBeUndefined()
  })

  it('passes through stateMode and ignores unknown values', async () => {
    const memory = engineWith(
      fakeCore({ quotaSnapshot: async () => JSON.stringify(quotaSnapshotPayload({ stateMode: 'memory' })) }),
    )
    expect((await memory.quotaSnapshot({ probe: false }, CALL)).stateMode).toBe('memory')

    const unknown = engineWith(
      fakeCore({ quotaSnapshot: async () => JSON.stringify(quotaSnapshotPayload({ stateMode: 'disk' })) }),
    )
    expect((await unknown.quotaSnapshot({ probe: false }, CALL)).stateMode).toBeUndefined()
  })

  it('decodes the no_eligible_endpoint code from the native envelope', async () => {
    const engine = engineWith(
      fakeCore({
        search: async () => {
          throw new Error(
            JSON.stringify({ code: 'no_eligible_endpoint', message: 'no endpoint is eligible' }).replace(
              /^/u,
              'AnySearchError:no_eligible_endpoint:',
            ),
          )
        },
      }),
    )
    const error = (await engine.search({ query: 'q' }, CALL).catch((caught: unknown) => caught)) as {
      code?: string
    }
    expect(error.code).toBe('no_eligible_endpoint')
    expect(ANYSEARCH_ERROR_CODES).toContain('no_eligible_endpoint')
  })
})

describe('core diagnostics reporter', () => {
  it('logs each distinct warning once and the version once', () => {
    const info = vi.fn<(message: string) => void>()
    const warn = vi.fn<(message: string) => void>()
    const report = createCoreDiagnosticsReporter({ info, warn })
    const source = { coreVersion: () => '0.3.0', warnings: () => ['same', 'same', 'other'] }
    report(source)
    report(source)
    expect(info).toHaveBeenCalledTimes(1)
    expect(info).toHaveBeenCalledWith('anysearch core version: 0.3.0')
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      'anysearch core warning: same',
      'anysearch core warning: other',
    ])
  })

  it('caps distinct warnings and survives a throwing source', () => {
    const info = vi.fn<(message: string) => void>()
    const warn = vi.fn<(message: string) => void>()
    const report = createCoreDiagnosticsReporter({ info, warn })
    report({ warnings: () => Array.from({ length: 40 }, (_value, index) => `w-${index}`) })
    expect(warn).toHaveBeenCalledTimes(32)
    report({ warnings: () => ['ignored-after-cap'] })
    expect(warn).toHaveBeenCalledTimes(32)
    expect(() =>
      report({
        warnings: () => {
          throw new Error('boom')
        },
      }),
    ).not.toThrow()
    report(undefined)
  })

  it('skips an empty core version', () => {
    const info = vi.fn<(message: string) => void>()
    const report = createCoreDiagnosticsReporter({ info, warn: () => undefined })
    report({ coreVersion: () => '', warnings: () => [] })
    expect(info).not.toHaveBeenCalled()
  })
})

describe('quota tool Phase 2 contract', () => {
  it('renders a mixed-confidence first line when accounts disagree', () => {
    const snapshot = {
      generatedAt: '2026-11-07T00:00:00Z',
      day: '2026-11-07',
      resetAt: '2026-11-08T00:00:00Z',
      accounts: [
        {
          account: 'a',
          limit: 100,
          used: 10,
          estimatedRemaining: 90,
          confidence: 'estimated' as const,
          exhausted: false,
          resetAt: '2026-11-08T00:00:00Z',
        },
        {
          account: 'b',
          limit: 100,
          used: 100,
          estimatedRemaining: 0,
          confidence: 'authoritative' as const,
          exhausted: true,
          last402At: '2026-11-07T01:00:00Z',
          resetAt: '2026-11-08T00:00:00Z',
        },
      ],
      endpoints: [],
      summary: {
        accounts: 2,
        endpoints: 0,
        totalLimit: 200,
        totalUsed: 110,
        totalEstimatedRemaining: 90,
        exhaustedAccounts: 1,
        healthyEndpoints: 0,
      },
    } as QuotaSnapshot
    expect(quotaConfidence(snapshot)).toBe('mixed')
    const firstLine = formatQuotaSnapshot(snapshot).split('\n')[0] ?? ''
    expect(firstLine).toContain('mixed')
    expect(firstLine).not.toContain('estimated (local metering)')
  })

  it('renders a degraded memory ledger explicitly', () => {
    const snapshot = {
      ...(quotaSnapshotPayload({ stateMode: 'memory' }) as unknown as QuotaSnapshot),
      accounts: [],
      endpoints: [],
      summary: {
        accounts: 0,
        endpoints: 0,
        totalLimit: 0,
        totalUsed: 0,
        totalEstimatedRemaining: 0,
        exhaustedAccounts: 0,
        healthyEndpoints: 0,
      },
    } as QuotaSnapshot
    const text = formatQuotaSnapshot(snapshot)
    expect(text).toContain('Storage: memory (degraded)')
    expect(text).toContain('not persisted')
    expect(text).toContain('overstate')
  })

  it('marks the QPS line as derived from response headers and notes probe cost', () => {
    const snapshot = {
      generatedAt: '2026-11-07T00:00:00Z',
      day: '2026-11-07',
      resetAt: '2026-11-08T00:00:00Z',
      accounts: [],
      endpoints: [
        {
          id: 'k1',
          host: 'api.anysearch.com',
          account: 'k1',
          auth: 'credential',
          enabled: true,
          priority: 0,
          health: 'healthy',
          consecutiveFailures: 0,
          rateLimit: { limit: 10, remaining: 7, resetAt: '2026-11-07T00:01:00Z' },
        },
      ],
      summary: {
        accounts: 0,
        endpoints: 1,
        totalLimit: 0,
        totalUsed: 0,
        totalEstimatedRemaining: 0,
        exhaustedAccounts: 0,
        healthyEndpoints: 1,
      },
      probe: [{ endpointId: 'k1', recovered: true, message: 'ok', consumedQuota: true }],
    } as QuotaSnapshot
    const text = formatQuotaSnapshot(snapshot)
    expect(text).toContain('derived from the last X-Ratelimit-*')
    expect(text).toContain('A probe is a real search call')
    expect(text).not.toContain('authoritative live')
  })

  it('keeps the quota tool timeout at 60 s and inside the documented layering', () => {
    expect(ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS).toBe(60_000)
    const defaults = resolvedConfigFixture()
    expect(defaults.pool.operationBudgetMs).toBeLessThan(ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS)
    const maximum = resolvedConfigFixture({ pool: { operationBudgetMs: 59_000, requestTimeoutMs: 55_000 } })
    expect(maximum.pool.operationBudgetMs).toBeLessThan(ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS)
  })
})

describe('batch failure code and render robustness', () => {  it('carries the normalized failure code in the canonical output without rendering it', async () => {
    const engine = {
      async batchSearch() {
        return {
          items: [
            {
              index: 0,
              query: 'q',
              ok: false as const,
              error: { code: 'no_eligible_endpoint' as const, message: 'no endpoint is eligible' },
            },
          ],
          summary: { total: 1, succeeded: 0, failed: 1 },
        }
      },
    } as unknown as Parameters<typeof executeBatchSearch>[0]
    const parsed = parseBatchSearchItems([{ query: 'q' }])
    const output = await executeBatchSearch(engine, parsed, CALL, 12_000)
    const failure = output.items[0]
    expect(failure?.ok).toBe(false)
    if (failure?.ok === false) {
      expect(failure.error.code).toBe('no_eligible_endpoint')
      const text = formatBatchSearchOutput({ items: [{ query: 'q' }] }, output, 12_000)
      expect(text).not.toContain('no_eligible_endpoint')
      expect(text).toContain('Failed: no endpoint is eligible')
    }
  })

  it('renders malformed source URLs without throwing', () => {
    const searchOutput = {
      results: [{ title: '', url: 'http://[invalid' }],
      metadata: { totalResults: 1, searchTimeMs: 1 },
      renderedContentTruncated: false,
    } satisfies AdvancedSearchOutput
    const searchText = formatAdvancedSearchOutput(searchOutput, false, 1_000)
    expect(searchText).toContain('Untitled source')
    expect(searchText).not.toContain('[Untitled source](http://[invalid)')

    const batchOutput = {
      items: [
        {
          index: 0,
          query: 'q',
          ok: true as const,
          results: [{ title: '', url: 'http://[invalid' }],
          metadata: { totalResults: 1, searchTimeMs: 1 },
        },
      ],
      summary: { total: 1, succeeded: 1, failed: 0 },
      renderedContentTruncated: false,
    }
    const batchText = formatBatchSearchOutput({ items: [{ query: 'q' }] }, batchOutput, 1_000)
    expect(batchText).toContain('Untitled source')
    expect(batchText).not.toContain('[Untitled source](http://[invalid)')
  })
})

describe('tool output schemas accept the Phase 2 additive fields', () => {
  it('validates a quota snapshot carrying stateMode memory', async () => {
    const harness = await createContractHarness({ registerWebTools: false })
    try {
      const snapshot = {
        generatedAt: '2026-11-07T00:00:00Z',
        day: '2026-11-07',
        resetAt: '2026-11-08T00:00:00Z',
        accounts: [],
        endpoints: [],
        summary: {
          accounts: 0,
          endpoints: 0,
          totalLimit: 0,
          totalUsed: 0,
          totalEstimatedRemaining: 0,
          exhaustedAccounts: 0,
          healthyEndpoints: 0,
        },
        stateMode: 'memory' as const,
      } satisfies QuotaSnapshot
      const engine = createFakeEngine({ quotaSnapshot: async () => snapshot })
      registerQuotaTool(harness.ctx, engine)
      const definition = requireTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME)
      const value = (await invokeTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME, {})) as QuotaSnapshot
      expect(validateToolOutput(definition, value)).toEqual([])
      expect(renderToolContent(definition, {}, value)).toContain('Storage: memory (degraded)')
    } finally {
      await harness.dispose()
    }
  })

  it('validates a batch failure carrying a code', async () => {
    const harness = await createContractHarness({ registerWebTools: false })
    try {
      const engine = createFakeEngine({
        batchSearch: async () => ({
          items: [
            {
              index: 0,
              query: 'q',
              ok: false as const,
              error: { code: 'no_eligible_endpoint' as const, message: 'no endpoint is eligible' },
            },
          ],
          summary: { total: 1, succeeded: 0, failed: 1 },
        }),
      })
      registerBatchSearchTool(harness.ctx, engine, 12_000)
      const definition = requireTool(harness.tools, ANYSEARCH_BATCH_SEARCH_TOOL_NAME)
      const value = await invokeTool(harness.tools, ANYSEARCH_BATCH_SEARCH_TOOL_NAME, { items: [{ query: 'q' }] })
      expect(validateToolOutput(definition, value)).toEqual([])
      const output = value as { items: Array<{ ok: boolean; error?: { code?: string } }> }
      expect(output.items[0]?.error?.code).toBe('no_eligible_endpoint')
    } finally {
      await harness.dispose()
    }
  })
})

describe('observable engine quota diagnostics hook', () => {
  it('calls onQuotaSnapshot after the snapshot settles, even on failure', async () => {
    const hook = vi.fn()
    const snapshot = quotaSnapshotPayload() as unknown as QuotaSnapshot
    const inner = { quotaSnapshot: async () => snapshot } as unknown as Engine
    const engine = new ObservableEngine({ inner, telemetry: new TelemetryStore(), onQuotaSnapshot: hook })
    await engine.quotaSnapshot({ probe: false }, CALL)
    expect(hook).toHaveBeenCalledTimes(1)

    const failing = new ObservableEngine({
      inner: {
        quotaSnapshot: async () => {
          throw new Error('boom')
        },
      } as unknown as Engine,
      telemetry: new TelemetryStore(),
      onQuotaSnapshot: hook,
    })
    await expect(failing.quotaSnapshot({ probe: false }, CALL)).rejects.toThrow('boom')
    expect(hook).toHaveBeenCalledTimes(2)
  })
})