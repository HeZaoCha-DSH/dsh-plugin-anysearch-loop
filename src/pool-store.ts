/**
 * Durable key-pool document.
 *
 * The settings page writes here; the plugin reads here first when it builds an
 * engine. Writes are atomic (unique temp + rename) because two windows can save
 * at once, and reads are cached by `mtimeMs + size` so the per-request check is
 * an integer compare instead of a JSON parse.
 *
 * The file never contains key material: only endpoint ids and credential
 * references, which are already visible in the composition.
 */

import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  emptyPoolDocument,
  validatePoolDocument,
  type PoolDocument,
} from './pool-schema.js'

/** Monotonic suffix so concurrent saves never share a temp file. */
let tempCounter = 0

interface CachedRead {
  key: string
  document: PoolDocument
}

/** One pool document on disk, with a cheap change fingerprint. */
export class PoolStore {
  private cached: CachedRead | undefined
  readonly file: string
  private readonly warnings: string[] = []

  constructor(file: string) {
    this.file = file
  }

  /** Non-fatal problems seen while loading (corrupt file recovery). */
  currentWarnings(): string[] {
    return [...this.warnings]
  }

  /**
   * Read the document, parsing only when the file changed.
   *
   * A missing file is an empty pool; a corrupt file is quarantined to the
   * warning list and treated as empty so a bad write can never brick startup.
   */
  read(): PoolDocument {
    const key = this.fingerprint()
    if (this.cached !== undefined && this.cached.key === key) return this.cached.document
    let document: PoolDocument
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      const result = validatePoolDocument(parsed)
      if (result.ok) {
        document = result.document
      } else {
        this.warn(`pool document at ${this.file} is invalid; using an empty pool`)
        document = emptyPoolDocument()
      }
    } catch {
      this.warn(`pool document at ${this.file} could not be read; using an empty pool`)
      document = emptyPoolDocument()
    }
    this.cached = { key, document }
    return document
  }

  /** Whether the stored document has any endpoint at all. */
  hasEndpoints(): boolean {
    return this.read().endpoints.length > 0
  }

  /**
   * Replace the document and bump the revision.
   *
   * @param document - already-validated document (revision is ignored).
   * @returns the persisted document with its new revision.
   */
  write(document: PoolDocument): PoolDocument {
    const next: PoolDocument = {
      revision: this.read().revision + 1,
      strategy: document.strategy,
      endpoints: document.endpoints.map((endpoint) => ({ ...endpoint })),
    }
    mkdirSync(dirname(this.file), { recursive: true })
    const temp = this.tempPath()
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    try {
      renameSync(temp, this.file)
    } catch (error) {
      try {
        unlinkSync(temp)
      } catch {
        // Best effort: the rename error is the actionable failure.
      }
      throw error
    }
    this.cached = undefined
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
      const stat = statSync(this.file, { throwIfNoEntry: false })
      return stat === undefined ? 'missing' : `${stat.mtimeMs}:${stat.size}`
    } catch {
      return 'missing'
    }
  }

  private tempPath(): string {
    tempCounter += 1
    return `${this.file}.${process.pid}.${tempCounter}.tmp`
  }

  private warn(message: string): void {
    if (!this.warnings.includes(message)) this.warnings.push(message)
  }
}

/** Default pool file inside `$DSH_HOME`. */
export function defaultPoolFile(dshHome: string): string {
  return join(dshHome, 'storages', 'anysearch-loop', 'pool.json')
}
