/**
 * Engine holder that can adopt a freshly built native engine at runtime.
 *
 * The key-pool settings surface can change the endpoint list while the plugin
 * is loaded. Providers and tools capture one stable `Engine` instance, so the
 * replaceable layer lives here: every call first refreshes the underlying engine
 * when the settings signature changed, then delegates.
 *
 * A rebuild is lazy (on the next operation) and serialized, so concurrent tool
 * calls never build two native cores and never observe a half-swapped engine.
 *
 * Lifecycle guarantees (HOST-001 P1-1/P1-3):
 * - Every operation is registered as in flight while it runs against the current
 *   engine, so a settings-driven swap drains them before releasing the previous
 *   native core. The native core owns the state-file lock, so the old engine is
 *   always released before the replacement is built.
 * - A bounded drain (`drainTimeoutMs`, default 5 s) keeps a stuck call from
 *   hanging a swap or dispose forever; after the bound the old core is shut down
 *   anyway and its in-flight calls settle through the native cancellation path.
 * - `shutdown()` stops accepting new operations first, drains, then closes the
 *   current engine. Calls that arrive after the stop are rejected with a clear
 *   `internal` error instead of starting on a closed core.
 * - A rebuild whose replacement and fallback both fail is `degraded`: later
 *   calls get an actionable error until the settings change or a short retry
 *   window elapses, and the released engine is never served again.
 */

import {
  AnySearchError,
  type BatchItem,
  type BatchResult,
  type DomainsResult,
  type Engine,
  type EngineCallContext,
  type ExtractRequest,
  type ExtractResult,
  type QuotaSnapshot,
  type QuotaSnapshotRequest,
  type SearchRequest,
  type SearchResult,
  type SubDomainsResult,
} from './engine.js'
import type { LogEventInput } from './observability/log.js'

/** Default bounded wait for in-flight operations before a swap/dispose. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 5_000

/** Retry window for a degraded engine before a later call may rebuild again. */
export const DEGRADED_RETRY_MS = 1_000

/**
 * How often a single call re-resolves its target when a swap keeps starting
 * between `ready()` and the in-flight registration.
 *
 * A settings change is human-paced, so this bound is only hit by a pathological
 * external writer; after it the holder refuses the call instead of spinning.
 */
export const MAX_TARGET_RESOLVE_ATTEMPTS = 3

/** Structural sink for structured holder events (`src/observability/log.ts`). */
export interface EngineLogSink {
  emit(event: LogEventInput): boolean
}

/** Options for {@link SwappableEngine}. */
export interface SwappableEngineOptions {
  /** Engine built from the composition configuration. */
  initial: Engine
  /**
   * Signature the initial engine was built from, when the caller already knows it.
   *
   * The holder never calls `signature()` from its constructor: the first
   * operation refreshes the pool and then compares. Recording the baseline here
   * keeps that first comparison honest (an external write between `apply` and the
   * first request is still applied) without a constructor-time probe.
   */
  initialSignature?: string
  /**
   * Async pre-check run before comparing signatures.
   *
   * The pool service uses it to stat for an external CLI write at most once per
   * TTL, so the request path never calls `statSync`. A failure here is reported
   * and never fails the operation; the resolved value is ignored.
   */
  refresh?: () => Promise<unknown>
  /**
   * Current settings signature. A change triggers one rebuild. Returning
   * `undefined` means "no settings surface", which disables rebuilding.
   */
  signature: () => string | undefined
  /** Build the next engine from the current settings. */
  build: () => Promise<Engine>
  /**
   * Rebuild the configuration that was serving before this swap.
   *
   * Used when the new configuration cannot start after the old engine was already
   * released; without it a bad settings save would leave the plugin engine-less.
   */
  rebuildPrevious?: () => Promise<Engine>
  /** Bounded wait for in-flight operations on swap/dispose; defaults to 5 s. */
  drainTimeoutMs?: number
  /** Structured event sink for swap/degrade observability (optional). */
  log?: EngineLogSink
  /** Observability hook for a failed swap; never fails a request. */
  onSwapError?: (error: unknown) => void
  /** Observability hook for a failed refresh/signature probe; never fails a request. */
  onRefreshError?: (error: unknown) => void
}

/** Engine proxy whose backing implementation can be replaced between calls. */
export class SwappableEngine implements Engine {
  private current: Engine
  private swapping: Promise<void> | undefined
  private shutdownTask: Promise<void> | undefined
  private lastSignature: string | undefined
  private initialized = false
  private disposed = false
  private accepting = true
  /** Operations currently delegated to {@link current} and not settled yet. */
  private active = 0
  private readonly drainWaiters = new Set<() => void>()
  /** Request id → engine that accepted it, so cancel() reaches the right core. */
  private readonly routed = new Map<string, Engine>()
  private degraded: { signature: string; error: unknown; at: number } | undefined
  private readonly drainTimeoutMs: number
  private readonly options: SwappableEngineOptions

  constructor(options: SwappableEngineOptions) {
    this.options = options
    this.current = options.initial
    this.drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS
    // Deliberately no `signature()` call here: the first operation probes after
    // the async refresh, and a throwing settings document must not fail `apply`.
    this.lastSignature = options.initialSignature
  }

  /** Number of configured endpoints for the renderer hint. */
  get endpointCount(): number {
    const count = (this.current as { endpointCount?: unknown }).endpointCount
    return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 1
  }

  async search(request: SearchRequest, context: EngineCallContext): Promise<SearchResult> {
    return this.run((engine) => engine.search(request, context), context)
  }

  async extract(request: ExtractRequest, context: EngineCallContext): Promise<ExtractResult> {
    return this.run((engine) => engine.extract(request, context), context)
  }

  async listDomains(context: EngineCallContext): Promise<DomainsResult> {
    return this.run((engine) => engine.listDomains(context), context)
  }

  async getSubDomains(domains: string[], context: EngineCallContext): Promise<SubDomainsResult> {
    return this.run((engine) => engine.getSubDomains(domains, context), context)
  }

  async batchSearch(items: BatchItem[], context: EngineCallContext): Promise<BatchResult> {
    return this.run((engine) => engine.batchSearch(items, context), context)
  }

  async quotaSnapshot(
    request: QuotaSnapshotRequest,
    context: EngineCallContext,
  ): Promise<QuotaSnapshot> {
    return this.run((engine) => engine.quotaSnapshot(request, context), context)
  }

  cancel(requestId: string): void {
    // Route to the engine that accepted the request: after a swap the current
    // core never knew this id, so forwarding there would silently lose it.
    const target = this.routed.get(requestId)
    if (target !== undefined) {
      target.cancel(requestId)
      return
    }
    this.current.cancel(requestId)
  }

  async flush(): Promise<void> {
    // Deliberately no `ready()`: during dispose the correct action is to flush
    // the engine that actually served the requests. Letting flush trigger a swap
    // would build a second native core (and take the state lock) while the fiber
    // is stopping; a pending pool change is applied by the next process start.
    await this.current.flush()
  }

  async shutdown(): Promise<void> {
    this.shutdownTask ??= this.performShutdown()
    return this.shutdownTask
  }

  /** Stop accepting work, drain in-flight operations, then close the engine. */
  private async performShutdown(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.accepting = false
    // A pending swap keeps its own drain; wait for it before closing whatever
    // became current.
    if (this.swapping !== undefined) {
      await this.swapping.catch(() => undefined)
    }
    const drained = await this.drain(this.drainTimeoutMs)
    if (!drained) {
      // The native core cancels its registry during shutdown, so the remaining
      // calls settle as `aborted`; the bound only protects disposal latency.
      this.releaseDrainWaiters()
    }
    await this.current.shutdown()
  }

  /** Run one operation against the engine that is current when it starts. */
  private async run<T>(
    operation: (engine: Engine) => Promise<T>,
    context: EngineCallContext,
  ): Promise<T> {
    const { target, requestId } = await this.beginOperation(context)
    try {
      return await operation(target)
    } finally {
      this.active -= 1
      if (requestId.length > 0 && this.routed.get(requestId) === target) this.routed.delete(requestId)
      if (this.active === 0) this.releaseDrainWaiters()
    }
  }

  /**
   * Resolve the target engine and register the call as in flight.
   *
   * The registration must be atomic with the final target check: there is no
   * await between `active += 1` and this function returning, so a swap can never
   * drain an empty in-flight set while this call is already committed to the
   * engine it is about to use.
   */
  private async beginOperation(context: EngineCallContext): Promise<{ target: Engine; requestId: string }> {
    this.assertAccepting()
    const target = await this.resolveTarget()
    this.assertAccepting()
    this.active += 1
    const requestId = context.requestId
    if (requestId.length > 0) this.routed.set(requestId, target)
    return { target, requestId }
  }

  /**
   * Return the engine this call may use, closing the microtask window between
   * `ready()` resolving and the in-flight registration.
   *
   * If a swap starts after `ready()` returned the old engine — but before this
   * continuation runs — `swap()` would drain with `active === 0`, release that
   * engine and rebuild. Using the stale target would route the call into a
   * closing core. Re-resolve until the returned engine is current and no swap is
   * in flight; the bound keeps a pathological external writer from spinning the
   * request forever.
   */
  private async resolveTarget(): Promise<Engine> {
    let target = await this.ready()
    let attempts = 0
    while (this.swapping !== undefined || target !== this.current) {
      if (attempts >= MAX_TARGET_RESOLVE_ATTEMPTS) {
        if (this.swapping !== undefined) await this.swapping.catch(() => undefined)
        if (this.swapping !== undefined) {
          this.emitLog({ event: 'engine_target_unstable', attempts })
          throw new AnySearchError('AnySearch engine is rebuilding too frequently; retry the request', {
            code: 'internal',
          })
        }
        target = this.current
        break
      }
      attempts += 1
      if (this.swapping !== undefined) await this.swapping.catch(() => undefined)
      target = await this.ready()
    }
    return target
  }

  /** Reject work once disposal has started. */
  private assertAccepting(): void {
    if (!this.accepting || this.disposed) {
      throw new AnySearchError('AnySearch engine is stopping', { code: 'internal' })
    }
  }

  /** Adopt the next engine when the settings signature changed. */
  private async ready(): Promise<Engine> {
    if (this.disposed) return this.current
    // Learn the baseline lazily when the caller did not record it. This keeps the
    // constructor free of a settings probe while preserving the behaviour that a
    // signature change before the first request still triggers one rebuild.
    if (!this.initialized) {
      this.initialized = true
      if (this.lastSignature === undefined) this.lastSignature = this.probeSignature()
    }
    // The async refresh discovers external pool writes. It is deliberately
    // best-effort: a stat failure must not fail a search.
    try {
      await this.options.refresh?.()
    } catch (error) {
      this.emitLog({ event: 'engine_refresh_failed', code: errorCodeOf(error) })
      this.options.onRefreshError?.(error)
    }
    const next = this.probeSignature()
    this.maybeRetryDegraded(next)
    if (next === undefined || next === this.lastSignature) return this.current
    if (this.swapping === undefined) {
      this.swapping = this.swap(next).finally(() => {
        this.swapping = undefined
      })
    }
    await this.swapping
    // A failed swap records the degraded state: surface it instead of handing the
    // caller the released engine.
    if (this.degraded !== undefined) throw this.degradedError()
    return this.current
  }

  /**
   * Decide whether a degraded engine may retry, or must keep failing loudly.
   *
   * A signature change is always a retry trigger (the user saved a new pool); the
   * cooldown lets a transient native failure recover on a later request. The
   * released engine is never served again either way.
   */
  private maybeRetryDegraded(next: string | undefined): void {
    const degraded = this.degraded
    if (degraded === undefined) return
    if (next === undefined) throw this.degradedError()
    const signatureChanged = next !== degraded.signature
    const retryDue = Date.now() - degraded.at >= DEGRADED_RETRY_MS
    if (!signatureChanged && !retryDue) throw this.degradedError()
    this.degraded = undefined
    // Same signature retry: clearing the failed baseline forces one rebuild.
    if (!signatureChanged) this.lastSignature = undefined
    this.emitLog({ event: 'engine_degraded_retry' })
  }

  /** Actionable error for a holder that has no usable engine left. */
  private degradedError(): AnySearchError {
    const cause = this.degraded?.error
    return new AnySearchError(
      'AnySearch engine is unavailable after a settings change; fix the key pool document and save again',
      {
        code: 'internal',
        ...cause instanceof Error ? { cause } : {},
      },
    )
  }

  /** Signature probe that never throws: errors are reported, not propagated. */
  private probeSignature(): string | undefined {
    try {
      return this.options.signature()
    } catch (error) {
      // A malformed settings snapshot must surface as an observability event, not
      // as the provider's error: keep serving the current engine.
      this.emitLog({ event: 'engine_refresh_failed', code: errorCodeOf(error) })
      this.options.onRefreshError?.(error)
      return this.lastSignature
    }
  }

  /** Emit one structured holder event; observability never fails a request. */
  private emitLog(event: LogEventInput): void {
    try {
      this.options.log?.emit(event)
    } catch {
      // A broken log sink must not change the operation's outcome.
    }
  }

  private async swap(signature: string): Promise<void> {
    const previous = this.current
    // Stop handing new work to the old engine first, then let the accepted calls
    // settle. Building while the old core still holds the state-file lock would
    // make the replacement fall back to a memory-only ledger, so this order is a
    // correctness requirement.
    const drained = await this.drain(this.drainTimeoutMs)
    if (!drained) {
      this.emitLog({ event: 'engine_swap_timeout', durationMs: this.drainTimeoutMs })
      this.options.onSwapError?.(
        new AnySearchError(
          `AnySearch engine swap timed out waiting for ${this.active} in-flight operation(s); cancelling them`,
          { code: 'internal' },
        ),
      )
    }
    await previous.shutdown().catch(() => undefined)
    if (this.disposed) {
      // Dispose raced the swap: never build a core that is about to be closed.
      this.lastSignature = signature
      return
    }
    try {
      this.current = await this.options.build()
      this.lastSignature = signature
      this.degraded = undefined
      return
    } catch (error) {
      const fallback = await this.tryRebuildPrevious()
      this.lastSignature = signature
      if (fallback !== undefined) {
        this.current = fallback
        this.degraded = undefined
        this.emitLog({ event: 'engine_swap_failed', code: errorCodeOf(error) })
        this.options.onSwapError?.(error)
        return
      }
      this.degraded = { signature, error, at: Date.now() }
      this.emitLog({ event: 'engine_degraded', code: errorCodeOf(error) })
      this.options.onSwapError?.(error)
    }
  }

  /** Rebuild the previously serving configuration, if the caller provided one. */
  private async tryRebuildPrevious(): Promise<Engine | undefined> {
    const rebuild = this.options.rebuildPrevious
    if (rebuild === undefined) return undefined
    try {
      return await rebuild()
    } catch {
      // Both builds failed: the swap turns into the degraded state.
      return undefined
    }
  }

  /**
   * Wait until no operation is in flight, or the bound elapses.
   *
   * @param timeoutMs - maximum wait; non-positive means "do not wait".
   * @returns true when the holder became idle, false on timeout.
   */
  private drain(timeoutMs: number): Promise<boolean> {
    if (this.active === 0) return Promise.resolve(true)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (completed: boolean): void => {
        if (settled) return
        settled = true
        this.drainWaiters.delete(waiter)
        clearTimeout(timer)
        resolve(completed)
      }
      const waiter = (): void => finish(true)
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref?.()
      this.drainWaiters.add(waiter)
      // An operation may have settled between the size check and registration.
      if (this.active === 0) finish(true)
    })
  }

  private releaseDrainWaiters(): void {
    // Deleting the current entry during iteration is safe for Set iteration.
    for (const waiter of this.drainWaiters) waiter()
  }
}

/** Stable error code for log fields: normalized errors keep their code. */
function errorCodeOf(error: unknown): string {
  return error instanceof AnySearchError ? error.code : 'internal'
}
