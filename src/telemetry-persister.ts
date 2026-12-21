/**
 * Asynchronous telemetry persistence.
 *
 * The settings overview shows a real "today" number, so counters have to reach
 * disk without synchronous I/O on the request path. This module owns that:
 * `schedule()` is a fire-and-forget nudge from the recording path, writes are
 * coalesced (at most one in flight, one collapsed pending snapshot) and
 * `flush()` is awaitable for shutdown.
 *
 * Writes are atomic: a unique temp file in the target directory plus rename, so
 * a crash never leaves a half-written document behind. A persistence failure is
 * reported through the warn sink and never fails a request or a shutdown; the
 * counters are an operational hint, not an account of record.
 */

import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { DailyCounters } from './telemetry.js'

/** Upper bound for one persisted snapshot; the document is four small fields. */
export const MAX_TELEMETRY_SNAPSHOT_BYTES = 64 * 1024

/** Test seam for the persist call. */
export type TelemetryWrite = (file: string, content: string) => Promise<void>

/** Options for {@link TelemetryPersister}. */
export interface TelemetryPersisterOptions {
  /** Sink for persistence problems; the host passes its Cordis logger. */
  warn?: (message: string) => void
  /** Replace the atomic writer (tests only). */
  write?: TelemetryWrite
}

/** Monotonic suffix so concurrent saves never share a temp file. */
let tempCounter = 0

/**
 * Fire-and-forget, coalescing persistence for the daily call counters.
 *
 * The recording path only ever calls {@link schedule}, which touches two
 * booleans; the actual `writeFile`/`rename` pair happens on the microtask queue
 * and is shared by every call that arrives while it runs.
 */
export class TelemetryPersister {
  private readonly file: string
  private readonly snapshot: () => DailyCounters
  private readonly warn: (message: string) => void
  private readonly write: TelemetryWrite
  private dirty = false
  private running: Promise<void> | undefined
  private failing = false
  private readonly reportedOnce = new Set<string>()
  /** Content of the last successful write, so flush does not rewrite it. */
  private lastContent: string | undefined

  /**
   * @param file - target file inside `$DSH_HOME/storages/anysearch-loop`.
   * @param snapshot - producer evaluated once per write, so the write always
   *   persists the newest counters instead of a snapshot captured at schedule time.
   * @param options - warn sink and test writer seam.
   */
  constructor(file: string, snapshot: () => DailyCounters, options: TelemetryPersisterOptions = {}) {
    this.file = file
    this.snapshot = snapshot
    this.warn = options.warn ?? ((): void => undefined)
    this.write = options.write ?? writeSnapshotAtomic
  }

  /** Ask for a background write; coalesces with any write already running. */
  schedule(): void {
    this.dirty = true
    // A scheduled write is background work: a throwing warn sink must not turn
    // into an unhandled rejection that crashes the host process.
    void this.start().catch(() => undefined)
  }

  /**
   * Resolve after every pending counter write has settled (shutdown path).
   *
   * Waits for the write that is currently running and for any coalesced follow-up,
   * then persists the newest counters if nothing has written them yet: a shutdown
   * between the periodic snapshots must not lose the final few calls.
   */
  async flush(): Promise<void> {
    while (this.running !== undefined || this.dirty) {
      await this.start()
    }
    const content = this.serialize()
    if (content === undefined || content === this.lastContent) return
    this.dirty = true
    await this.start()
  }

  /** Whether a write is scheduled or in flight (tests and diagnostics). */
  pending(): boolean {
    return this.dirty || this.running !== undefined
  }

  private start(): Promise<void> {
    if (this.running !== undefined) return this.running
    this.running = this.drain().finally(() => {
      this.running = undefined
    })
    return this.running
  }

  private async drain(): Promise<void> {
    while (this.dirty) {
      // Clear first: a schedule() that arrives during the write re-marks the
      // snapshot and produces exactly one more write with the newer counters.
      this.dirty = false
      const content = this.serialize()
      if (content === undefined) continue
      try {
        await this.write(this.file, content)
        this.lastContent = content
        this.failing = false
      } catch (error) {
        // One warning per failure streak: a read-only disk must not spam a line
        // per call; the next success re-arms it.
        if (!this.failing) {
          this.failing = true
          this.report(`telemetry counters could not be persisted: ${errorMessage(error)}`)
        }
      }
    }
  }

  /** Serialize the newest counters, or report why one snapshot is unusable. */
  private serialize(): string | undefined {
    let content: string
    try {
      content = `${JSON.stringify(this.snapshot())}\n`
    } catch (error) {
      this.reportOnce('serialize', `telemetry counters could not be serialized: ${errorMessage(error)}`)
      return undefined
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_TELEMETRY_SNAPSHOT_BYTES) {
      this.reportOnce(
        'oversize',
        `telemetry snapshot at ${this.file} exceeds ${MAX_TELEMETRY_SNAPSHOT_BYTES} bytes; not persisted`,
      )
      return undefined
    }
    return content
  }

  /** Warn sink that can never fail persistence itself. */
  private report(message: string): void {
    try {
      this.warn(message)
    } catch {
      // A logger failure must not fail persistence or the host.
    }
  }

  /** Report one static problem once; retrying the same snapshot is pointless. */
  private reportOnce(key: string, message: string): void {
    if (this.reportedOnce.has(key)) return
    this.reportedOnce.add(key)
    this.report(message)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Write one snapshot atomically.
 *
 * The temp name carries pid and a monotonic counter, so two plugin instances (or
 * an HMR reload next to the old fiber) can never clobber each other's partial
 * file; rename is atomic on the same volume.
 */
async function writeSnapshotAtomic(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  tempCounter += 1
  const temp = `${file}.${process.pid}.${tempCounter}.tmp`
  try {
    await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, file)
  } catch (error) {
    try {
      await unlink(temp)
    } catch {
      // Best effort: the write/rename error is the actionable failure.
    }
    throw error
  }
}
