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

/**
 * Failure reported by an observability hook.
 *
 * Only safe fields: the event name, a stable code and a bounded message. Query
 * text, URLs, credentials and response bodies never enter this record.
 */
export interface ObservableEngineFailure {
  /** Hook that failed. */
  event: 'flush' | 'record'
  /** Normalized error code when the hook raised an `AnySearchError`, else `internal`. */
  code: string
  /** Bounded, control-character-free message suitable for a log line. */
  message: string
}

/** Options for {@link ObservableEngine}. */
export interface ObservableEngineOptions {
  inner: Engine
  telemetry: TelemetryStore
  /** Millisecond clock, injectable for tests. */
  now?: () => number
  /**
   * Called before flush/shutdown settles, so counters can be persisted.
   *
   * Returning a Promise is supported and awaited: the shutdown path must not
   * finish before the final snapshot is on disk.
   */
  onFlush?: () => void | Promise<void>
  /** Called after each recorded entry; lets the host persist periodically. */
  onRecord?: () => void
  /**
   * Called after a quota snapshot settles (success or failure).
   *
   * The host uses it to read optional native diagnostics (bounded warnings)
   * without putting that concern into the request decorator itself.
   */
  onQuotaSnapshot?: () => void
  /** Observability hook for a failed flush/record; never fails a request. */
  onFailure?: (failure: ObservableEngineFailure) => void
}

/** Wraps an engine and records one telemetry entry per completed call. */
export class ObservableEngine implements Engine {
  private readonly inner: Engine
  private readonly telemetry: TelemetryStore
  private readonly now: () => number
  private readonly onFlush: (() => void | Promise<void>) | undefined
  private readonly onRecord: (() => void) | undefined
  private readonly onQuotaSnapshot: (() => void) | undefined
  private readonly onFailure: ((failure: ObservableEngineFailure) => void) | undefined

  constructor(options: ObservableEngineOptions) {
    this.inner = options.inner
    this.telemetry = options.telemetry
    this.now = options.now ?? ((): number => Date.now())
    this.onFlush = options.onFlush
    this.onRecord = options.onRecord
    this.onQuotaSnapshot = options.onQuotaSnapshot
    this.onFailure = options.onFailure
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
    // probe would otherwise show up as traffic on every key it touched. The
    // diagnostics hook still runs so the host can log bounded native warnings.
    try {
      return await this.inner.quotaSnapshot(request, context)
    } finally {
      this.optionsOnQuotaSnapshot()
    }
  }

  cancel(requestId: string): void {
    this.inner.cancel(requestId)
  }

  async flush(): Promise<void> {
    await this.inner.flush()
    await this.optionsOnFlush()
  }

  async shutdown(): Promise<void> {
    await this.inner.shutdown()
    await this.optionsOnFlush()
  }

  /** Run the persistence hook and await it.
   *
   * A failing snapshot must not fail shutdown or leak the original error to the
   * caller: it is reported through {@link ObservableEngineFailure} so the host can
   * log one safe line.
   */
  private async optionsOnFlush(): Promise<void> {
    try {
      await this.onFlush?.()
    } catch (error) {
      this.reportFailure('flush', error)
    }
  }

  /** Diagnostics hook: bounded native warnings, never fails the snapshot call. */
  private optionsOnQuotaSnapshot(): void {
    try {
      this.onQuotaSnapshot?.()
    } catch {
      // Diagnostics must never fail a request.
    }
  }

  /** Publish one sanitized hook failure; the failure hook itself cannot throw. */
  private reportFailure(event: ObservableEngineFailure['event'], error: unknown): void {
    const failure: ObservableEngineFailure = {
      event,
      code: error instanceof AnySearchError && error.code !== undefined ? error.code : 'internal',
      message: safeMessage(error),
    }
    try {
      this.onFailure?.(failure)
    } catch {
      // An observability hook must never fail the operation that reported it.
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
    } catch (error) {
      // Observability hooks are best effort; they never fail a request.
      this.reportFailure('record', error)
    }
  }
}

/** Longest message copied into an {@link ObservableEngineFailure}. */
const MAX_FAILURE_MESSAGE_CHARS = 200

/**
 * Bound and strip one hook error message for the logs.
 *
 * Hook errors are local (filesystem, programmer error); the allow-list shape
 * keeps them from ever carrying a request payload even if a future hook includes
 * one in its message.
 */
function safeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const singleLine = raw.replace(/[\r\n\t]+/gu, ' ').replace(/[^\x20-\x7e]/gu, '?')
  return singleLine.length > MAX_FAILURE_MESSAGE_CHARS
    ? singleLine.slice(0, MAX_FAILURE_MESSAGE_CHARS)
    : singleLine
}
