/**
 * Unit: swappable engine holder.
 *
 * The key-pool settings surface can change the endpoint list while the plugin is
 * loaded. Providers and tools keep one stable Engine reference, so this holder is
 * what makes a rebuilt native core visible without re-registering tools.
 */

import { describe, expect, it, vi } from 'vitest'
import { AnySearchError, type Engine, type SearchResult } from '../../src/engine.js'
import {
  DEFAULT_DRAIN_TIMEOUT_MS,
  DEGRADED_RETRY_MS,
  MAX_TARGET_RESOLVE_ATTEMPTS,
  SwappableEngine,
  type EngineLogSink,
} from '../../src/engine-holder.js'
import type { LogEventInput } from '../../src/observability/log.js'
import { createObservabilityLog } from '../../src/observability/log.js'

const CALL = { requestId: 'test', signal: new AbortController().signal }

/** Wait for a predicate, yielding microtasks (no real timers needed). */
async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await Promise.resolve()
  }
  throw new Error('condition was not reached')
}

/** Minimal engine double that records calls and shutdowns. */
function fakeEngine(label: string): Engine & { calls: number; shutdowns: number } {
  const double = {
    calls: 0,
    shutdowns: 0,
    async search() { double.calls += 1; return { endpointId: label, results: [], metadata: { totalResults: 0, searchTimeMs: 0 }, quota: { account: label, limit: 1, used: 0, estimatedRemaining: 1, confidence: 'estimated' as const, resetAt: '2026-11-08T00:00:00Z' } } },
    async extract() { throw new Error('unused') },
    async listDomains() { throw new Error('unused') },
    async getSubDomains() { throw new Error('unused') },
    async batchSearch() { throw new Error('unused') },
    async quotaSnapshot() { throw new Error('unused') },
    cancel() {},
    async flush() {},
    async shutdown() { double.shutdowns += 1 },
  }
  return double as unknown as Engine & { calls: number; shutdowns: number }
}

function resultOf(endpointId: string): SearchResult {
  return {
    endpointId,
    results: [],
    metadata: { totalResults: 0, searchTimeMs: 0 },
    quota: {
      account: endpointId,
      limit: 1,
      used: 0,
      estimatedRemaining: 1,
      confidence: 'estimated',
      resetAt: '2026-11-08T00:00:00Z',
    },
  }
}

/** Engine double whose search stays pending until the test settles it. */
function pendingEngine(label: string): Engine & {
  pending: Array<{ resolve: (value: SearchResult) => void; reject: (error: Error) => void }>
  shutdowns: number
  cancels: string[]
} {
  const pending: Array<{ resolve: (value: SearchResult) => void; reject: (error: Error) => void }> = []
  const double = {
    pending,
    shutdowns: 0,
    cancels: [] as string[],
    async search() {
      return new Promise<SearchResult>((resolve, reject) => {
        pending.push({ resolve, reject })
      })
    },
    async extract() { throw new Error('unused') },
    async listDomains() { throw new Error('unused') },
    async getSubDomains() { throw new Error('unused') },
    async batchSearch() { throw new Error('unused') },
    async quotaSnapshot() { throw new Error('unused') },
    cancel(requestId: string) { double.cancels.push(requestId) },
    async flush() {},
    async shutdown() {
      double.shutdowns += 1
      // Mirrors the native core: shutdown cancels accepted requests.
      for (const entry of pending.splice(0)) {
        entry.reject(new AnySearchError(`call aborted by engine shutdown (${label})`, { code: 'aborted' }))
      }
    },
  }
  return double as unknown as Engine & typeof double
}


describe('SwappableEngine', () => {
  it('delegates to the initial engine while the signature is stable', async () => {
    const first = fakeEngine('a')
    const build = vi.fn(async () => fakeEngine('b'))
    const engine = new SwappableEngine({ initial: first, signature: () => 'same', build })
    const result = await engine.search({ query: 'q' }, CALL)
    expect(result.endpointId).toBe('a')
    expect(build).not.toHaveBeenCalled()
  })

  it('rebuilds once after a settings change and shuts the previous engine down', async () => {
    const first = fakeEngine('a')
    const second = fakeEngine('b')
    let signature = 'one'
    const build = vi.fn(async () => second)
    const engine = new SwappableEngine({ initial: first, signature: () => signature, build })
    await engine.search({ query: 'q' }, CALL)
    signature = 'two'
    const result = await engine.search({ query: 'q' }, CALL)
    expect(result.endpointId).toBe('b')
    expect(build).toHaveBeenCalledTimes(1)
    expect(first.shutdowns).toBe(1)
    await engine.search({ query: 'q' }, CALL)
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('serializes concurrent calls into one rebuild', async () => {
    const first = fakeEngine('a')
    let signature = 'one'
    let resolveBuild: (value: Engine) => void = () => undefined
    const second = fakeEngine('b')
    const build = vi.fn(() => new Promise<Engine>((resolve) => { resolveBuild = resolve }))
    const engine = new SwappableEngine({ initial: first, initialSignature: 'one', signature: () => signature, build })
    signature = 'two'
    const calls = Promise.all([
      engine.search({ query: 'q' }, CALL),
      engine.search({ query: 'q' }, CALL),
    ])
    // The swap releases the old engine before it starts building.
    await new Promise((resolve) => setImmediate(resolve))
    resolveBuild(second)
    const results = await calls
    expect(build).toHaveBeenCalledTimes(1)
    expect(results.map((entry) => entry.endpointId)).toEqual(['b', 'b'])
  })

  it('degrades after a rebuild failure with no fallback and retries on the next change', async () => {
    const first = fakeEngine('a')
    const second = fakeEngine('b')
    let signature = 'one'
    const build = vi.fn(async (): Promise<Engine> => {
      throw new Error('bad settings')
    })
    const engine = new SwappableEngine({ initial: first, initialSignature: 'one', signature: () => signature, build })
    signature = 'broken'
    await expect(engine.search({ query: 'q' }, CALL)).rejects.toThrow(/unavailable after a settings change/u)
    // The released engine is never served again, and the failure stays visible.
    await expect(engine.search({ query: 'q' }, CALL)).rejects.toThrow(/unavailable after a settings change/u)
    expect(build).toHaveBeenCalledTimes(1)
    // A later settings change retries the rebuild and recovers.
    build.mockImplementation(async () => second)
    signature = 'fixed'
    const result = await engine.search({ query: 'q' }, CALL)
    expect(result.endpointId).toBe('b')
  })

  it('degrades when both the replacement and the fallback rebuild fail', async () => {
    const first = fakeEngine('a')
    const onSwapError = vi.fn()
    let signature = 'one'
    let buildSucceeds = false
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'one',
      signature: () => signature,
      build: async () => {
        if (!buildSucceeds) throw new Error('bad pool')
        return fakeEngine('recovered')
      },
      rebuildPrevious: async () => {
        throw new Error('fallback also bad')
      },
      onSwapError,
    })
    signature = 'two'
    await expect(engine.search({ query: 'q' }, CALL)).rejects.toBeInstanceOf(AnySearchError)
    expect(onSwapError).toHaveBeenCalledTimes(1)
    expect(first.shutdowns).toBe(1)
    // Retry after the settings change: the failed configuration is not sticky.
    buildSucceeds = true
    signature = 'three'
    await expect(engine.search({ query: 'q' }, CALL)).resolves.toMatchObject({ endpointId: 'recovered' })
  })

  it('drains in-flight operations before releasing the previous engine on swap', async () => {
    const first = pendingEngine('a')
    const second = fakeEngine('b')
    const events: string[] = []
    const originalShutdown = first.shutdown.bind(first)
    first.shutdown = async () => {
      events.push('shutdown')
      await originalShutdown()
    }
    let signature = 'one'
    const build = vi.fn(async () => {
      events.push('build')
      return second
    })
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'one',
      signature: () => signature,
      build,
      drainTimeoutMs: 1_000,
    })
    const inFlight = engine.search({ query: 'slow' }, { ...CALL, requestId: 'slow-1' })
    await until(() => first.pending.length === 1)
    signature = 'two'
    const afterSwap = engine.search({ query: 'fast' }, { ...CALL, requestId: 'fast-1' })
    // The swap is draining: nothing may be shut down or rebuilt yet.
    await new Promise((resolve) => setImmediate(resolve))
    expect(events).toEqual([])
    first.pending[0]?.resolve(resultOf('a'))
    await expect(inFlight).resolves.toMatchObject({ endpointId: 'a' })
    await expect(afterSwap).resolves.toMatchObject({ endpointId: 'b' })
    expect(events).toEqual(['shutdown', 'build'])
  })

  it('bounds a stuck drain, cancels through shutdown, and still swaps', async () => {
    const first = pendingEngine('a')
    const second = fakeEngine('b')
    const onSwapError = vi.fn()
    let signature = 'one'
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'one',
      signature: () => signature,
      build: async () => second,
      drainTimeoutMs: 20,
      onSwapError,
    })
    const inFlight = engine.search({ query: 'stuck' }, { ...CALL, requestId: 'stuck-1' })
    await until(() => first.pending.length === 1)
    signature = 'two'
    const afterSwap = engine.search({ query: 'next' }, { ...CALL, requestId: 'next-1' })
    await expect(afterSwap).resolves.toMatchObject({ endpointId: 'b' })
    await expect(inFlight).rejects.toMatchObject({ code: 'aborted' })
    expect(onSwapError).toHaveBeenCalledTimes(1)
    const reported = onSwapError.mock.calls[0]?.[0]
    expect(reported instanceof Error ? reported.message : String(reported)).toContain('timed out')
    expect(first.shutdowns).toBe(1)
  })

  it('stops accepting new calls while shutdown drains in-flight work', async () => {
    const first = pendingEngine('a')
    const engine = new SwappableEngine({
      initial: first,
      signature: () => undefined,
      build: async () => fakeEngine('b'),
      drainTimeoutMs: 1_000,
    })
    const inFlight = engine.search({ query: 'slow' }, { ...CALL, requestId: 'slow-1' })
    await until(() => first.pending.length === 1)
    const shuttingDown = engine.shutdown()
    await expect(engine.search({ query: 'late' }, CALL)).rejects.toThrow(/stopping/u)
    first.pending[0]?.resolve(resultOf('a'))
    await expect(inFlight).resolves.toMatchObject({ endpointId: 'a' })
    await shuttingDown
    expect(first.shutdowns).toBe(1)
  })

  it('routes cancel() to the engine that accepted the request', async () => {
    const first = pendingEngine('a')
    const second = fakeEngine('b')
    let signature = 'one'
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'one',
      signature: () => signature,
      build: async () => second,
      drainTimeoutMs: 1_000,
    })
    const inFlight = engine.search({ query: 'slow' }, { ...CALL, requestId: 'routed-1' })
    await until(() => first.pending.length === 1)
    signature = 'two'
    const afterSwap = engine.search({ query: 'next' }, { ...CALL, requestId: 'next-1' })
    engine.cancel('routed-1')
    expect(first.cancels).toEqual(['routed-1'])
    first.pending[0]?.resolve(resultOf('a'))
    await expect(inFlight).resolves.toMatchObject({ endpointId: 'a' })
    await expect(afterSwap).resolves.toMatchObject({ endpointId: 'b' })
    // The registration is cleaned up: a later cancel falls through to current.
    engine.cancel('routed-1')
    expect(first.cancels).toEqual(['routed-1'])
  })

  it('retries a degraded rebuild after the retry window elapses', async () => {
    vi.useFakeTimers()
    try {
      const first = fakeEngine('a')
      const second = fakeEngine('b')
      let signature = 'one'
      let failing = true
      const engine = new SwappableEngine({
        initial: first,
        initialSignature: 'one',
        signature: () => signature,
        build: async () => {
          if (failing) throw new Error('transient native failure')
          return second
        },
        drainTimeoutMs: 0,
      })
      signature = 'broken'
      await expect(engine.search({ query: 'q' }, CALL)).rejects.toThrow(/unavailable after a settings change/u)
      failing = false
      vi.setSystemTime(Date.now() + DEGRADED_RETRY_MS + 1)
      await expect(engine.search({ query: 'q' }, CALL)).resolves.toMatchObject({ endpointId: 'b' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-resolves when a swap starts between ready() and the in-flight registration', async () => {
    // Both calls pass `ready()` in the same microtask turn; the second one detects
    // the settings change and starts the swap before the first continuation
    // registers as in flight. Without the re-resolution loop the first call would
    // run on the engine that the swap is releasing.
    const first = fakeEngine('a')
    const second = fakeEngine('b')
    let probes = 0
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'one',
      signature: () => {
        probes += 1
        return probes === 1 ? 'one' : 'two'
      },
      build: async () => second,
    })
    const results = await Promise.all([
      engine.search({ query: 'a' }, { ...CALL, requestId: 'a' }),
      engine.search({ query: 'b' }, { ...CALL, requestId: 'b' }),
    ])
    expect(results.map((entry) => entry.endpointId).sort()).toEqual(['b', 'b'])
    expect(first.shutdowns).toBe(1)
  })

  it('exposes a bounded default drain budget', () => {
    expect(DEFAULT_DRAIN_TIMEOUT_MS).toBeGreaterThan(0)
    expect(DEFAULT_DRAIN_TIMEOUT_MS).toBeLessThanOrEqual(5_000)
  })

  it('never rebuilds without a settings surface', async () => {
    const first = fakeEngine('a')
    const build = vi.fn(async () => fakeEngine('b'))
    const engine = new SwappableEngine({ initial: first, signature: () => undefined, build })
    await engine.search({ query: 'q' }, CALL)
    await engine.search({ query: 'q' }, CALL)
    expect(build).not.toHaveBeenCalled()
  })

  it('releases the previous engine before building the replacement', async () => {
    // The native core holds the state-file lock until it is dropped, so this order
    // is a correctness requirement: building first made the replacement fall back
    // to a memory-only ledger.
    const events: string[] = []
    const first = fakeEngine('a')
    const originalShutdown = first.shutdown.bind(first)
    first.shutdown = async () => {
      events.push('shutdown')
      await originalShutdown()
    }
    let signature = 'one'
    const second = fakeEngine('b')
    const build = vi.fn(async () => {
      events.push('build')
      return second
    })
    const engine = new SwappableEngine({ initial: first, signature: () => signature, build })
    await engine.search({ query: 'q' }, CALL)
    signature = 'two'
    await engine.search({ query: 'q' }, CALL)
    expect(events).toEqual(['shutdown', 'build'])
  })

  it('falls back to the previous configuration when the new one cannot start', async () => {
    const first = fakeEngine('a')
    const fallback = fakeEngine('a2')
    let signature = 'one'
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'one',
      signature: () => signature,
      build: async () => {
        throw new Error('bad pool')
      },
      rebuildPrevious: async () => fallback,
    })
    signature = 'two'
    const result = await engine.search({ query: 'q' }, CALL)
    expect(result.endpointId).toBe('a2')
    expect(first.shutdowns).toBe(1)
  })

  it('delegates every engine operation and exposes the endpoint-count hint', async () => {
    const delegate = fakeEngine('a')
    const calls: string[] = []
    const counting = {
      ...delegate,
      async extract() { calls.push('extract'); return { endpointId: 'a', url: 'https://example.com', title: '', content: '', quota: delegate.search } },
      async listDomains() { calls.push('listDomains'); return { endpointId: 'a', domains: [] } },
      async getSubDomains() { calls.push('getSubDomains'); return { endpointId: 'a', domains: [] } },
      async batchSearch() { calls.push('batchSearch'); return { items: [], summary: { total: 0, succeeded: 0, failed: 0 }, renderedContentTruncated: false } },
      async quotaSnapshot() { calls.push('quotaSnapshot'); return { generatedAt: '', day: '', resetAt: '', accounts: [], endpoints: [], summary: { accounts: 0, endpoints: 0, totalLimit: 0, totalUsed: 0, totalEstimatedRemaining: 0, exhaustedAccounts: 0, healthyEndpoints: 0 } } },
      cancel() { calls.push('cancel') },
      endpointCount: 3,
    } as unknown as Engine
    const engine = new SwappableEngine({ initial: counting, signature: () => undefined, build: async () => counting })
    await engine.extract({ url: 'https://example.com' }, CALL)
    await engine.listDomains(CALL)
    await engine.getSubDomains([], CALL)
    await engine.batchSearch([], CALL)
    await engine.quotaSnapshot({ probe: false }, CALL)
    engine.cancel('id')
    expect(calls).toEqual(['extract', 'listDomains', 'getSubDomains', 'batchSearch', 'quotaSnapshot', 'cancel'])
    expect(engine.endpointCount).toBe(3)
  })

  it('forwards flush and shutdown through the holder', async () => {
    const first = fakeEngine('a')
    const engine = new SwappableEngine({ initial: first, signature: () => undefined, build: async () => fakeEngine('b') })
    await engine.flush()
    await engine.shutdown()
    expect(first.shutdowns).toBe(1)
  })
})

/** Structured sink that records every holder event. */
function recordingLog(): EngineLogSink & { events: LogEventInput[] } {
  const events: LogEventInput[] = []
  return {
    events,
    emit(event: LogEventInput): boolean {
      events.push(event)
      return true
    },
  }
}

describe('D6 residual: bounded target resolution', () => {
  it('refuses a call after the retry bound instead of spinning on a stuck swap', async () => {
    const first = fakeEngine('a')
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'one',
      signature: () => 'two',
      build: async () => fakeEngine('b'),
    })
    const foreign = fakeEngine('foreign')
    // Simulate a holder whose swaps keep completing between ready() and the
    // in-flight registration: ready() returns a stale engine every time.
    ;(engine as unknown as { ready: () => Promise<Engine> }).ready = async () => foreign
    ;(engine as unknown as { swapping: Promise<void> | undefined }).swapping = Promise.resolve()
    await expect(engine.search({ query: 'q' }, CALL)).rejects.toThrow(/rebuilding too frequently/u)
  })

  it('exposes the documented attempt bound', () => {
    expect(MAX_TARGET_RESOLVE_ATTEMPTS).toBe(3)
  })
})

describe('D6 residual: structured holder events', () => {
  it('reports a bounded swap-drain timeout as engine_swap_timeout', async () => {
    const first = pendingEngine('a')
    const log = recordingLog()
    let signature = 'one'
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'one',
      signature: () => signature,
      build: async () => fakeEngine('b'),
      drainTimeoutMs: 10,
      log,
    })
    const inFlight = engine.search({ query: 'stuck' }, { ...CALL, requestId: 'stuck-1' })
    await until(() => first.pending.length === 1)
    signature = 'two'
    await expect(engine.search({ query: 'next' }, { ...CALL, requestId: 'next-1' })).resolves.toMatchObject({
      endpointId: 'b',
    })
    await expect(inFlight).rejects.toBeInstanceOf(AnySearchError)
    expect(log.events).toContainEqual({ event: 'engine_swap_timeout', durationMs: 10 })
  })

  it('reports entering degraded and the retry on the next signature change', async () => {
    const first = fakeEngine('a')
    const log = recordingLog()
    let signature = 'one'
    let buildSucceeds = false
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'one',
      signature: () => signature,
      build: async () => {
        if (!buildSucceeds) throw new Error('bad pool')
        return fakeEngine('recovered')
      },
      rebuildPrevious: async () => {
        throw new Error('fallback also bad')
      },
      log,
    })
    signature = 'two'
    await expect(engine.search({ query: 'q' }, CALL)).rejects.toThrow(/unavailable after a settings change/u)
    expect(log.events).toContainEqual({ event: 'engine_degraded', code: 'internal' })
    buildSucceeds = true
    signature = 'three'
    await expect(engine.search({ query: 'q' }, CALL)).resolves.toMatchObject({ endpointId: 'recovered' })
    expect(log.events).toContainEqual({ event: 'engine_degraded_retry' })
  })

  it('reports a refresh/signature probe failure with a stable code and keeps serving', async () => {
    const first = fakeEngine('a')
    const log = recordingLog()
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'one',
      signature: () => {
        throw new Error('bad settings document')
      },
      build: async () => fakeEngine('b'),
      log,
    })
    await expect(engine.search({ query: 'q' }, CALL)).resolves.toMatchObject({ endpointId: 'a' })
    expect(log.events).toContainEqual({ event: 'engine_refresh_failed', code: 'internal' })
  })

  it('never lets a throwing log sink change the operation outcome', async () => {
    const first = fakeEngine('a')
    const engine = new SwappableEngine({
      initial: first,
      signature: () => undefined,
      build: async () => fakeEngine('b'),
      log: {
        emit: (): boolean => {
          throw new Error('sink down')
        },
      },
    })
    await expect(engine.search({ query: 'q' }, CALL)).resolves.toMatchObject({ endpointId: 'a' })
  })

  it('routes holder events through the real throttled logger as whitelisted fields', async () => {
    const lines: string[] = []
    const log = createObservabilityLog(
      {
        info: (message: string): void => {
          lines.push(`info ${message}`)
        },
        warn: (message: string): void => {
          lines.push(`warn ${message}`)
        },
        debug: (message: string): void => {
          lines.push(`debug ${message}`)
        },
      },
      { level: 'warn', now: () => 0 },
    )
    const first = fakeEngine('a')
    const engine = new SwappableEngine({
      initial: first,
      initialSignature: 'one',
      signature: () => 'two',
      build: async () => {
        throw new Error('bad pool')
      },
      rebuildPrevious: async () => {
        throw new Error('fallback also bad')
      },
      log,
    })
    await expect(engine.search({ query: 'q' }, CALL)).rejects.toThrow(/unavailable after a settings change/u)
    expect(lines).toContain('warn event=engine_degraded code=internal')
    expect(lines.every((line) => !line.includes('\n'))).toBe(true)
    expect(log.stats().size).toBe(1)
  })
})
