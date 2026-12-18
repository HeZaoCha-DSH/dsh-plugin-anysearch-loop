/**
 * Contract: the plugin's DSH-facing surface.
 *
 * Mounts the real registration path (applyWithEngine) into a real Cordis context
 * with real ToolRuntime and WebRuntime, and asserts:
 * - the frozen module surface (name, inject, Config);
 * - provider registration and execution through ctx.web, including web_search
 *   and web_fetch end to end;
 * - conflict detection against @anysearch/anysearch-dsh;
 * - dispose/HMR cleanup with no duplicate registrations and native lifecycle
 *   calls;
 * - the interval recovery timer is an owned effect.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import { createFakeEngine, type FakeEngine } from '../support/fake-engine.js'
import { createContractHarness, type ContractHarness } from '../support/cordis.js'
import { invokeTool, renderToolContent, requireTool } from '../support/tools.js'
import { AnySearchError } from '../../src/engine.js'
import { apply, applyWithEngine, Config, inject, name as pluginName } from '../../src/index.js'
import type { ApplyWithEngineOptions } from '../../src/index.js'
import { resolvedConfigFixture, type ConfigFixtureOptions } from '../fixtures/config.js'
import { ANYSEARCH_SEARCH_TOOL_NAME } from '../../src/tools/search.js'
import { ANYSEARCH_QUOTA_TOOL_NAME } from '../../src/tools/quota.js'

/** A mounted plugin instance under test. */
interface Mounted {
  readonly harness: ContractHarness
  readonly engine: FakeEngine
  readonly fiber: Fiber
}

interface MountOptions {
  readonly registerWebTools?: boolean
  readonly config?: ConfigFixtureOptions
  readonly engine?: FakeEngine
  readonly applyOptions?: ApplyWithEngineOptions
  readonly searchProvider?: string | undefined
  readonly fetchProvider?: string | undefined
}

/** Mount the plugin registration path against a fresh harness. */
async function mount(options: MountOptions = {}): Promise<Mounted> {
  const harness = await createContractHarness({
    registerWebTools: options.registerWebTools ?? true,
    searchProvider: options.searchProvider ?? 'anysearch',
    fetchProvider: options.fetchProvider ?? 'anysearch',
  })
  const engine = options.engine ?? createFakeEngine()
  const resolved = resolvedConfigFixture(options.config ?? {})
  const plugin = {
    name: pluginName,
    inject,
    apply(ctx: Context): void {
      applyWithEngine(ctx, resolved, engine, options.applyOptions ?? {})
    },
  }
  const fiber = await harness.loadPlugin(plugin)
  return { harness, engine, fiber }
}

let active: Mounted | undefined

afterEach(async () => {
  if (active !== undefined) {
    await active.fiber.dispose()
    await active.harness.dispose()
    active = undefined
  }
})

describe('frozen module surface', () => {
  it('exports the documented plugin identity', () => {
    expect(pluginName).toBe('web-search-anysearch-loop')
    expect(inject).toEqual(['web', 'credentials', 'systemPrompt', 'tools'])
    expect(Config).toBeDefined()
    expect(typeof Config).toBe('function')
  })

  it('fails loudly at load on invalid config before touching the native addon', async () => {
    const harness = await createContractHarness({ registerWebTools: false })
    try {
      expect(() =>
        apply(harness.ctx, { pool: { requestTimeoutMs: 20_000, operationBudgetMs: 20_000 } }),
      ).toThrow(/operationBudgetMs/u)
    } finally {
      await harness.dispose()
    }
  })
})

describe('provider registration and selection', () => {
  it('serves ctx.web.search through the registered search provider', async () => {
    active = await mount()
    const result = await active.harness.web.search({ query: 'alpha', maxResults: 5 })
    expect(result.sources).toHaveLength(2)
    expect(result.sources[0]?.url).toBe('https://example.com/alpha')
    expect(result.truncated).toBe(false)
    const call = active.engine.lastCall('search')
    expect(call?.request).toMatchObject({ query: 'alpha', maxResults: 5 })
    expect(call?.context?.requestId.length).toBeGreaterThan(0)
  })

  it('serves ctx.web.fetch through the registered fetch provider', async () => {
    active = await mount()
    const result = await active.harness.web.fetch({ url: 'https://example.com/alpha' })
    expect(result.statusCode).toBe(200)
    expect(result.url).toBe('https://example.com/alpha')
    expect(result.body.kind).toBe('text')
    if (result.body.kind === 'text') expect(result.body.content.length).toBeGreaterThan(0)
    expect(active.engine.lastCall('extract')?.request).toEqual({ url: 'https://example.com/alpha' })
  })

  it('registers under the configured provider ids', async () => {
    active = await mount({
      searchProvider: 'anysearch-loop',
      fetchProvider: 'anysearch-loop',
      config: { top: { providerId: 'anysearch-loop', fetchProviderId: 'anysearch-loop' } },
    })
    const search = await active.harness.web.search({ query: 'custom id' })
    expect(search.sources.length).toBeGreaterThan(0)
    const fetch = await active.harness.web.fetch({ url: 'https://example.com/alpha' })
    expect(fetch.statusCode).toBe(200)
  })

  it('maps search cancellation to WEB_ABORTED', async () => {
    const engine = createFakeEngine({
      search: async () => {
        throw new AnySearchError('search aborted', { code: 'aborted' })
      },
    })
    active = await mount({ engine })
    const error = (await active.harness.web.search({ query: 'cancel' }).catch((caught: unknown) => caught)) as {
      code?: string
    }
    expect(error.code).toBe('WEB_ABORTED')
  })

  it('maps fetch timeouts to WEB_FETCH_TIMEOUT', async () => {
    const engine = createFakeEngine({
      extract: async () => {
        throw new AnySearchError('extract timed out', { code: 'timeout' })
      },
    })
    active = await mount({ engine })
    const error = (await active.harness.web.fetch({ url: 'https://example.com/slow' }).catch((caught: unknown) => caught)) as {
      code?: string
    }
    expect(error.code).toBe('WEB_FETCH_TIMEOUT')
  })

  it('maps other fetch failures to WEB_PROVIDER_ERROR', async () => {
    const engine = createFakeEngine({
      extract: async () => {
        throw new AnySearchError('blocked', { code: 'invalid_request' })
      },
    })
    active = await mount({ engine })
    const error = (await active.harness.web.fetch({ url: 'https://example.com/bad' }).catch((caught: unknown) => caught)) as {
      code?: string
    }
    expect(error.code).toBe('WEB_PROVIDER_ERROR')
  })
})

describe('model-facing web tools', () => {
  it('runs web_search end to end through ctx.web', async () => {
    active = await mount()
    const definition = requireTool(active.harness.tools, 'web_search')
    const value = (await invokeTool(active.harness.tools, 'web_search', { queries: ['alpha', 'beta'] })) as {
      sources: { url: string }[]
      truncated: boolean
    }
    expect(value.sources.length).toBeGreaterThan(0)
    expect(active.engine.callsOf('search')).toHaveLength(2)
    const text = renderToolContent(definition, { queries: ['alpha', 'beta'] }, value)
    expect(text).toContain('https://example.com/alpha')
  })

  it('runs web_fetch end to end through ctx.web', async () => {
    active = await mount()
    const value = (await invokeTool(active.harness.tools, 'web_fetch', { url: 'https://example.com/alpha' })) as {
      body: { kind: string; content: string }
    }
    expect(value.body.kind).toBe('text')
    expect(active.engine.callsOf('extract')).toHaveLength(1)
  })

  it('surfaces provider failures as structured tool errors', async () => {
    const engine = createFakeEngine({
      search: async () => {
        throw new AnySearchError('upstream exploded', { code: 'upstream_error' })
      },
    })
    active = await mount({ engine })
    const error = (await invokeTool(active.harness.tools, 'web_search', { queries: ['x'] }).catch(
      (caught: unknown) => caught,
    )) as { code?: string; message?: string }
    expect(String(error.code ?? '')).toBe('WEB_PROVIDER_ERROR')
  })

  it('keeps AnySearch available while the web_fetch fallback waits for Agents', async () => {
    const harness = await createContractHarness({ registerWebTools: false, fetchProvider: 'anysearch' })
    const ctx = harness.ctx.isolate('agents')
    try {
      applyWithEngine(ctx, resolvedConfigFixture({}), createFakeEngine())
      expect(harness.toolNames()).toContain(ANYSEARCH_SEARCH_TOOL_NAME)
      expect(harness.tools.get('web_fetch')).toBeUndefined()

      const removeAgents = ctx.provide('agents', harness.ctx.get('agents'))
      await vi.waitFor(() => expect(harness.toolNames()).toContain('web_fetch'))
      await removeAgents()
      expect(harness.tools.get('web_fetch')).toBeUndefined()
      expect(harness.toolNames()).toContain(ANYSEARCH_SEARCH_TOOL_NAME)
    } finally {
      await harness.dispose()
    }
  })

  it('registers the web_fetch fallback only when the host has none', async () => {
    active = await mount({ registerWebTools: false })
    expect(active.harness.toolNames()).toContain('web_fetch')
    const value = (await invokeTool(active.harness.tools, 'web_fetch', { url: 'https://example.com/alpha' })) as {
      body: { kind: string }
    }
    expect(value.body.kind).toBe('text')
    await active.fiber.dispose()
    await active.harness.dispose()
    active = undefined

    active = await mount({ registerWebTools: true })
    const occurrences = active.harness.toolNames().filter((toolName) => toolName === 'web_fetch')
    expect(occurrences).toHaveLength(1)
  })
})

describe('conflict detection', () => {
  it('rejects a duplicate provider registration with an actionable migration error', async () => {
    active = await mount()
    const resolved = resolvedConfigFixture({})
    const engine = createFakeEngine()
    const second = {
      name: pluginName,
      inject,
      apply(ctx: Context): void {
        applyWithEngine(ctx, resolved, engine)
      },
    }
    await expect(active.harness.loadPlugin(second)).rejects.toThrow(/disable-anysearch\.patch\.yml/u)
  })

  it('rejects a duplicate owned tool name with an actionable migration error', async () => {
    const harness = await createContractHarness({ registerWebTools: false })
    try {
      harness.ctx.tools.register({
        name: ANYSEARCH_SEARCH_TOOL_NAME,
        description: 'upstream stand-in',
        parameters: {},
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [] },
        async execute() {
          return {}
        },
      })
      const resolved = resolvedConfigFixture({})
      const plugin = {
        name: pluginName,
        inject,
        apply(ctx: Context): void {
          applyWithEngine(ctx, resolved, createFakeEngine())
        },
      }
      await expect(harness.loadPlugin(plugin)).rejects.toThrow(/already registered by another plugin/u)
    } finally {
      await harness.dispose()
    }
  })
})

describe('lifecycle', () => {
  it('honors applyWithEngine registration switches', async () => {
    active = await mount({
      registerWebTools: false,
      applyOptions: { registerFetchFallback: false, intervalTimer: false },
    })
    expect(active.harness.ctx.tools.get('web_fetch')).toBeUndefined()
    await active.fiber.dispose()
  })

  it('swallows flush/shutdown failures during dispose', async () => {
    const engine = createFakeEngine()
    engine.flush = async () => {
      throw new AnySearchError('flush failed', { code: 'internal' })
    }
    engine.shutdown = async () => {
      throw new AnySearchError('shutdown failed', { code: 'internal' })
    }
    active = await mount({ engine })
    await expect(active.fiber.dispose()).resolves.toBeUndefined()
  })

  it('removes every registration and flushes the engine on dispose', async () => {
    active = await mount()
    const { harness, engine, fiber } = active
    expect(harness.toolNames()).toContain(ANYSEARCH_SEARCH_TOOL_NAME)
    expect(harness.toolNames()).toContain(ANYSEARCH_QUOTA_TOOL_NAME)

    await fiber.dispose()
    expect(harness.toolNames()).not.toContain(ANYSEARCH_SEARCH_TOOL_NAME)
    expect(harness.toolNames()).not.toContain(ANYSEARCH_QUOTA_TOOL_NAME)
    await expect(harness.web.search({ query: 'after dispose' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_CONFIGURED_MISSING',
    })
    expect(engine.flushCount).toBe(1)
    expect(engine.shutdownCount).toBe(1)
    active = undefined
    await harness.dispose()
  })

  it('survives 20 HMR reloads without duplicate registrations', async () => {
    const harness = await createContractHarness({ registerWebTools: true })
    const engine = createFakeEngine()
    const resolved = resolvedConfigFixture({})
    const plugin = {
      name: pluginName,
      inject,
      apply(ctx: Context): void {
        applyWithEngine(ctx, resolved, engine)
      },
    }
    try {
      let fiber = await harness.loadPlugin(plugin)
      for (let cycle = 0; cycle < 20; cycle += 1) {
        await fiber.dispose()
        fiber = await harness.loadPlugin(plugin)
        expect(harness.toolNames().filter((toolName) => toolName === ANYSEARCH_SEARCH_TOOL_NAME)).toHaveLength(1)
        expect(harness.toolNames().filter((toolName) => toolName === ANYSEARCH_QUOTA_TOOL_NAME)).toHaveLength(1)
      }
      const search = await harness.web.search({ query: 'after hmr' })
      expect(search.sources.length).toBeGreaterThan(0)
      expect(engine.flushCount).toBe(20)
      expect(engine.shutdownCount).toBe(20)
      await fiber.dispose()
    } finally {
      await harness.dispose()
    }
  })

  it('runs the interval recovery probe as an owned effect', async () => {
    vi.useFakeTimers()
    try {
      const engine = createFakeEngine()
      const harness = await createContractHarness({ registerWebTools: false })
      const resolved = resolvedConfigFixture({ recovery: { mode: 'interval', intervalMs: 60_000 } })
      const plugin = {
        name: pluginName,
        inject,
        apply(ctx: Context): void {
          applyWithEngine(ctx, resolved, engine)
        },
      }
      const fiber = await harness.loadPlugin(plugin)
      expect(engine.callsOf('quotaSnapshot')).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(60_000)
      // The same timer wheel also drives the failure watchdog (a local snapshot
      // read every 30 s), so count the interval probe by its `probe: true`
      // request instead of assuming the timer produces exactly one snapshot.
      const probes = engine
        .callsOf('quotaSnapshot')
        .filter((call) => (call as { request: { probe?: boolean } }).request.probe === true)
      expect(probes).toHaveLength(1)
      expect(probes[0]?.request).toMatchObject({ probe: true })

      await fiber.dispose()
      const afterDispose = engine.callsOf('quotaSnapshot').length
      await vi.advanceTimersByTimeAsync(120_000)
      expect(engine.callsOf('quotaSnapshot')).toHaveLength(afterDispose)
      await harness.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not start a timer when recovery is off', async () => {
    vi.useFakeTimers()
    try {
      const engine = createFakeEngine()
      const harness = await createContractHarness({ registerWebTools: false })
      const resolved = resolvedConfigFixture({ recovery: { mode: 'off', intervalMs: 60_000 } })
      const fiber = await harness.loadPlugin({
        name: pluginName,
        inject,
        apply(ctx: Context): void {
          applyWithEngine(ctx, resolved, engine)
        },
      })
      await vi.advanceTimersByTimeAsync(180_000)
      expect(engine.callsOf('quotaSnapshot')).toHaveLength(0)
      await fiber.dispose()
      await harness.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
