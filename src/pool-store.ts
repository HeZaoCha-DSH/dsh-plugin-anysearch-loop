/**
 * Durable key-pool document.
 *
 * The settings page writes here; the plugin reads here first when it builds an
 * engine. Writes are atomic (unique temp + rename) because two windows can save
 * at once, and reads are cached by `mtimeMs + size` so the per-request check is
 * an integer compare instead of a JSON parse.
 *
 * Two read paths exist on purpose:
 * - {@link PoolStore.read} is synchronous and bounded; it is used once at plugin
 *   startup (and by the HTTP handler when it needs the last known document).
 * - {@link PoolStore.inspectAsync} is the async path used to notice an external
 *   CLI write on the request path without ever calling `statSync` there.
 *
 * The file never contains key material: only endpoint ids and credential
 * references, which are already visible in the composition.
 */

import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  emptyPoolDocument,
  POOL_DOCUMENT_VERSION,
  validatePoolDocument,
  type PoolDocument,
} from './pool-schema.js'
import { withPoolLock, type PoolLockOptions } from './pool-lock.js'

/**
 * Upper bound for one on-disk pool document.
 *
 * The document is bounded by `POOL_LIMITS` (32 rows of a few hundred characters
 * each), so anything larger is corruption or an attack and must not be parsed.
 */
export const MAX_POOL_DOCUMENT_BYTES = 256 * 1024

/** Monotonic suffix so concurrent saves never share a temp file. */
let tempCounter = 0

/**
 * Raised when the document on disk is no longer the revision the caller expected.
 *
 * The settings page turns this into a 409. `revision` is the revision that
 * actually won, or `undefined` when the file is corrupt / locked / was replaced
 * by a newer writer and must not be overwritten.
 */
export class PoolRevisionConflictError extends Error {
  /** Revision that is actually on disk; `undefined` when the file is unusable. */
  readonly revision: number | undefined

  constructor(revision: number | undefined, reason?: string) {
    super(
      reason ??
        (revision === undefined
          ? 'pool document on disk is corrupt or from a newer writer'
          : `pool document was saved again on disk (current revision ${revision})`),
    )
    this.name = 'PoolRevisionConflictError'
    this.revision = revision
  }
}

/**
 * Raised when a rename cannot win against another process's write within the
 * bounded retry budget.
 *
 * The settings page turns this into a 409 (reload and retry) rather than a raw
 * `EPERM`/500. It is not a CAS guarantee: two processes can still both succeed
 * (last-writer-wins); see `docs/contracts/pool-document.md` §6.1/§6.3.
 */
export class PoolWriteBusyError extends Error {
  constructor() {
    super('pool document is busy: another writer is replacing it; reload and save again')
    this.name = 'PoolWriteBusyError'
  }
}

/** Bounded retry delays for a rename blocked by another writer. */
const RENAME_RETRY_DELAYS_MS = [10, 25, 40] as const

/** Whether a rename failure is transient (another process holds the target). */
function isTransientRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

/**
 * Rename with a bounded backoff; `EPERM`/`EBUSY`/`EACCES` are retried.
 *
 * The total wait is bounded well below 500 ms (10 + 25 + 40 + jitter). When the
 * budget is exhausted the failure is surfaced as {@link PoolWriteBusyError} so
 * the page reloads and retries instead of showing an actionable-less 500.
 */
async function renameWithRetry(temp: string, file: string): Promise<void> {
  let attempt = 0
  for (;;) {
    try {
      await rename(temp, file)
      return
    } catch (error) {
      if (!isTransientRenameError(error)) throw error
      const delay = RENAME_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) throw new PoolWriteBusyError()
      attempt += 1
      // Jitter keeps two waiting writers from retrying in lockstep.
      await new Promise((resolve) => setTimeout(resolve, delay + Math.floor(Math.random() * 10)))
    }
  }
}

interface CachedRead {
  key: string
  document: PoolDocument
  status: PoolInspection['status']
}

/** Outcome of one asynchronous inspection of the pool file. */
export interface PoolInspection {
  /** `ok` parses and validates; `missing` is an empty pool; `corrupt` keeps the previous snapshot. */
  status: 'ok' | 'missing' | 'corrupt'
  /** Parsed document when `status === 'ok'`. */
  document?: PoolDocument
  /** `mtimeMs:size` fingerprint, or `missing` when the file does not exist. */
  fingerprint: string
  /** Safe, bounded explanation when `status === 'corrupt'`. */
  warning?: string
}

/** Test seams for {@link PoolStore}. */
export interface PoolStoreOptions {
  /** Cross-process lock budgets/clock; production uses the module defaults. */
  lock?: PoolLockOptions
}

/** One pool document on disk, with a cheap change fingerprint. */
export class PoolStore {
  private cached: CachedRead | undefined
  readonly file: string
  private readonly warnings: string[] = []
  /** Serializes async writes so revisions stay unique and Windows rename is safe. */
  private writeQueue: Promise<unknown> = Promise.resolve()
  /** Outcome of the last read/inspection; `missing` until a file is seen. */
  private lastStatus: PoolInspection['status'] = 'missing'
  private readonly lockOptions: PoolLockOptions

  constructor(file: string, options: PoolStoreOptions = {}) {
    this.file = file
    this.lockOptions = options.lock ?? {}
  }

  /** Non-fatal problems seen while loading (corrupt file recovery). */
  currentWarnings(): string[] {
    return [...this.warnings]
  }

  /** Drop the warning list once the document recovered (the page stops complaining). */
  clearWarnings(): void {
    this.warnings.length = 0
  }

  /**
   * Read the document synchronously, parsing only when the file changed.
   *
   * Bounded by {@link MAX_POOL_DOCUMENT_BYTES}: an oversized file is rejected
   * before it is read into memory. A missing file is an empty pool; a corrupt
   * file is quarantined to the warning list and treated as empty so a bad write
   * can never brick startup. Callers that must keep the last good snapshot use
   * {@link inspectAsync} instead.
   */
  read(): PoolDocument {
    const key = this.fingerprint()
    if (this.cached !== undefined && this.cached.key === key) {
      this.lastStatus = this.cached.status
      return this.cached.document
    }
    let document = emptyPoolDocument()
    let status: PoolInspection['status'] = 'missing'
    if (key !== 'missing') {
      if (this.sizeOf(key) > MAX_POOL_DOCUMENT_BYTES) {
        status = 'corrupt'
        this.warn(
          `pool document at ${this.file} exceeds ${MAX_POOL_DOCUMENT_BYTES} bytes; using an empty pool`,
        )
      } else {
        try {
          const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
          const result = validatePoolDocument(parsed)
          if (result.ok) {
            status = 'ok'
            document = result.document
          } else {
            status = 'corrupt'
            this.warn(`pool document at ${this.file} is invalid; using an empty pool`)
          }
        } catch {
          status = 'corrupt'
          this.warn(`pool document at ${this.file} could not be read; using an empty pool`)
        }
      }
    }
    this.lastStatus = status
    this.cached = { key, document, status }
    return document
  }

  /** Asynchronous counterpart of {@link read}; never throws for bad input. */
  async readAsync(): Promise<PoolDocument> {
    const inspection = await this.inspectAsync()
    if (inspection.status === 'corrupt') {
      this.warn(`pool document at ${this.file} ${inspection.warning ?? 'is corrupt'}; using an empty pool`)
    }
    return inspection.document ?? emptyPoolDocument()
  }

  /**
   * Inspect the file without collapsing a bad document to "empty".
   *
   * The caller (PoolService) needs to distinguish "missing" from "corrupt" so an
   * invalid external write can keep the last good snapshot instead of briefly
   * dropping every endpoint.
   */
  async inspectAsync(): Promise<PoolInspection> {
    const fingerprint = await this.fingerprintAsync()
    if (fingerprint === 'missing') {
      this.lastStatus = 'missing'
      return { status: 'missing', fingerprint }
    }
    if (this.sizeOf(fingerprint) > MAX_POOL_DOCUMENT_BYTES) {
      this.lastStatus = 'corrupt'
      return {
        status: 'corrupt',
        fingerprint,
        warning: `exceeds ${MAX_POOL_DOCUMENT_BYTES} bytes`,
      }
    }
    try {
      const parsed: unknown = JSON.parse(await readFile(this.file, 'utf8'))
      const result = validatePoolDocument(parsed)
      if (!result.ok) {
        this.lastStatus = 'corrupt'
        const paths = [...new Set(result.fields.map((field) => field.path).filter((path) => path.length > 0))]
        const detail = paths.length === 0 ? '' : ` (${paths.slice(0, 5).join(', ')})`
        return { status: 'corrupt', fingerprint, warning: `is invalid${detail}` }
      }
      this.lastStatus = 'ok'
      this.cached = { key: fingerprint, document: result.document, status: 'ok' }
      return { status: 'ok', document: result.document, fingerprint }
    } catch (error) {
      this.lastStatus = 'corrupt'
      return {
        status: 'corrupt',
        fingerprint,
        warning: `could not be read: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  /**
   * Outcome of the most recent read/inspection.
   *
   * `ok` means a valid document is on disk (possibly with zero endpoints:
   * strategy-only); `missing` means there is no file; `corrupt` means the file
   * exists but cannot be used and the last good snapshot must keep serving.
   */
  lastReadStatus(): PoolInspection['status'] {
    return this.lastStatus
  }

  /** Whether any document file exists (valid or not); cheap startup probe. */
  hasDocument(): boolean {
    return this.fingerprint() !== 'missing'
  }

  /** Whether the stored document has any endpoint at all. */
  hasEndpoints(): boolean {
    return this.read().endpoints.length > 0
  }

  /** Asynchronous counterpart of {@link hasEndpoints}. */
  async hasEndpointsAsync(): Promise<boolean> {
    return (await this.readAsync()).endpoints.length > 0
  }

  /**
   * Replace the document and bump the revision.
   *
   * The written document is always v2 ({@link POOL_DOCUMENT_VERSION}), so a v1
   * file is upgraded by the next save.
   *
   * @param document - already-validated document (revision is ignored).
   * @returns the persisted document with its new revision.
   */
  write(document: PoolDocument): PoolDocument {
    const next = this.nextDocument(document, this.read().revision)
    const content = this.serialize(next)
    mkdirSync(dirname(this.file), { recursive: true })
    const temp = this.tempPath()
    writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(temp, this.file)
    } catch (error) {
      this.removeTempSync(temp)
      throw error
    }
    this.cached = undefined
    this.lastStatus = 'ok'
    return next
  }

  /**
   * Asynchronous atomic write used by the settings-page save path.
   *
   * Writes are serialized inside the store too: two `rename()` calls onto the same
   * target can fail with `EPERM` on Windows, and one of them would otherwise
   * compute its revision from a document that is already stale.
   *
   * Concurrency is only strict within one process. Two processes (the host and
   * the CLI) can still both pass the CAS and rename; the bounded rename retry
   * turns Windows contention into {@link PoolWriteBusyError} instead of a raw
   * `EPERM`, and the contract documents last-writer-wins for that case.
   *
   * @param document - already-validated document (its revision is ignored).
   * @param expectedRevision - revision the caller read; when supplied, a mismatch
   *   throws {@link PoolRevisionConflictError} and nothing is written. This check
   *   uses the same inspection that computes the new revision, so a CLI write
   *   between the caller's read and this write cannot be silently overwritten.
   * @returns the persisted document with its new revision.
   */
  async writeAsync(document: PoolDocument, expectedRevision?: number): Promise<PoolDocument> {
    const run = this.writeQueue.then(
      () => this.writeLockedAsync(document, expectedRevision),
      () => this.writeLockedAsync(document, expectedRevision),
    )
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * Critical section: hold the cross-process lock for the whole
   * inspect → temp-write → rename sequence.
   *
   * The lock is what makes the CAS strict across processes (page save vs CLI):
   * the second writer either observes the new revision and conflicts, or fails
   * with {@link PoolLockTimeoutError} after the bounded wait.
   */
  private async writeLockedAsync(
    document: PoolDocument,
    expectedRevision: number | undefined,
  ): Promise<PoolDocument> {
    return withPoolLock(this.file, () => this.writeOnceAsync(document, expectedRevision), this.lockOptions)
  }

  private async writeOnceAsync(document: PoolDocument, expectedRevision: number | undefined): Promise<PoolDocument> {
    const inspection = await this.inspectAsync()
    if (inspection.status === 'corrupt') throw new PoolRevisionConflictError(undefined)
    const currentRevision = inspection.document?.revision ?? 0
    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      throw new PoolRevisionConflictError(currentRevision)
    }
    const next = this.nextDocument(document, currentRevision)
    const content = this.serialize(next)
    await mkdir(dirname(this.file), { recursive: true })
    const temp = this.tempPath()
    try {
      await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 })
      // Re-check right before the rename: a CLI write between the inspection above
      // and this point must win instead of being replaced by our snapshot.
      const fingerprint = await this.fingerprintAsync()
      if (fingerprint !== inspection.fingerprint) throw new PoolRevisionConflictError(undefined)
      await renameWithRetry(temp, this.file)
    } catch (error) {
      await this.removeTemp(temp)
      throw error
    }
    // Do not cache the post-write fingerprint: an external write landing between
    // the rename and a stat would pin the cache to the external document while the
    // cache value is ours, hiding every later external change. The next read stats.
    this.cached = undefined
    this.lastStatus = 'ok'
    return next
  }

  /**
   * Cache key for the current on-disk state.
   *
   * `mtimeMs + size` is enough: the settings page is the only writer and every
   * write changes both. A missing file maps to the empty key.
   */
  fingerprint(): string {
    try {
      const info = statSync(this.file, { throwIfNoEntry: false })
      return info === undefined ? 'missing' : `${info.mtimeMs}:${info.size}`
    } catch {
      return 'missing'
    }
  }

  /** Asynchronous counterpart of {@link fingerprint}. */
  async fingerprintAsync(): Promise<string> {
    try {
      const info = await stat(this.file)
      return `${info.mtimeMs}:${info.size}`
    } catch {
      return 'missing'
    }
  }

  /** Build the next document: current revision + 1, version pinned to v2. */
  private nextDocument(document: PoolDocument, currentRevision: number): PoolDocument {
    return {
      version: POOL_DOCUMENT_VERSION,
      revision: currentRevision + 1,
      strategy: document.strategy,
      endpoints: document.endpoints.map((endpoint) => ({ ...endpoint })),
    }
  }

  /** Serialize one document, refusing anything above the on-disk bound. */
  private serialize(document: PoolDocument): string {
    const content = `${JSON.stringify(document, null, 2)}\n`
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > MAX_POOL_DOCUMENT_BYTES) {
      throw new Error(
        `pool document is too large to persist (${bytes} > ${MAX_POOL_DOCUMENT_BYTES} bytes)`,
      )
    }
    return content
  }

  /** Size encoded in a `mtimeMs:size` fingerprint; `Infinity` when unparsable. */
  private sizeOf(fingerprint: string): number {
    const separator = fingerprint.indexOf(':')
    if (separator < 0) return Number.POSITIVE_INFINITY
    const size = Number(fingerprint.slice(separator + 1))
    return Number.isFinite(size) ? size : Number.POSITIVE_INFINITY
  }

  private tempPath(): string {
    tempCounter += 1
    return `${this.file}.${process.pid}.${tempCounter}.tmp`
  }

  private removeTempSync(temp: string): void {
    try {
      unlinkSync(temp)
    } catch {
      // Best effort: the rename error is the actionable failure.
    }
  }

  private async removeTemp(temp: string): Promise<void> {
    try {
      await unlink(temp)
    } catch {
      // Best effort: the rename error is the actionable failure.
    }
  }

  private warn(message: string): void {
    if (!this.warnings.includes(message)) this.warnings.push(message)
  }
}

/** Default pool file inside `$DSH_HOME`. */
export function defaultPoolFile(dshHome: string): string {
  return join(dshHome, 'storages', 'anysearch-loop', 'pool.json')
}
