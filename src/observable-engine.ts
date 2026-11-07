/**
 * Engine decorator that records per-endpoint call telemetry.
 *
 * The settings page needs to answer "which key is failing?" without logs. The
 * wrapper is the narrowest place to learn that: every operation already reports
 * the endpoint it used (directly, or per batch item), so recording here keeps the
 * Rust core untouched and cannot leak anything the core did not already return.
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
import {
  UNATTRIBUTED,
  type CallOperation,
  type CallRecord,
  type TelemetryStore,
} from './telemetry.js'

/** Options for {@link ObservableEngine}. */
export interface ObservableEngineOptions {
  inner: Engine
  telemetry: TelemetryStore
  /** Millisecond clock, injectable for tests. */
  now?: () => number
  /** Called before flush/shutdown settles, so counters can be persisted. */
  onFlush?: () => void
  /** Called after each recorded entry; lets the host persist periodically. */
  onRecord?: () => void
}

/** Wraps an engine and records one telemetry entry per completed call. */
export class ObservableEngine implements Engine {
  private readonly inner: Engine
  private readonly telemetry: TelemetryStore
  private readonly now: () => number
  private readonly onFlush: (() => void) | undefined
  private readonly onRecord: (() => void) | undefined

  constructor(options: ObservableEngineOptions) {
    this.inner = options.inner
    this.telemetry = options.telemetry
    this.now = options.now ?? ((): number => Date.now())
    this.onFlush = options.onFlush
    this.onRecord = options.onRecord
  }

  /** Endpoint-count hint used by the multi-endpoint renderer. */
  get endpointCount(): number {
    const count = (this.inner as { endpointCount?: unknown }).endpointCount
    return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 1
  }

  async search(request: SearchRequest, context: EngineCallContext): Promise<SearchResult> {
    const started = this.now()
    const result = await this.call('search', () => this.inner.search(request, context), started)
    this.record(started, {
      operation: 'search',
      endpointId: result.endpointId,
      ok: true,
      ...result.requestId === undefined ? {} : { requestId: result.requestId },
      resultCount: result.results.length,
    })
    return result
  }

  async extract(request: ExtractRequest, context: EngineCallContext): Promise<ExtractResult> {
    const started = this.now()
    const result = await this.call('extract', () => this.inner.extract(request, context), started)
    this.record(started, {
      operation: 'extract',
      endpointId: result.endpointId,
      ok: true,
      ...result.requestId === undefined ? {} : { requestId: result.requestId },
      resultCount: result.content.length === 0 ? 0 : 1,
    })
    return result
  }

  async listDomains(context: EngineCallContext): Promise<DomainsResult> {
    const started = this.now()
    const result = await this.call('domains', () => this.inner.listDomains(context), started)
    this.record(started, {
      operation: 'domains',
      endpointId: result.endpointId,
      ok: true,
      resultCount: result.domains.length,
    })
    return result
  }

  async getSubDomains(domains: string[], context: EngineCallContext): Promise<SubDomainsResult> {
    const started = this.now()
    const result = await this.call('sub_domains', () => this.inner.getSubDomains(domains, context), started)
    this.record(started, {
      operation: 'sub_domains',
      endpointId: result.endpointId,
      ok: true,
      resultCount: result.domains.length,
    })
    return result
  }

  async batchSearch(items: BatchItem[], context: EngineCallContext): Promise<BatchResult> {
    const started = this.now()
    const result = await this.call('batch', () => this.inner.batchSearch(items, context), started)
    for (const item of result.items) {
      if (item.ok) {
        this.record(started, {
          operation: 'batch',
          endpointId: item.endpointId,
          ok: true,
          ...item.requestId === undefined ? {} : { requestId: item.requestId },
          resultCount: item.results.length,
          latencySource: 'operation',
        })
        continue
      }
      this.record(started, {
        operation: 'batch',
        endpointId: item.error.endpointId ?? UNATTRIBUTED,
        ok: false,
        code: item.error.code,
        latencySource: 'operation',
        ...item.error.httpStatus === undefined ? {} : { httpStatus: item.error.httpStatus },
      })
    }
    return result
  }

  async quotaSnapshot(
    request: QuotaSnapshotRequest,
    context: EngineCallContext,
  ): Promise<QuotaSnapshot> {
    // Deliberately not recorded: a quota snapshot is a diagnostic read, and a
    // probe would otherwise show up as traffic on every key it touched.
    return this.inner.quotaSnapshot(request, context)
  }

  cancel(requestId: string): void {
    this.inner.cancel(requestId)
  }

  async flush(): Promise<void> {
    await this.inner.flush()
    this.optionsOnFlush()
  }

  async shutdown(): Promise<void> {
    await this.inner.shutdown()
    this.optionsOnFlush()
  }

  private optionsOnFlush(): void {
    try {
      this.onFlush?.()
    } catch {
      // Persistence is best effort; a failed snapshot must not fail shutdown.
    }
  }

  private async call<T>(
    operation: CallOperation,
    run: () => Promise<T>,
    started: number,
  ): Promise<T> {
    try {
      return await run()
    } catch (error) {
      this.record(started, {
        operation,
        endpointId: error instanceof AnySearchError ? error.endpointId ?? UNATTRIBUTED : UNATTRIBUTED,
        ok: false,
        ...error instanceof AnySearchError && error.code !== undefined ? { code: error.code } : {},
        ...error instanceof AnySearchError && error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {},
        ...error instanceof AnySearchError && error.requestId !== undefined ? { requestId: error.requestId } : {},
        ...error instanceof AnySearchError && error.attempts > 0 ? { attempts: error.attempts } : {},
      })
      throw error
    }
  }

  private record(
    started: number,
    entry: Omit<CallRecord, 'at' | 'latencyMs'> & { latencyMs?: number },
  ): void {
    const latencyMs = entry.latencyMs ?? Math.max(0, this.now() - started)
    this.telemetry.record({
      ...entry,
      latencyMs,
      at: new Date().toISOString(),
    })
    try {
      this.onRecord?.()
    } catch {
      // Observability hooks are best effort; they never fail a request.
    }
  }
}
