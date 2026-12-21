/**
 * Unit: asynchronous telemetry persistence.
 *
 * The request path must never do synchronous file I/O, so these tests pin the
 * three properties the host relies on: a background schedule that coalesces,
 * a `flush()` that a shutdown can await, and an atomic write that leaves no
 * partial file behind.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_TELEMETRY_SNAPSHOT_BYTES,
  TelemetryPersister,
} from '../../src/telemetry-persister.js'
import { readDailyCounters } from '../../src/telemetry-file.js'
import { emptyDaily, type DailyCounters } from '../../src/telemetry.js'

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

function tempTarget(nested = false): string {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-telemetry-'))
  return nested ? join(workspace, 'nested', 'sub', 'telemetry.json') : join(workspace, 'telemetry.json')
}

function counters(patch: Partial<DailyCounters> = {}): DailyCounters {
  return { ...emptyDaily('2026-11-07'), ...patch }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('TelemetryPersister', () => {
  it('persists the newest counters on flush and leaves no temp file behind', async () => {
    const file = tempTarget()
    let current = counters({ calls: 1 })
    const persister = new TelemetryPersister(file, () => current)
    persister.schedule()
    // The write must observe this value, not the one captured at schedule time.
    current = counters({ calls: 3, succeeded: 2, failed: 1 })
    await persister.flush()

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(current)
    expect(readdirSync(dirname(file))).toEqual(['telemetry.json'])
    expect(persister.pending()).toBe(false)
  })

  it('coalesces many schedule calls into at most one extra write', async () => {
    const file = tempTarget()
    const writes: string[] = []
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    // A stable snapshot: flush must not keep rewriting because the producer
    // observes the write counter.
    const persister = new TelemetryPersister(file, () => counters({ calls: 2 }), {
      write: async (_target, content) => {
        writes.push(content)
        if (writes.length === 1) await gate
      },
    })
    persister.schedule()
    await waitFor(() => writes.length === 1)
    persister.schedule()
    persister.schedule()
    persister.schedule()
    release?.()
    await persister.flush()

    expect(writes).toHaveLength(2)
    expect(JSON.parse(writes[1] ?? '{}')).toEqual(counters({ calls: 2 }))
  })

  it('flush waits for an in-flight write instead of resolving early', async () => {
    const file = tempTarget()
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const persister = new TelemetryPersister(file, () => counters(), {
      write: async (target, content) => {
        writeFileSync(target, content, 'utf8')
        await gate
      },
    })
    persister.schedule()
    let flushed = false
    const flushing = persister.flush().then(() => {
      flushed = true
    })
    await Promise.resolve()
    expect(flushed).toBe(false)
    release?.()
    await flushing
    expect(flushed).toBe(true)
    expect(existsSync(file)).toBe(true)
  })

  it('reports a write failure through the warn sink and still settles', async () => {
    const file = tempTarget()
    const warnings: string[] = []
    const persister = new TelemetryPersister(file, () => counters(), {
      warn: (message) => warnings.push(message),
      write: async () => {
        throw new Error('disk full')
      },
    })
    persister.schedule()
    await expect(persister.flush()).resolves.toBeUndefined()
    expect(warnings.some((warning) => warning.includes('disk full'))).toBe(true)
    expect(existsSync(file)).toBe(false)
  })

  it('refuses a snapshot above the size cap and says why', async () => {
    const file = tempTarget()
    const warnings: string[] = []
    const oversized = counters({ day: 'x'.repeat(MAX_TELEMETRY_SNAPSHOT_BYTES) })
    const persister = new TelemetryPersister(file, () => oversized, {
      warn: (message) => warnings.push(message),
    })
    await persister.flush()
    expect(warnings.some((warning) => warning.includes('exceeds'))).toBe(true)
    expect(existsSync(file)).toBe(false)
  })

  it('creates the parent directory on demand', async () => {
    const file = tempTarget(true)
    mkdirSync(dirname(dirname(file)), { recursive: true })
    const persister = new TelemetryPersister(file, () => counters({ calls: 7 }))
    await persister.flush()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ calls: 7 })
  })

  it('serializes writers of the same file through unique temp names', async () => {
    const file = tempTarget()
    const first = new TelemetryPersister(file, () => counters({ calls: 1 }))
    const second = new TelemetryPersister(file, () => counters({ calls: 2 }))
    first.schedule()
    second.schedule()
    await Promise.all([first.flush(), second.flush()])

    const parsed = JSON.parse(readFileSync(file, 'utf8')) as DailyCounters
    expect([1, 2]).toContain(parsed.calls)
    // Every writer used its own temp file and renamed it away: nothing is left.
    expect(readdirSync(dirname(file))).toEqual(['telemetry.json'])
  })

  it('starts a fresh write when scheduled again after a flush', async () => {
    const file = tempTarget()
    let current = counters({ calls: 1 })
    const persister = new TelemetryPersister(file, () => current)
    await persister.flush()
    current = counters({ calls: 2 })
    persister.schedule()
    await persister.flush()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(counters({ calls: 2 }))
  })

  it('overwrites a pre-existing corrupt file atomically', async () => {
    const file = tempTarget()
    writeFileSync(file, '{not json', 'utf8')
    const persister = new TelemetryPersister(file, () => counters({ calls: 5 }))
    await persister.flush()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ calls: 5 })
    expect(readdirSync(dirname(file))).toEqual(['telemetry.json'])
  })

  it('schedule() is fire-and-forget: it returns while the write is still pending', async () => {
    let release: (() => void) | undefined
    const contents: string[] = []
    let writeCount = 0
    const persister = new TelemetryPersister(tempTarget(), () => counters({ calls: 3 }), {
      write: async (_file, content) => {
        contents.push(content)
        writeCount += 1
        // Only the first write is held open; later flushes settle immediately.
        if (writeCount === 1) {
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
      },
    })

    // Returns immediately even though the injected writer has not settled yet.
    expect(persister.schedule()).toBeUndefined()
    expect(persister.pending()).toBe(true)
    expect(contents).toHaveLength(1)
    expect(release).toBeTypeOf('function')

    release?.()
    await persister.flush()
    expect(persister.pending()).toBe(false)
    expect(contents.at(-1)).toContain('"calls":3')
  })

  it('never calls the synchronous filesystem API on the recording path', () => {
    // The request path is `schedule()`; persistence runs through `node:fs/promises`
    // only. Static assertion here, dynamic behaviour is covered above.
    const source = readFileSync(new URL('../../src/telemetry-persister.ts', import.meta.url), 'utf8')
    expect(source).toContain("from 'node:fs/promises'")
    expect(source).not.toMatch(/(?:writeFileSync|renameSync|mkdirSync|unlinkSync|statSync)\s*\(/u)
  })

  it('ignores oversized telemetry files during startup restore', () => {
    const file = tempTarget()
    writeFileSync(file, ' '.repeat(MAX_TELEMETRY_SNAPSHOT_BYTES + 1), 'utf8')
    expect(readDailyCounters(file)).toBeUndefined()
  })
})
