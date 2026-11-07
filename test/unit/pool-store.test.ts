/**
 * Unit: durable key-pool document.
 *
 * The settings page is the only writer, but two windows (or a save and a CLI
 * write) can interleave, so these tests pin the atomic-write, bounded-read and
 * cheap-change-detection behaviour both the startup path and the request path
 * depend on.
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { POOL_DOCUMENT_VERSION } from '../../src/pool-schema.js'
import { PoolLockTimeoutError, withPoolLock } from '../../src/pool-lock.js'
import {
  MAX_POOL_DOCUMENT_BYTES,
  PoolRevisionConflictError,
  PoolStore,
  PoolWriteBusyError,
  defaultPoolFile,
} from '../../src/pool-store.js'

/**
 * Rename contention probe.
 *
 * `node:fs/promises` is mocked in this file only; the wrapper delegates to the
 * real implementation unless a test arm the probe, so the other cases keep
 * exercising the production writer.
 */
const renameProbe = vi.hoisted(() => ({
  enforce: false,
  failures: 0,
  code: 'EBUSY',
  calls: 0,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      renameProbe.calls += 1
      if (renameProbe.enforce && renameProbe.failures > 0) {
        renameProbe.failures -= 1
        const error = new Error(`rename failed: ${renameProbe.code}`) as NodeJS.ErrnoException
        error.code = renameProbe.code
        throw error
      }
      return actual.rename(from, to)
    },
  }
})

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
  renameProbe.enforce = false
  renameProbe.failures = 0
  renameProbe.calls = 0
  renameProbe.code = 'EBUSY'
  vi.restoreAllMocks()
})

function tempStore(): PoolStore {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-pool-'))
  return new PoolStore(join(workspace, 'pool.json'))
}

const DOC = { version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'round-robin' as const, endpoints: [] }

describe('PoolStore', () => {
  it('starts empty when nothing was saved yet', () => {
    const store = tempStore()
    expect(store.hasEndpoints()).toBe(false)
    expect(store.read()).toEqual({ version: 2, revision: 0, strategy: 'round-robin', endpoints: [] })
  })

  it('round-trips a document, pins the version and bumps the revision on every write', () => {
    const store = tempStore()
    // A v1 caller (no version field is not representable in the type, so the
    // legacy path is covered through a hand-written file below).
    const first = store.write({
      ...DOC,
      strategy: 'least-used',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    expect(first.version).toBe(POOL_DOCUMENT_VERSION)
    expect(first.revision).toBe(1)
    const second = store.write({
      ...DOC,
      strategy: 'least-used',
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2', account: 'b', dailyQuota: 500, baseURL: 'https://eu.example.com', priority: 5 },
      ],
    })
    expect(second.revision).toBe(2)
    expect(second.endpoints[1]).toEqual({
      id: 'k2',
      apiKeyEnv: 'ANYSEARCH_KEY_2',
      account: 'b',
      dailyQuota: 500,
      baseURL: 'https://eu.example.com',
      priority: 5,
    })
    expect(store.hasEndpoints()).toBe(true)
    expect(JSON.parse(readFileSync(store.file, 'utf8'))).toMatchObject({ version: 2, revision: 2 })
  })

  it('accepts a legacy v1 file and normalizes it in memory', () => {
    const store = tempStore()
    writeFileSync(
      store.file,
      JSON.stringify({ revision: 7, strategy: 'latency', endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }] }),
      'utf8',
    )
    const document = store.read()
    expect(document).toMatchObject({ version: 2, revision: 7, strategy: 'latency' })
    expect(document.endpoints).toEqual([{ id: 'k1', apiKeyEnv: 'K1' }])
  })

  it('detects on-disk changes through the sync and async fingerprints', async () => {
    const store = tempStore()
    store.write({ ...DOC, endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }] })
    const before = store.fingerprint()
    const beforeAsync = await store.fingerprintAsync()
    expect(store.fingerprint()).toBe(before)
    expect(beforeAsync).toBe(before)
    store.write({ ...DOC, revision: 1 })
    expect(store.fingerprint()).not.toBe(before)
    expect(await store.fingerprintAsync()).not.toBe(before)
    expect(store.hasEndpoints()).toBe(false)
    expect(await store.hasEndpointsAsync()).toBe(false)
  })

  it('reads asynchronously and treats a missing file as an empty pool', async () => {
    const store = tempStore()
    const empty = await store.readAsync()
    expect(empty).toEqual({ version: 2, revision: 0, strategy: 'round-robin', endpoints: [] })
    store.write({ ...DOC, endpoints: [{ id: 'k1', apiKeyEnv: 'K1', priority: 1 }] })
    expect(await store.readAsync()).toMatchObject({ revision: 1, endpoints: [{ id: 'k1', priority: 1 }] })
  })

  it('inspects a corrupt document without losing the distinction from "missing"', async () => {
    const store = tempStore()
    writeFileSync(store.file, '{not json', 'utf8')
    const inspection = await store.inspectAsync()
    expect(inspection.status).toBe('corrupt')
    expect(inspection.fingerprint).not.toBe('missing')
    expect(inspection.warning).toContain('could not be read')
    expect(store.read().endpoints).toEqual([])
    expect(store.currentWarnings().length).toBeGreaterThan(0)
  })

  it('classifies a contract-violating document as corrupt with the offending paths', async () => {
    const store = tempStore()
    writeFileSync(
      store.file,
      JSON.stringify({ version: 2, revision: 1, strategy: 'round-robin', endpoints: [{ id: 'bad id', apiKeyEnv: 'K1' }] }),
      'utf8',
    )
    const inspection = await store.inspectAsync()
    expect(inspection.status).toBe('corrupt')
    expect(inspection.warning).toContain('endpoints[0].id')
    expect(store.read().endpoints).toEqual([])
    expect(store.currentWarnings().some((warning) => warning.includes('invalid'))).toBe(true)
  })

  it('rejects a document from a newer writer and keeps the file untouched', async () => {
    const store = tempStore()
    writeFileSync(
      store.file,
      JSON.stringify({ version: 99, revision: 1, strategy: 'round-robin', endpoints: [] }),
      'utf8',
    )
    const inspection = await store.inspectAsync()
    expect(inspection.status).toBe('corrupt')
    expect(inspection.warning).toContain('version')
    expect(store.read().version).toBe(POOL_DOCUMENT_VERSION)
  })

  it('refuses to load or persist a document above the on-disk bound', () => {
    const store = tempStore()
    writeFileSync(store.file, 'x'.repeat(MAX_POOL_DOCUMENT_BYTES + 1), 'utf8')
    expect(store.read().endpoints).toEqual([])
    expect(store.currentWarnings().some((warning) => warning.includes('exceeds'))).toBe(true)

    const huge = {
      ...DOC,
      endpoints: [{ id: 'k', apiKeyEnv: 'K', note: 'x'.repeat(MAX_POOL_DOCUMENT_BYTES) }],
    }
    expect(() => store.write(huge)).toThrow(/too large to persist/u)
  })

  it('writes asynchronously, atomically and leaves no temp file behind', async () => {
    const store = tempStore()
    const saved = await store.writeAsync({
      ...DOC,
      strategy: 'latency',
      endpoints: [{ id: 'k1', apiKeyEnv: 'K1', baseURL: 'https://a.example.com' }],
    })
    expect(saved).toMatchObject({ version: 2, revision: 1, strategy: 'latency' })
    expect(JSON.parse(readFileSync(store.file, 'utf8'))).toMatchObject({ revision: 1 })
    expect(readdirSync(join(store.file, '..'))).toEqual(['pool.json'])
    expect(existsSync(store.file)).toBe(true)
  })

  it('serializes concurrent asynchronous saves so revisions stay unique', async () => {
    const store = tempStore()
    const saved = await Promise.all(
      Array.from({ length: 8 }, (_value, index) =>
        store.writeAsync({
          ...DOC,
          revision: 0,
          strategy: 'round-robin',
          endpoints: [{ id: 'k' + String(index), apiKeyEnv: 'K' + String(index) }],
        }),
      ),
    )
    expect(saved.map((document) => document.revision).sort((left, right) => left - right)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ])
    const parsed = JSON.parse(readFileSync(store.file, 'utf8')) as { version: number; endpoints: unknown[] }
    expect(parsed.version).toBe(POOL_DOCUMENT_VERSION)
    expect(parsed.endpoints).toHaveLength(1)
    expect(readdirSync(join(store.file, '..'))).toEqual(['pool.json'])
  })

  it('rejects a CAS mismatch atomically and keeps the document on disk', async () => {
    const store = tempStore()
    const first = await store.writeAsync({ ...DOC, endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }] }, 0)
    expect(first.revision).toBe(1)

    // The page still thinks revision 0, but the file is at 1: report the conflict
    // and do not touch the file.
    await expect(
      store.writeAsync({ ...DOC, endpoints: [{ id: 'page', apiKeyEnv: 'PAGE' }] }, 0),
    ).rejects.toBeInstanceOf(PoolRevisionConflictError)
    expect(JSON.parse(readFileSync(store.file, 'utf8'))).toMatchObject({
      revision: 1,
      endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }],
    })

    const second = await store.writeAsync({ ...DOC, endpoints: [{ id: 'k2', apiKeyEnv: 'K2' }] }, 1)
    expect(second.revision).toBe(2)
  })

  it('refuses to overwrite a corrupt or future-versioned file through writeAsync', async () => {
    const store = tempStore()
    writeFileSync(
      store.file,
      JSON.stringify({ version: 9, revision: 5, strategy: 'round-robin', endpoints: [] }),
      'utf8',
    )
    await expect(store.writeAsync(DOC, 5)).rejects.toBeInstanceOf(PoolRevisionConflictError)
    // Downgrade protection: the newer writer's document is still byte-for-byte there.
    expect(JSON.parse(readFileSync(store.file, 'utf8'))).toMatchObject({ version: 9, revision: 5 })
  })

  it('detects an external write between the inspection and the rename', async () => {
    const store = tempStore()
    const realFingerprint = store.fingerprintAsync.bind(store)
    let calls = 0
    store.fingerprintAsync = async () => {
      calls += 1
      // First call (inspection) sees "missing"; the pre-rename check sees a change.
      return calls === 1 ? realFingerprint() : `external:${calls}`
    }
    await expect(store.writeAsync(DOC, 0)).rejects.toBeInstanceOf(PoolRevisionConflictError)
    expect(existsSync(store.file)).toBe(false)
  })

  it('retries a transient rename contention and still persists', async () => {
    const store = tempStore()
    renameProbe.enforce = true
    renameProbe.failures = 2
    renameProbe.code = 'EBUSY'

    const saved = await store.writeAsync(DOC, 0)
    expect(saved.revision).toBe(1)
    // Initial attempt plus two retries; the third rename wins.
    expect(renameProbe.calls).toBe(3)
    expect(JSON.parse(readFileSync(store.file, 'utf8'))).toMatchObject({ revision: 1 })
  })

  it('maps persistent rename contention to a busy error instead of a raw EPERM', async () => {
    const store = tempStore()
    renameProbe.enforce = true
    renameProbe.failures = 99
    renameProbe.code = 'EPERM'

    await expect(store.writeAsync(DOC, 0)).rejects.toBeInstanceOf(PoolWriteBusyError)
    expect(existsSync(store.file)).toBe(false)
    // The unique temp file was cleaned up: only the workspace directory remains.
    expect(readdirSync(join(store.file, '..'))).toEqual([])
  })

  it('does not mask a non-contention write failure', async () => {
    const store = tempStore()
    renameProbe.enforce = true
    renameProbe.failures = 1
    renameProbe.code = 'ENOSPC'

    await expect(store.writeAsync(DOC, 0)).rejects.toMatchObject({ code: 'ENOSPC' })
  })

  it('writes valid JSON even when synchronous saves race', async () => {
    const store = tempStore()
    await Promise.all(
      Array.from({ length: 8 }, (_value, index) =>
        Promise.resolve().then(() => {
          store.write({
            ...DOC,
            revision: index,
            endpoints: [{ id: 'k' + String(index), apiKeyEnv: 'K' + String(index) }],
          })
        }),
      ),
    )
    const parsed = JSON.parse(readFileSync(store.file, 'utf8')) as { endpoints: unknown[] }
    expect(parsed.endpoints).toHaveLength(1)
  })

  it('exposes the default pool file inside the state directory', () => {
    expect(defaultPoolFile('/home/user/.dsh')).toBe(
      join('/home/user/.dsh', 'storages', 'anysearch-loop', 'pool.json'),
    )
  })

  it('reports whether a document exists and what the last read saw', () => {
    const store = tempStore()
    expect(store.hasDocument()).toBe(false)
    expect(store.lastReadStatus()).toBe('missing')

    store.write({ ...DOC, strategy: 'least-used' })
    expect(store.hasDocument()).toBe(true)
    expect(store.lastReadStatus()).toBe('ok')

    writeFileSync(store.file, '{broken', 'utf8')
    expect(store.hasDocument()).toBe(true)
    expect(store.read().endpoints).toEqual([])
    expect(store.lastReadStatus()).toBe('corrupt')
  })

  it('treats a strategy-only document (zero endpoints) as an existing document', async () => {
    const store = tempStore()
    await store.writeAsync({ ...DOC, strategy: 'latency', endpoints: [] }, 0)
    expect(store.hasDocument()).toBe(true)
    expect((await store.inspectAsync()).status).toBe('ok')
    expect(store.read().endpoints).toEqual([])
  })

  it('fails with PoolLockTimeoutError when another process holds the lock', async () => {
    const store = tempStore()
    const file = store.file
    let release: (() => void) | undefined
    const holder = withPoolLock(file, () => new Promise<void>((resolve) => {
      release = resolve
    }))
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20)
    })
    try {
      const locked = new PoolStore(file, { lock: { timeoutMs: 80 } })
      await expect(locked.writeAsync(DOC, 0)).rejects.toBeInstanceOf(PoolLockTimeoutError)
      expect(existsSync(file)).toBe(false)
    } finally {
      release?.()
      await holder
    }
  })

  it('keeps exactly one winner when two stores save the same revision in ten rounds', async () => {
    const first = tempStore()
    const second = new PoolStore(first.file, { lock: { timeoutMs: 1_000 } })
    for (let round = 0; round < 10; round += 1) {
      const current = (await first.inspectAsync()).document?.revision ?? 0
      const outcomes = await Promise.allSettled([
        first.writeAsync({ ...DOC, strategy: 'latency', endpoints: [{ id: 'a' + String(round), apiKeyEnv: 'A' }] }, current),
        second.writeAsync({ ...DOC, strategy: 'least-used', endpoints: [{ id: 'b' + String(round), apiKeyEnv: 'B' }] }, current),
      ])
      const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled')
      const rejected = outcomes.filter((outcome) => outcome.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(PoolRevisionConflictError)
      const disk = JSON.parse(readFileSync(first.file, 'utf8')) as { revision: number; endpoints: Array<{ id: string }> }
      expect(disk.revision).toBe(current + 1)
      expect(disk.endpoints).toHaveLength(1)
      expect(existsSync(`${first.file}.lock`)).toBe(false)
    }
  })

  it('serializes two stores writing without an expected revision', async () => {
    const first = tempStore()
    const second = new PoolStore(first.file, { lock: { timeoutMs: 1_000 } })
    const [a, b] = await Promise.all([
      first.writeAsync({ ...DOC, endpoints: [{ id: 'a', apiKeyEnv: 'A' }] }),
      second.writeAsync({ ...DOC, endpoints: [{ id: 'b', apiKeyEnv: 'B' }] }),
    ])
    expect([a.revision, b.revision].sort((left, right) => left - right)).toEqual([1, 2])
    const disk = JSON.parse(readFileSync(first.file, 'utf8')) as { revision: number; endpoints: Array<{ id: string }> }
    expect(disk.revision).toBe(2)
    expect(disk.endpoints).toHaveLength(1)
    expect(existsSync(`${first.file}.lock`)).toBe(false)
  })
})
