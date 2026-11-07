/**
 * Unit: swappable engine holder.
 *
 * The key-pool settings surface can change the endpoint list while the plugin is
 * loaded. Providers and tools keep one stable Engine reference, so this holder is
 * what makes a rebuilt native core visible without re-registering tools.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Engine } from '../../src/engine.js'
import { SwappableEngine } from '../../src/engine-holder.js'

const CALL = { requestId: 'test', signal: new AbortController().signal }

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
    const engine = new SwappableEngine({ initial: first, signature: () => signature, build })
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

  it('keeps the working engine when a rebuild fails and retries on the next change', async () => {
    const first = fakeEngine('a')
    let signature = 'one'
    const build = vi.fn(async () => { throw new Error('bad settings') })
    const engine = new SwappableEngine({ initial: first, signature: () => signature, build })
    signature = 'broken'
    const result = await engine.search({ query: 'q' }, CALL)
    expect(result.endpointId).toBe('a')
    expect(build).toHaveBeenCalledTimes(1)
    signature = 'fixed'
    await engine.search({ query: 'q' }, CALL)
    expect(build).toHaveBeenCalledTimes(2)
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
