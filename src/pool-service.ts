/**
 * Single source of truth for which key pool the next engine build uses.
 *
 * Sources, highest first (see `docs/contracts/pool-document.md`):
 *
 * 1. `pool.json` when it holds at least one endpoint — the settings page, which
 *    the CLI can also write.
 * 2. `ctx.anysearchPool` — the legacy settings service, kept for compatibility.
 * 3. the composition `endpoints` — modelled as "no overlay", so
 *    `withPoolSettings` keeps the resolved configuration untouched.
 *
 * Performance: the effective resolution is cached and `signature()` is a pure
 * memory read. External writes are noticed by an async stat at most once per
 * {@link PoolService.refreshIntervalMs} (1 s), so the search path never calls
 * `statSync` and never pays a JSON parse per request.
 *
 * Safety: a corrupt or invalid external file keeps the last good document and
 * reports a warning instead of briefly serving an empty pool. A save is
 * serialized and CAS-checks the revision, updates memory immediately, and then
 * notifies `onDidChange` listeners.
 */

import {
  emptyPoolDocument,
  type PoolDocument,
  type PoolEndpoint,
  type PoolStrategy,
} from './pool-schema.js'
import {
  PoolStore,
  PoolRevisionConflictError,
  PoolWriteBusyError,
  type PoolInspection,
} from './pool-store.js'
import { PoolLockTimeoutError } from './pool-lock.js'
import type { PoolSettingsView } from './settings.js'

/** Default staleness bound for the async external-write check. */
export const DEFAULT_POOL_REFRESH_MS = 1_000

/** Which layer supplied the effective pool. */
export type PoolSource = 'pool' | 'settings' | 'composition'

/** Effective pool resolution for one engine build. */
export interface PoolResolution {
  /** Winning source layer. */
  source: PoolSource
  /** Revision of `pool.json`; 0 when another layer won. */
  revision: number
  /** Effective selection strategy. */
  strategy: PoolStrategy
  /** Effective endpoint rows (composition rows when no overlay applies). */
  endpoints: PoolEndpoint[]
  /** Overlay for `withPoolSettings`; `undefined` keeps the composition config. */
  view: PoolSettingsView | undefined
}

/** Result of a compare-and-swap save. */
export type PoolSaveResult =
  | { ok: true; document: PoolDocument }
  | { ok: false; conflictRevision: number }

/** Composition fallback derived from the resolved plugin configuration. */
export interface PoolComposition {
  strategy: PoolStrategy
  endpoints: PoolEndpoint[]
}

/** Options for {@link PoolService}. */
export interface PoolServiceOptions {
  /** Durable pool document adapter. */
  store: PoolStore
  /** Composition fallback (the plugin configuration resolved at load). */
  composition: PoolComposition
  /** Legacy settings-service reader (`ctx.anysearchPool.current`). */
  readSettings?: () => PoolSettingsView | undefined
  /** Millisecond clock, injectable for tests. */
  now?: () => number
  /** Staleness bound for {@link refresh}; defaults to 1 s. */
  refreshIntervalMs?: number
  /** Warning sink (the host logger); receives each unique message once. */
  warn?: (message: string) => void
}

/**
 * Cached, CAS-protected view over the on-disk key pool.
 *
 * Create one instance per plugin fiber and share it between the engine holder
 * and the settings HTTP handler so a save is visible to the next request
 * immediately.
 */
export class PoolService {
  private readonly store: PoolStore
  private readonly composition: PoolComposition
  private readonly readSettings: (() => PoolSettingsView | undefined) | undefined
  private readonly now: () => number
  private readonly warnSink: ((message: string) => void) | undefined
  /** Staleness bound; exposed for tests. */
  readonly refreshIntervalMs: number
  private readonly warningList: string[] = []
  private poolDocument: PoolDocument
  private lastFingerprint: string
  private lastRefreshAt: number
  private refreshing: Promise<boolean> | undefined
  /** Bumped before each save so a concurrent refresh discards its stale read. */
  private epoch = 0
  private queue: Promise<unknown> = Promise.resolve()
  private resolution: PoolResolution | undefined
  /** Last settings snapshot key, so a volatile settings edit invalidates the cache. */
  private settingsSignature: string | undefined
  private readonly listeners = new Set<(resolution: PoolResolution) => void>()
  /**
   * Whether a valid pool document exists on disk (possibly with zero endpoints).
   *
   * `false` means "no document": fall through to the settings service and the
   * composition. `true` with zero endpoints is the strategy-only document.
   */
  private documentPresent: boolean
  /** Which branch produced the cached resolution (structural cache key). */
  private resolutionKind: 'pool' | 'pool-strategy' | 'settings' | 'composition' | undefined

  constructor(options: PoolServiceOptions) {
    this.store = options.store
    this.composition = options.composition
    this.readSettings = options.readSettings
    this.now = options.now ?? ((): number => Date.now())
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_POOL_REFRESH_MS
    this.warnSink = options.warn
    // One bounded synchronous read at startup: no request ever pays for it.
    this.poolDocument = this.store.read()
    // A corrupt/absent file never overrides the composition; a valid document
    // with zero endpoints is the strategy-only override.
    this.documentPresent = this.store.lastReadStatus() === 'ok'
    this.lastFingerprint = this.store.fingerprint()
    this.lastRefreshAt = this.now()
  }

  /** Whether a valid pool document exists (zero endpoints included). */
  hasDocument(): boolean {
    return this.documentPresent
  }

  /** Whether the document exists but only overrides the selection strategy. */
  strategyOnly(): boolean {
    return this.documentPresent && this.poolDocument.endpoints.length === 0
  }

  /** Last known good pool document (a detached copy; the page renders it). */
  document(): PoolDocument {
    return { ...this.poolDocument, endpoints: this.poolDocument.endpoints.map((endpoint) => ({ ...endpoint })) }
  }

  /**
   * Effective resolution (detached copy).
   *
   * A `pool.json` with endpoints and the composition fallback are cached; the
   * settings layer is compared by value on every call because the settings
   * service is updated through volatile config fields that emit no event. That
   * comparison is an in-memory `JSON.stringify` of at most 32 rows — no file I/O.
   *
   * The copy keeps listeners and callers from mutating the service's cached
   * arrays; internal callers use {@link currentResolution} directly.
   */
  resolve(): PoolResolution {
    return detachedResolution(this.currentResolution())
  }

  /** Overlay for `withPoolSettings`; `undefined` means "keep the composition". */
  view(): PoolSettingsView | undefined {
    return detachedResolution(this.currentResolution()).view
  }

  /** Stable cache key for the effective resolution (no I/O, no parsing). */
  signature(): string {
    return signatureOf(this.currentResolution())
  }

  /** Cached resolution used internally (the request path must not allocate copies). */
  private currentResolution(): PoolResolution {
    if (this.poolDocument.endpoints.length > 0) {
      if (this.resolutionKind === 'pool') return this.resolution as PoolResolution
      this.resolution = this.poolResolution()
      this.resolutionKind = 'pool'
      return this.resolution
    }
    // A valid document with zero endpoints is a strategy-only override: the
    // composition keeps owning the endpoint rows, the document only picks the
    // strategy. It must still win over the legacy settings service.
    if (this.documentPresent) {
      if (this.resolutionKind === 'pool-strategy') return this.resolution as PoolResolution
      this.resolution = this.strategyOnlyResolution()
      this.resolutionKind = 'pool-strategy'
      return this.resolution
    }
    const settings = this.readSettingsSafely()
    if (settings === undefined) {
      if (this.resolutionKind === 'composition') return this.resolution as PoolResolution
      this.resolution = this.compositionResolution()
      this.resolutionKind = 'composition'
      return this.resolution
    }
    const signature = JSON.stringify(settings)
    if (this.resolutionKind === 'settings' && this.settingsSignature === signature) {
      return this.resolution as PoolResolution
    }
    this.settingsSignature = signature
    this.resolution = this.settingsResolutionOf(settings)
    this.resolutionKind = 'settings'
    return this.resolution
  }

  /** Fatal problems (plus the store's own warnings) for the settings page. */
  warnings(): string[] {
    return [...new Set([...this.store.currentWarnings(), ...this.warningList])]
  }

  /** Subscribe to effective-resolution changes; returns the unsubscribe handle. */
  onDidChange(listener: (resolution: PoolResolution) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Pick up an external write without blocking the caller for longer than one stat.
   *
   * At most one inspection runs at a time and at most one runs per `maxAgeMs`
   * (default {@link refreshIntervalMs}), so a burst of requests shares one stat.
   * Never throws: a broken filesystem is a warning, not a failed search.
   *
   * @param maxAgeMs - staleness bound; `0` forces an inspection.
   * @returns whether the effective resolution changed.
   */
  async refresh(maxAgeMs: number = this.refreshIntervalMs): Promise<boolean> {
    if (this.refreshing !== undefined) return this.refreshing
    if (maxAgeMs > 0 && this.now() - this.lastRefreshAt < maxAgeMs) return false
    const run = this.refreshOnce()
    this.refreshing = run.finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  /**
   * Compare-and-swap save: persist only when the page edited the current revision.
   *
   * Saves are serialized, so a burst of page saves cannot interleave their
   * revision bumps. On success memory is updated before the promise resolves, so
   * the next request rebuilds against the new pool without waiting for a stat.
   *
   * @param document - validated document whose `revision` is the one the page saw.
   * @returns the persisted document, or the revision that actually won.
   */
  save(document: PoolDocument): Promise<PoolSaveResult> {
    return this.enqueue(async () => {
      const inspection = await this.store.inspectAsync()
      if (inspection.status === 'corrupt') {
        // A corrupt or future-versioned file must never be replaced by this
        // (older) plugin: the page shows the warning, the CLI repairs the file.
        this.warn(
          `pool document at ${this.store.file} ${inspection.warning ?? 'is corrupt'}; refusing to overwrite it`,
        )
        return { ok: false, conflictRevision: this.poolDocument.revision }
      }
      const currentRevision = inspection.document?.revision ?? 0
      if (document.revision !== currentRevision) {
        // Adopt what is on disk: the page's next read must show the base it lost
        // against, and the engine must serve the external pool meanwhile.
        if (inspection.document !== undefined) {
          this.commit(inspection.document, inspection.fingerprint)
        }
        return { ok: false, conflictRevision: currentRevision }
      }
      this.epoch += 1
      try {
        // The expected revision makes the store's own inspection the write base:
        // a CLI write between the read above and the write is a conflict, not an
        // overwrite.
        const saved = await this.store.writeAsync(document, currentRevision)
        // Force the next refresh to stat: an external write may land right after
        // our rename, and an empty fingerprint keeps that change visible.
        this.commit(saved, '', true)
        return { ok: true, document: saved }
      } catch (error) {
        if (error instanceof PoolWriteBusyError || error instanceof PoolLockTimeoutError) {
          // Another process holds the pool: report the document that is actually
          // on disk so the page reloads and retries instead of surfacing a raw
          // Windows rename / lock-timeout failure as a 500.
          this.warn(
            `pool save blocked: ${error instanceof PoolLockTimeoutError ? 'lock timeout' : 'rename contention'}; reload and retry`,
          )
          const latest = await this.store.inspectAsync().catch(() => undefined)
          if (latest?.status === 'ok' && latest.document !== undefined) {
            this.commit(latest.document, latest.fingerprint)
          }
          return {
            ok: false,
            conflictRevision: latest?.document?.revision ?? this.poolDocument.revision,
          }
        }
        if (!(error instanceof PoolRevisionConflictError)) throw error
        const latest = await this.store.inspectAsync().catch(() => undefined)
        if (latest?.status === 'ok' && latest.document !== undefined) {
          this.commit(latest.document, latest.fingerprint)
        }
        return {
          ok: false,
          conflictRevision: latest?.document?.revision ?? error.revision ?? this.poolDocument.revision,
        }
      }
    })
  }

  /** Drop listeners (fiber teardown). In-flight writes settle on their own. */
  dispose(): void {
    this.listeners.clear()
  }

  /** Apply one inspection result captured by a refresh. */
  private async refreshOnce(): Promise<boolean> {
    const epoch = this.epoch
    let inspection: PoolInspection
    try {
      inspection = await this.store.inspectAsync()
    } catch {
      this.lastRefreshAt = this.now()
      return false
    }
    this.lastRefreshAt = this.now()
    // A save landed while the stat/read was in flight: its document is newer.
    if (epoch !== this.epoch) return false
    if (inspection.fingerprint === this.lastFingerprint) return false
    this.lastFingerprint = inspection.fingerprint
    if (inspection.status === 'corrupt') {
      this.warn(
        `pool document at ${this.store.file} ${inspection.warning ?? 'is corrupt'}; keeping the last good snapshot`,
      )
      return false
    }
    if (inspection.status === 'missing') {
      // The document was deleted: fall back to the settings service/composition.
      return this.commit(emptyPoolDocument(), inspection.fingerprint, false, false)
    }
    return this.commit(inspection.document ?? emptyPoolDocument(), inspection.fingerprint, false, true)
  }

  /**
   * Replace the in-memory document and notify listeners when the effective
   * resolution actually changed (an identical external rewrite is a no-op).
   *
   * @param forceNextRefresh - record an empty fingerprint / zero refresh time so
   *   the next request stats the file, even if an external write landed right
   *   after our own rename.
   */
  private commit(
    document: PoolDocument,
    fingerprint: string,
    forceNextRefresh = false,
    present = true,
  ): boolean {
    const before = signatureOf(this.currentResolution())
    this.poolDocument = document
    this.documentPresent = present
    this.lastFingerprint = fingerprint
    this.lastRefreshAt = forceNextRefresh ? 0 : this.now()
    this.resolution = undefined
    this.resolutionKind = undefined
    this.settingsSignature = undefined
    // A valid document supersedes earlier corruption warnings: the page must stop
    // claiming the pool is broken once the file recovered.
    this.warningList.length = 0
    this.store.clearWarnings()
    const after = this.currentResolution()
    const changed = signatureOf(after) !== before
    if (changed) this.emit(after)
    return changed
  }

  private poolResolution(): PoolResolution {
    return {
      source: 'pool',
      revision: this.poolDocument.revision,
      strategy: this.poolDocument.strategy,
      endpoints: this.poolDocument.endpoints,
      view: { strategy: this.poolDocument.strategy, endpoints: this.poolDocument.endpoints },
    }
  }

  /**
   * Strategy-only document: the effective endpoint rows stay composition-owned,
   * while the document's `strategy` (and row shape for the editor) wins.
   */
  private strategyOnlyResolution(): PoolResolution {
    return {
      source: 'pool',
      revision: this.poolDocument.revision,
      strategy: this.poolDocument.strategy,
      endpoints: this.composition.endpoints,
      view: { strategy: this.poolDocument.strategy, endpoints: [] },
    }
  }

  private settingsResolutionOf(settings: PoolSettingsView): PoolResolution {
    return {
      source: 'settings',
      revision: 0,
      strategy: settings.strategy,
      endpoints: settings.endpoints,
      view: settings,
    }
  }

  private compositionResolution(): PoolResolution {
    return {
      source: 'composition',
      revision: 0,
      strategy: this.composition.strategy,
      endpoints: this.composition.endpoints,
      view: undefined,
    }
  }

  /** Read the optional settings service; a malformed document falls through. */
  private readSettingsSafely(): PoolSettingsView | undefined {
    try {
      return this.readSettings?.()
    } catch {
      return undefined
    }
  }

  private emit(resolution: PoolResolution): void {
    for (const listener of this.listeners) {
      try {
        listener(resolution)
      } catch {
        // A change listener must never break the save or the request path.
      }
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private warn(message: string): void {
    if (this.warningList.includes(message)) return
    this.warningList.push(message)
    try {
      this.warnSink?.(message)
    } catch {
      // Logging must not fail a refresh.
    }
  }
}

/** Resolution key: source, revision and the effective rows. */
function signatureOf(resolution: PoolResolution): string {
  return `${resolution.source}|${resolution.revision}|${resolution.strategy}|${JSON.stringify(resolution.endpoints)}`
}

/** Detached copy of one resolution so public callers cannot mutate the cache. */
function detachedResolution(resolution: PoolResolution): PoolResolution {
  const endpoints = resolution.endpoints.map((endpoint) => ({ ...endpoint }))
  return {
    ...resolution,
    endpoints,
    view:
      resolution.view === undefined
        ? undefined
        : // The view may deliberately carry a different row set (strategy-only:
          // empty editor rows while the composition endpoints serve), so detach
          // its own array instead of reusing `resolution.endpoints`.
          { ...resolution.view, endpoints: resolution.view.endpoints.map((endpoint) => ({ ...endpoint })) },
  }
}
