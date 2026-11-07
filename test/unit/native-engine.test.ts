/**
 * Unit: N-API engine lifecycle (HOST-001 P1-3).
 *
 * `NativeEngineImpl` is the only place that knows which `requestId`s the native
 * core is working on. `shutdown()` must cancel them through the core registry,
 * wait (bounded) for them to settle, and only then close the core; a call that
 * arrives afterwards must fail with a clear error instead of touching a closed
 * binding.
 */

import { describe, expect, it, vi } from 'vitest'
import { AnySearchError } from '../../src/engine.js'
import {
  DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
  NativeEngineImpl,
  type NativeCore,
} from '../../src/native-engine.js'

const SIGNAL = (): AbortSignal => new AbortController().signal

function searchPayload(endpointId = 'a'): string {
  return JSON.stringify({
    endpointId,
    results: [{ title: 't', url: 'https://example.com/a' }],
    metadata: { totalResults: 1, searchTimeMs: 1 },
    quota: {
      account: endpointId,
      limit: 10,
      used: 1,
      estimatedRemaining: 9,
      confidence: 'estimated',
      resetAt: '2026-11-08T00:00:00Z',
    },
  })
}

/** Wait for a predicate, yielding microtasks. */
async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await Promise.resolve()
  }
  throw new Error('condition was not reached')
}

interface CoreDouble extends NativeCore {
  readonly cancels: string[]
  readonly shutdowns: number
  readonly searchCalls: number
}

/** Build a core double; `search` defaults to an immediate valid payload. */
function coreDouble(overrides: Partial<NativeCore> = {}): CoreDouble {
  const cancels: string[] = []
  let shutdowns = 0
  let searchCalls = 0
  const core: CoreDouble = {
    cancels,
    get shutdowns() {
      return shutdowns
    },
    get searchCalls() {
      return searchCalls
    },
    async search() {
      searchCalls += 1
      return searchPayload()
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
    cancel(requestId: string) {
      cancels.push(requestId)
    },
    async flush() {},
    async shutdown() {
      shutdowns += 1
    },
    ...overrides,
  }
  return core
}

function engineWith(core: NativeCore, extras: { drainTimeoutMs?: number } = {}): NativeEngineImpl {
  return new NativeEngineImpl({
    core,
    resolveCredentials: async () => ({}),
    ...extras,
  })
}

describe('NativeEngineImpl shutdown lifecycle', () => {
  it('cancels in-flight request ids and waits for them before closing the core', async () => {
    let rejectSearch: ((error: Error) => void) | undefined
    let started = false
    let shutdownSettled = false
    const core = coreDouble({
      search: () =>
        new Promise<string>((_resolve, reject) => {
          started = true
          rejectSearch = reject
        }),
    })
    const engine = engineWith(core)
    const pending = engine.search({ query: 'slow' }, { requestId: 'call-1', signal: SIGNAL() })
    await until(() => started)
    const shutting = engine.shutdown().then(() => {
      shutdownSettled = true
    })
    await until(() => core.cancels.length > 0)
    expect(core.cancels).toEqual(['call-1'])
    expect(shutdownSettled).toBe(false)
    rejectSearch?.(new Error('AnySearchError:aborted:{"code":"aborted","message":"aborted"}'))
    await expect(pending).rejects.toMatchObject({ code: 'aborted' })
    await shutting
    expect(shutdownSettled).toBe(true)
    expect(core.shutdowns).toBe(1)
  })

  it('bounds the wait when the core ignores cancellation', async () => {
    let resolveSearch: ((payload: string) => void) | undefined
    const core = coreDouble({
      search: () =>
        new Promise<string>((resolve) => {
          resolveSearch = resolve
        }),
    })
    const engine = engineWith(core, { drainTimeoutMs: 20 })
    const pending = engine.search({ query: 'stuck' }, { requestId: 'call-2', signal: SIGNAL() })
    await until(() => resolveSearch !== undefined)
    const started = Date.now()
    await engine.shutdown()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(core.shutdowns).toBe(1)
    // A call that settles after the bound must not be reported as success.
    resolveSearch?.(searchPayload())
    await expect(pending).rejects.toMatchObject({ code: 'internal' })
  })

  it('rejects calls after shutdown and stays idempotent', async () => {
    const core = coreDouble()
    const engine = engineWith(core)
    await engine.shutdown()
    await engine.shutdown()
    expect(core.shutdowns).toBe(1)
    await expect(engine.search({ query: 'late' }, { requestId: 'call-3', signal: SIGNAL() })).rejects.toThrow(
      /shut down/u,
    )
    await expect(engine.flush()).resolves.toBeUndefined()
  })

  it('does not hand a cancelled request to the core when shutdown raced credential resolution', async () => {
    let resolveCredentials: ((value: Record<string, string>) => void) | undefined
    const core = coreDouble()
    const engine = new NativeEngineImpl({
      core,
      resolveCredentials: () =>
        new Promise((resolve) => {
          resolveCredentials = resolve
        }),
    })
    const pending = engine.search({ query: 'credential-race' }, { requestId: 'call-4', signal: SIGNAL() })
    await until(() => resolveCredentials !== undefined)
    const shutting = engine.shutdown()
    resolveCredentials?.({})
    await expect(pending).rejects.toThrow(/shutting down|shut down/u)
    await shutting
    expect(core.searchCalls).toBe(0)
  })

  it('keeps the abort listener count balanced on success, failure and mid-flight abort', async () => {
    const countingSignal = (): { controller: AbortController; signal: AbortSignal; counts: { add: number; remove: number } } => {
      const controller = new AbortController()
      const counts = { add: 0, remove: 0 }
      const signal = controller.signal
      const nativeAdd = signal.addEventListener.bind(signal)
      const nativeRemove = signal.removeEventListener.bind(signal)
      ;(signal as unknown as { addEventListener: typeof nativeAdd }).addEventListener = (...args) => {
        counts.add += 1
        return nativeAdd(...args)
      }
      ;(signal as unknown as { removeEventListener: typeof nativeRemove }).removeEventListener = (...args) => {
        counts.remove += 1
        return nativeRemove(...args)
      }
      return { controller, signal, counts }
    }

    const success = countingSignal()
    await engineWith(coreDouble()).search({ query: 'q' }, { requestId: 'ok', signal: success.signal })
    expect(success.counts).toEqual({ add: 1, remove: 1 })

    const failure = countingSignal()
    const failing = engineWith(
      coreDouble({
        search: async () => {
          throw new Error('AnySearchError:internal:{"code":"internal","message":"boom"}')
        },
      }),
    )
    await expect(failing.search({ query: 'q' }, { requestId: 'fail', signal: failure.signal })).rejects.toBeInstanceOf(
      AnySearchError,
    )
    expect(failure.counts).toEqual({ add: 1, remove: 1 })

    const aborted = countingSignal()
    let resolveSearch: ((payload: string) => void) | undefined
    const slow = engineWith(
      coreDouble({
        search: () =>
          new Promise<string>((resolve) => {
            resolveSearch = resolve
          }),
      }),
    )
    const pending = slow.search({ query: 'q' }, { requestId: 'abort', signal: aborted.signal })
    await until(() => resolveSearch !== undefined)
    aborted.controller.abort()
    resolveSearch?.(searchPayload())
    await expect(pending).rejects.toMatchObject({ code: 'aborted' })
    expect(aborted.counts).toEqual({ add: 1, remove: 1 })
  })

  it('exposes a bounded default shutdown drain budget', () => {
    expect(DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS).toBeGreaterThan(0)
    expect(DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS).toBeLessThanOrEqual(5_000)
  })

  it('does not throw from shutdown when the core exposes no shutdown method', async () => {
    const core = coreDouble({ shutdown: undefined as never })
    const engine = engineWith(core)
    await expect(engine.shutdown()).resolves.toBeUndefined()
  })

  it('records a shutdown failure as a normalized error', async () => {
    const core = coreDouble({
      shutdown: async () => {
        throw new Error('AnySearchError:internal:{"code":"internal","message":"close failed"}')
      },
    })
    const engine = engineWith(core)
    await expect(engine.shutdown()).rejects.toBeInstanceOf(AnySearchError)
    // Idempotent paths do not retry the failed close.
    const rejection = engine.shutdown()
    await expect(rejection).rejects.toBeInstanceOf(AnySearchError)
  })

  it('keeps the API workable for a normal search and cancel delegation', async () => {
    const core = coreDouble()
    const engine = engineWith(core)
    const result = await engine.search({ query: 'q' }, { requestId: 'ok-2', signal: SIGNAL() })
    expect(result.endpointId).toBe('a')
    engine.cancel('unknown-id')
    expect(core.cancels).toEqual(['unknown-id'])
    expect(vi.isMockFunction(core.cancel)).toBe(false)
  })
})
