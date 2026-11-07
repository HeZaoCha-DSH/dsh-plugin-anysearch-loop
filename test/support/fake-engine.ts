/**
 * In-memory Engine implementation for unit and contract tests.
 *
 * Records every call, supports per-operation behavior overrides, and lets tests
 * observe cancellation and lifecycle calls without a native module or network.
 *
 * @module test/support/fake-engine
 */

import type {
  BatchItem,
  BatchResult,
  DomainsResult,
  Engine,
  EngineCallContext,
  ExtractRequest,
  ExtractResult,
  QuotaSnapshot,
  QuotaSnapshotRequest,
  SearchRequest,
  SearchResult,
  SubDomainsResult,
} from '../../src/engine.js'
import {
  batchResultFixture,
  domainsResultFixture,
  extractResultFixture,
  quotaSnapshotFixture,
  searchResultFixture,
  subDomainsResultFixture,
} from '../fixtures/scenarios.js'

/** One recorded engine call. */
export interface FakeEngineCall {
  readonly operation: 'search' | 'extract' | 'listDomains' | 'getSubDomains' | 'batchSearch' | 'quotaSnapshot' | 'cancel' | 'flush' | 'shutdown'
  readonly request: unknown
  readonly context?: EngineCallContext
  readonly at: number
}

/** Per-operation overrides; omitted operations answer their fixture. */
export interface FakeEngineBehavior {
  search?: (request: SearchRequest, context: EngineCallContext) => Promise<SearchResult>
  extract?: (request: ExtractRequest, context: EngineCallContext) => Promise<ExtractResult>
  listDomains?: (context: EngineCallContext) => Promise<DomainsResult>
  getSubDomains?: (domains: string[], context: EngineCallContext) => Promise<SubDomainsResult>
  batchSearch?: (items: BatchItem[], context: EngineCallContext) => Promise<BatchResult>
  quotaSnapshot?: (request: QuotaSnapshotRequest, context: EngineCallContext) => Promise<QuotaSnapshot>
}

/** Fake engine with call recording. */
export interface FakeEngine extends Engine {
  readonly calls: FakeEngineCall[]
  readonly cancelled: string[]
  readonly flushCount: number
  readonly shutdownCount: number
  /** Calls filtered by operation. */
  callsOf(operation: FakeEngineCall['operation']): FakeEngineCall[]
  /** Last call of one operation, if any. */
  lastCall(operation: FakeEngineCall['operation']): FakeEngineCall | undefined
}

/** A promise with externally reachable settlement. */
export interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: unknown) => void
}

/** Create an externally settleable promise (for ordering and cancellation tests). */
export function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined
  let reject: (reason?: unknown) => void = () => undefined
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

/** Create an Engine double whose behavior can be overridden per operation. */
export function createFakeEngine(behavior: FakeEngineBehavior = {}): FakeEngine {
  const calls: FakeEngineCall[] = []
  const cancelled: string[] = []
  let flushCount = 0
  let shutdownCount = 0

  const record = (
    operation: FakeEngineCall['operation'],
    request: unknown,
    context?: EngineCallContext,
  ): void => {
    calls.push({ operation, request, context, at: Date.now() })
  }

  const engine: FakeEngine = {
    calls,
    cancelled,
    get flushCount() {
      return flushCount
    },
    get shutdownCount() {
      return shutdownCount
    },
    callsOf(operation) {
      return calls.filter((call) => call.operation === operation)
    },
    lastCall(operation) {
      for (let index = calls.length - 1; index >= 0; index -= 1) {
        const call = calls[index]
        if (call !== undefined && call.operation === operation) return call
      }
      return undefined
    },
    async search(request, context) {
      record('search', request, context)
      if (behavior.search !== undefined) return behavior.search(request, context)
      return searchResultFixture({ requestId: context.requestId })
    },
    async extract(request, context) {
      record('extract', request, context)
      if (behavior.extract !== undefined) return behavior.extract(request, context)
      return extractResultFixture({ requestId: context.requestId })
    },
    async listDomains(context) {
      record('listDomains', undefined, context)
      if (behavior.listDomains !== undefined) return behavior.listDomains(context)
      return domainsResultFixture({ requestId: context.requestId })
    },
    async getSubDomains(domains, context) {
      record('getSubDomains', domains, context)
      if (behavior.getSubDomains !== undefined) return behavior.getSubDomains(domains, context)
      return subDomainsResultFixture({ requestId: context.requestId })
    },
    async batchSearch(items, context) {
      record('batchSearch', items, context)
      if (behavior.batchSearch !== undefined) return behavior.batchSearch(items, context)
      return batchResultFixture()
    },
    async quotaSnapshot(request, context) {
      record('quotaSnapshot', request, context)
      if (behavior.quotaSnapshot !== undefined) return behavior.quotaSnapshot(request, context)
      return quotaSnapshotFixture()
    },
    cancel(requestId) {
      record('cancel', requestId)
      cancelled.push(requestId)
    },
    async flush() {
      flushCount += 1
      record('flush', undefined)
    },
    async shutdown() {
      shutdownCount += 1
      record('shutdown', undefined)
    },
  }

  return engine
}
