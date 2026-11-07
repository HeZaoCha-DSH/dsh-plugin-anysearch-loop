/**
 * Unit: bootstrap assembly semantics (ARCH-3/ARCH-4).
 *
 * `test/unit/bootstrap.test.ts` covers the production `apply()` composition with a
 * stubbed native addon; this file pins the invariants the composition relies on:
 * the thin public surface, the refresh-before-signature ordering of the engine
 * holder, cleanup-once on registration failure, the v2 pool overlay, and the
 * awaitable telemetry flush.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as index from '../../src/index.js'
import type { Engine } from '../../src/engine.js'
import { SwappableEngine } from '../../src/engine-holder.js'
import { ObservableEngine } from '../../src/observable-engine.js'
import { POOL_DOCUMENT_VERSION } from '../../src/pool-schema.js'
import { PoolService } from '../../src/pool-service.js'
import { PoolStore } from '../../src/pool-store.js'
import { TelemetryPersister } from '../../src/telemetry-persister.js'
import { TelemetryStore, emptyDaily, utcDayKey } from '../../src/telemetry.js'
import { ANYSEARCH_SEARCH_TOOL_NAME } from '../../src/tools/search.js'
import { resolvedConfigFixture } from '../fixtures/config.js'
import { createContractHarness } from '../support/cordis.js'

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
  vi.restoreAllMocks()
})

function tempFile(name: string): string {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-assembly-'))
  return join(workspace, name)
}

const CALL = { requestId: 'req-1', signal: new AbortController().signal }

function fakeEngine(label: string): Engine & { flushes: number; shutdowns: number } {
  const double = {
    flushes: 0,
    shutdowns: 0,
    async search() {
      return {
        endpointId: label,
        results: [],
        metadata: { totalResults: 0, searchTimeMs: 0 },
        quota: {
          account: label,
          limit: 1,
          used: 0,
          estimatedRemaining: 1,
          confidence: 'estimated' as const,
          resetAt: '2026-11-08T00:00:00Z',
        },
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
    async flush() {
      double.flushes += 1
    },
    async shutdown() {
      double.shutdowns += 1
    },
  }
  return double as unknown as Engine & { flushes: number; shutdowns: number }
}

describe('bootstrap surface', () => {
  it('keeps index.ts a thin re-export module within the architecture budget', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'index.ts'), 'utf8')
    expect(source.split(/\r?\n/u).length).toBeLessThanOrEqual(120)
    expect(source).not.toContain('writeFileSync')
    expect(source).not.toContain('createNativeEngine')
  })

  it('preserves the documented public export surface', () => {
    expect(index.name).toBe('web-search-anysearch-loop')
    expect(index.inject).toEqual(['web', 'credentials', 'systemPrompt', 'tools'])
    for (const exportName of [
      'apply',
      'applyWithEngine',
      'describeReferences',
      'poolSettingsSignature',
      'readDailyCounters',
      'removeCredential',
      'withPoolSettings',
      'writeCredential',
      'Config',
      'resolveConfig',
      'toCoreConfig',
      'AnySearchError',
    ] as const) {
      expect(index[exportName], exportName).toBeDefined()
    }
  })
})

describe('pool-driven engine holder', () => {
  it('refreshes the pool before comparing the signature', async () => {
    const first = fakeEngine('a')
    const second = fakeEngine('b')
    let signature = 'one'
    const order: string[] = []
    const refresh = vi.fn(async () => {
      order.push('refresh')
      signature = 'two'
    })
    const build = vi.fn(async () => {
      order.push('build')
      return second
    })
    const engine = new SwappableEngine({
      initial: first,
      // The composition recorded the signature the initial engine was built from.
      initialSignature: 'one',
      refresh,
      signature: () => {
        order.push('signature')
        return signature
      },
      build,
    })
    const result = await engine.search({ query: 'q' }, CALL)
    expect(result.endpointId).toBe('b')
    expect(refresh).toHaveBeenCalledTimes(1)
    // No constructor probe: the refresh runs first, then the comparison.
    expect(order).toEqual(['refresh', 'signature', 'build'])
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('awaits an asynchronous refresh before it reads the signature', async () => {
    const first = fakeEngine('a')
    const order: string[] = []
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'same',
      refresh: async () => {
        order.push('refresh-start')
        await Promise.resolve()
        order.push('refresh-end')
      },
      signature: () => {
        order.push('signature')
        return 'same'
      },
      build: async () => fakeEngine('b'),
    })
    await engine.search({ query: 'q' }, CALL)
    expect(order).toEqual(['refresh-start', 'refresh-end', 'signature'])
  })

  it('reports a failing refresh without failing the search', async () => {
    const first = fakeEngine('a')
    const onRefreshError = vi.fn()
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'same',
      refresh: async () => {
        throw new Error('stat failed')
      },
      signature: () => 'same',
      build: async () => fakeEngine('b'),
      onRefreshError,
    })
    const result = await engine.search({ query: 'q' }, CALL)
    expect(result.endpointId).toBe('a')
    expect(onRefreshError).toHaveBeenCalledTimes(1)
  })

  it('reports a throwing signature and keeps serving the current engine', async () => {
    const first = fakeEngine('a')
    const onRefreshError = vi.fn()
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'same',
      signature: () => {
        throw new Error('bad settings document')
      },
      build: async () => fakeEngine('b'),
      onRefreshError,
    })
    // The constructor must not probe a settings document, so nothing failed yet.
    expect(onRefreshError).not.toHaveBeenCalled()
    const result = await engine.search({ query: 'q' }, CALL)
    expect(result.endpointId).toBe('a')
    expect(onRefreshError).toHaveBeenCalledTimes(1)
  })

  it('does not start a rebuild from the dispose flush path', async () => {
    const first = fakeEngine('a')
    let signature = 'one'
    const build = vi.fn(async () => fakeEngine('b'))
    const engine = new SwappableEngine({ initial: first, signature: () => signature, build })
    await engine.search({ query: 'q' }, CALL)
    signature = 'two'
    await engine.flush()
    expect(build).not.toHaveBeenCalled()
    expect(first.flushes).toBe(1)
    await engine.shutdown()
  })

  it('flushes and shuts the engine down exactly once when registration fails', async () => {
    const harness = await createContractHarness({ registerWebTools: false })
    const inner = fakeEngine('a')
    try {
      harness.tools.register({
        name: ANYSEARCH_SEARCH_TOOL_NAME,
        description: 'upstream stand-in',
        parameters: {},
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [] },
        async execute() {
          return {}
        },
      })
      expect(() => index.applyWithEngine(harness.ctx, resolvedConfigFixture(), inner)).toThrow(
        /already registered by another plugin/u,
      )
    } finally {
      // Cordis may also dispose the lifecycle effect while the fiber tears down;
      // the idempotent guard must keep cleanup to one flush and one shutdown.
      await harness.dispose()
    }
    await vi.waitFor(() => {
      expect(inner.flushes).toBe(1)
      expect(inner.shutdowns).toBe(1)
    })
  })
})

describe('pool resolution to engine configuration', () => {
  it('carries a saved pool row (baseURL, priority, quota) into withPoolSettings', async () => {
    const store = new PoolStore(tempFile('pool.json'))
    const resolved = resolvedConfigFixture()
    const poolService = new PoolService({
      store,
      composition: {
        strategy: resolved.pool.strategy,
        endpoints: resolved.endpoints.map((endpoint) => ({
          id: endpoint.id,
          apiKeyEnv: endpoint.apiKeyEnv,
          baseURL: endpoint.baseURL,
          account: endpoint.account,
          dailyQuota: endpoint.dailyQuota,
          priority: endpoint.priority,
          enabled: endpoint.enabled,
        })),
      },
    })
    expect(poolService.view()).toBeUndefined()
    await poolService.save({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'least-used',
      endpoints: [
        { id: 'k1', apiKeyEnv: 'KEY_1', baseURL: 'https://eu.example.com', priority: 4, dailyQuota: 250 },
      ],
    })
    const effective = index.withPoolSettings(poolService.view(), resolved)
    expect(effective.pool.strategy).toBe('least-used')
    expect(effective.endpoints).toEqual([
      {
        id: 'k1',
        baseURL: 'https://eu.example.com',
        apiKeyEnv: 'KEY_1',
        account: 'k1',
        dailyQuota: 250,
        priority: 4,
        weight: 1,
        requestsPerSecond: 10,
        enabled: true,
      },
    ])
    // Composition budgets are never overridden by the pool document.
    expect(effective.pool.maxAttempts).toBe(resolved.pool.maxAttempts)
    expect(effective.state).toEqual(resolved.state)
  })
})

describe('telemetry pipeline', () => {
  it('awaits the final counters when the engine flushes', async () => {
    const file = tempFile('telemetry.json')
    const telemetry = new TelemetryStore()
    const persister = new TelemetryPersister(file, () => telemetry.dailyCounters())
    const inner = fakeEngine('key-1')
    const engine = new ObservableEngine({
      inner,
      telemetry,
      onFlush: () => persister.flush(),
    })
    await engine.search({ query: 'q' }, CALL)
    await engine.flush()

    const persisted = JSON.parse(readFileSync(file, 'utf8')) as { day: string; calls: number }
    const expected = emptyDaily(utcDayKey())
    expect(persisted).toEqual({ ...expected, calls: 1, succeeded: 1 })
  })
})
