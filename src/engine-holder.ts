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
} from './engine.js'

/** Options for {@link SwappableEngine}. */
export interface SwappableEngineOptions {
  /** Engine built from the composition configuration. */
  initial: Engine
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
  /** Observability hook for a failed swap; never fails a request. */
  onSwapError?: (error: unknown) => void
}

/** Engine proxy whose backing implementation can be replaced between calls. */
export class SwappableEngine implements Engine {
  private current: Engine
  private swapping: Promise<void> | undefined
  private lastSignature: string | undefined
  private disposed = false
  private readonly options: SwappableEngineOptions

  constructor(options: SwappableEngineOptions) {
    this.options = options
    this.current = options.initial
    this.lastSignature = options.signature()
  }

  /** Number of configured endpoints for the renderer hint. */
  get endpointCount(): number {
    const count = (this.current as { endpointCount?: unknown }).endpointCount
    return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 1
  }

  async search(request: SearchRequest, context: EngineCallContext): Promise<SearchResult> {
    return (await this.ready()).search(request, context)
  }

  async extract(request: ExtractRequest, context: EngineCallContext): Promise<ExtractResult> {
    return (await this.ready()).extract(request, context)
  }

  async listDomains(context: EngineCallContext): Promise<DomainsResult> {
    return (await this.ready()).listDomains(context)
  }

  async getSubDomains(domains: string[], context: EngineCallContext): Promise<SubDomainsResult> {
    return (await this.ready()).getSubDomains(domains, context)
  }

  async batchSearch(items: BatchItem[], context: EngineCallContext): Promise<BatchResult> {
    return (await this.ready()).batchSearch(items, context)
  }

  async quotaSnapshot(
    request: QuotaSnapshotRequest,
    context: EngineCallContext,
  ): Promise<QuotaSnapshot> {
    return (await this.ready()).quotaSnapshot(request, context)
  }

  cancel(requestId: string): void {
    this.current.cancel(requestId)
  }

  async flush(): Promise<void> {
    await this.ready()
    await this.current.flush()
  }

  async shutdown(): Promise<void> {
    this.disposed = true
    if (this.swapping !== undefined) {
      await this.swapping.catch(() => undefined)
    }
    await this.current.shutdown()
  }

  /** Adopt the next engine when the settings signature changed. */
  private async ready(): Promise<Engine> {
    if (this.disposed) return this.current
    const next = this.options.signature()
    if (next === undefined || next === this.lastSignature) return this.current
    if (this.swapping === undefined) {
      this.swapping = this.swap(next).finally(() => {
        this.swapping = undefined
      })
    }
    await this.swapping
    return this.current
  }

  private async swap(signature: string): Promise<void> {
    const previous = this.current
    // Release the old engine *before* building: the native core keeps the state
    // file lock until it is dropped, and a second engine that cannot take that
    // lock silently falls back to memory-only (quota ledger restarts at zero).
    await previous.shutdown().catch(() => undefined)
    try {
      this.current = await this.options.build()
      this.lastSignature = signature
      return
    } catch (error) {
      try {
        this.current = await this.options.rebuildPrevious?.() ?? previous
        this.lastSignature = signature
        this.options.onSwapError?.(error)
      } catch (fallbackError) {
        // Both builds failed: keep the released engine so later calls surface a
        // clear error instead of silently serving stale configuration.
        this.lastSignature = signature
        this.options.onSwapError?.(fallbackError)
      }
    }
  }
}
