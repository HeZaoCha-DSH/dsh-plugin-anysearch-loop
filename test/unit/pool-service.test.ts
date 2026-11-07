/**
 * Unit: the effective key-pool resolution.
 *
 * These tests pin the source priority (`pool.json` > settings service >
 * composition), the async external-write detection that keeps `statSync` off the
 * request path, the CAS save, and the "corrupt file keeps the last good snapshot"
 * rule.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { POOL_DOCUMENT_VERSION, type PoolDocument } from '../../src/pool-schema.js'
import { PoolService, type PoolResolution, type PoolServiceOptions } from '../../src/pool-service.js'
import { PoolStore, PoolWriteBusyError } from '../../src/pool-store.js'
import { withPoolLock } from '../../src/pool-lock.js'
import type { PoolSettingsView } from '../../src/settings.js'

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
  vi.restoreAllMocks()
})

const COMPOSITION = {
  strategy: 'round-robin' as const,
  endpoints: [
    {
      id: 'endpoint-1',
      apiKeyEnv: 'ANYSEARCH_API_KEY',
      baseURL: 'https://api.anysearch.com',
      account: 'endpoint-1',
      dailyQuota: 1000,
      priority: 0,
      enabled: true,
    },
  ],
}

function tempStore(): PoolStore {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-service-'))
  return new PoolStore(join(workspace, 'pool.json'))
}

function document(patch: Partial<PoolDocument> = {}): PoolDocument {
  return {
    version: POOL_DOCUMENT_VERSION,
    revision: 0,
    strategy: 'round-robin',
    endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    ...patch,
  }
}

function service(store: PoolStore, patch: Partial<PoolServiceOptions> = {}): PoolService {
  return new PoolService({ store, composition: COMPOSITION, ...patch })
}

describe('PoolService', () => {
  it('falls back to the composition configuration when nothing was saved', () => {
    const pool = service(tempStore())
    const resolution = pool.resolve()
    expect(resolution).toMatchObject({ source: 'composition', revision: 0, strategy: 'round-robin' })
    expect(resolution.endpoints).toEqual(COMPOSITION.endpoints)
    expect(pool.view()).toBeUndefined()
    expect(pool.document()).toEqual({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [],
    })
    expect(pool.signature()).toContain('composition')
  })

  it('falls back to the legacy settings service when the pool file is empty', () => {
    const settings: PoolSettingsView = {
      strategy: 'latency',
      endpoints: [{ id: 's1', apiKeyEnv: 'SETTINGS_KEY' }],
    }
    const pool = service(tempStore(), { readSettings: () => settings })
    expect(pool.resolve()).toMatchObject({ source: 'settings', revision: 0, strategy: 'latency' })
    expect(pool.view()).toEqual(settings)
    expect(pool.signature()).toContain('settings')
  })

  it('lets a pool document with endpoints win over the settings service', () => {
    const store = tempStore()
    store.write(document({ revision: 0, strategy: 'least-used' }))
    const readSettings = vi.fn(() => ({ strategy: 'latency' as const, endpoints: [] }))
    const pool = service(store, { readSettings })
    expect(pool.resolve()).toMatchObject({ source: 'pool', revision: 1, strategy: 'least-used' })
    expect(pool.view()).toEqual({
      strategy: 'least-used',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    expect(readSettings).not.toHaveBeenCalled()
  })

  it('survives a settings reader that throws', () => {
    const pool = service(tempStore(), {
      readSettings: () => {
        throw new Error('malformed settings')
      },
    })
    expect(pool.resolve().source).toBe('composition')
  })

  it('adopts an external CLI write after an async refresh and notifies listeners', async () => {
    const store = tempStore()
    const pool = service(store)
    const changes: PoolResolution[] = []
    const unsubscribe = pool.onDidChange((resolution) => changes.push(resolution))

    writeFileSync(
      store.file,
      JSON.stringify({
        version: 2,
        revision: 4,
        strategy: 'latency',
        endpoints: [{ id: 'cli', apiKeyEnv: 'CLI_KEY', baseURL: 'https://eu.example.com', priority: 3 }],
      }),
      'utf8',
    )
    await expect(pool.refresh(0)).resolves.toBe(true)
    expect(pool.resolve()).toMatchObject({ source: 'pool', revision: 4, strategy: 'latency' })
    expect(pool.view()?.endpoints[0]).toMatchObject({ id: 'cli', baseURL: 'https://eu.example.com', priority: 3 })
    expect(changes).toHaveLength(1)
    unsubscribe()
    await pool.refresh(0)
    expect(changes).toHaveLength(1)
  })

  it('throttles the external-write stat through the injected clock', async () => {
    const store = tempStore()
    let now = 1_000
    const pool = service(store, { now: () => now, refreshIntervalMs: 1_000 })
    writeFileSync(store.file, JSON.stringify(document({ revision: 1 })), 'utf8')
    // The constructor read is fresh; the first TTL window is still open.
    now += 1_000
    await expect(pool.refresh()).resolves.toBe(true)

    // Larger than the first write so the mtime+size fingerprint changes even when
    // both writes land inside the same millisecond (Windows mtime resolution).
    writeFileSync(
      store.file,
      JSON.stringify(
        document({
          revision: 2,
          endpoints: [
            { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
            { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2' },
          ],
        }),
      ),
      'utf8',
    )
    // Within the TTL: no stat, no adoption.
    await expect(pool.refresh()).resolves.toBe(false)
    expect(pool.document().revision).toBe(1)

    now += 1_000
    await expect(pool.refresh()).resolves.toBe(true)
    expect(pool.document().revision).toBe(2)
  })

  it('keeps the last good snapshot when an external write is corrupt', async () => {
    const store = tempStore()
    const warnings: string[] = []
    const pool = service(store, { warn: (message) => warnings.push(message) })
    expect(await pool.save(document({ revision: 0 }))).toMatchObject({ ok: true })
    expect(pool.resolve()).toMatchObject({ source: 'pool', revision: 1 })
    const goodView = pool.view()

    writeFileSync(store.file, '{not json', 'utf8')
    await expect(pool.refresh(0)).resolves.toBe(false)
    expect(pool.resolve()).toMatchObject({ source: 'pool', revision: 1 })
    expect(pool.view()).toEqual(goodView)
    expect(pool.document().revision).toBe(1)
    expect(warnings.some((warning) => warning.includes('keeping the last good snapshot'))).toBe(true)
    expect(pool.warnings().some((warning) => warning.includes('keeping the last good snapshot'))).toBe(true)

    // A later valid external write is adopted again.
    writeFileSync(
      store.file,
      JSON.stringify(document({ revision: 9, strategy: 'least-used' })),
      'utf8',
    )
    await expect(pool.refresh(0)).resolves.toBe(true)
    expect(pool.resolve()).toMatchObject({ source: 'pool', revision: 9, strategy: 'least-used' })
  })

  it('rejects a stale revision and reports the revision that won', async () => {
    const store = tempStore()
    const pool = service(store)
    const saved = await pool.save(document({ revision: 0 }))
    expect(saved).toMatchObject({ ok: true })

    const stale = await pool.save(document({ revision: 0, strategy: 'latency' }))
    expect(stale).toEqual({ ok: false, conflictRevision: 1 })
    expect(pool.document()).toMatchObject({ revision: 1, strategy: 'round-robin' })
  })

  it('serializes concurrent saves so one CAS wins and the other conflicts', async () => {
    const store = tempStore()
    const pool = service(store)
    const [first, second] = await Promise.all([
      pool.save(document({ revision: 0, strategy: 'latency' })),
      pool.save(document({ revision: 0, strategy: 'least-used' })),
    ])
    expect([first.ok, second.ok].filter((ok) => ok)).toHaveLength(1)
    const conflict = first.ok ? second : first
    expect(conflict).toMatchObject({ ok: false, conflictRevision: 1 })
    expect(pool.document().revision).toBe(1)
  })

  it('updates memory immediately on save, before any refresh', async () => {
    const store = tempStore()
    const pool = service(store)
    const changes: PoolResolution[] = []
    pool.onDidChange((resolution) => changes.push(resolution))
    await pool.save(
      document({
        revision: 0,
        strategy: 'latency',
        endpoints: [{ id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2', priority: 7, baseURL: 'https://eu.example.com' }],
      }),
    )
    expect(pool.resolve()).toMatchObject({ source: 'pool', revision: 1, strategy: 'latency' })
    expect(pool.view()?.endpoints).toEqual([
      { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2', priority: 7, baseURL: 'https://eu.example.com' },
    ])
    expect(changes).toHaveLength(1)
  })

  it('accepts a save whose revision matches an external write', async () => {
    const store = tempStore()
    const pool = service(store)
    writeFileSync(
      store.file,
      JSON.stringify(document({ revision: 5, strategy: 'latency' })),
      'utf8',
    )
    const result = await pool.save(
      document({ revision: 5, strategy: 'least-used', endpoints: [{ id: 'k9', apiKeyEnv: 'K9' }] }),
    )
    expect(result).toMatchObject({ ok: true })
    expect(pool.document()).toMatchObject({ revision: 6, strategy: 'least-used' })
  })

  it('treats an empty external document as a strategy-only override', async () => {
    const store = tempStore()
    const pool = service(store)
    await pool.save(document({ revision: 0 }))
    expect(pool.strategyOnly()).toBe(false)

    writeFileSync(
      store.file,
      JSON.stringify({ version: 2, revision: 2, strategy: 'latency', endpoints: [] }),
      'utf8',
    )
    await expect(pool.refresh(0)).resolves.toBe(true)
    const resolution = pool.resolve()
    expect(resolution.source).toBe('pool')
    expect(resolution.strategy).toBe('latency')
    expect(resolution.endpoints).toEqual(COMPOSITION.endpoints)
    expect(pool.view()).toEqual({ strategy: 'latency', endpoints: [] })
    expect(pool.strategyOnly()).toBe(true)
  })

  it('falls back to the composition configuration when the document file is deleted', async () => {
    const store = tempStore()
    const pool = service(store)
    await pool.save(document({ revision: 0 }))
    expect(pool.hasDocument()).toBe(true)

    rmSync(store.file, { force: true })
    await expect(pool.refresh(0)).resolves.toBe(true)
    expect(pool.resolve().source).toBe('composition')
    expect(pool.hasDocument()).toBe(false)
    expect(pool.strategyOnly()).toBe(false)
    expect(pool.view()).toBeUndefined()
  })

  it('returns detached documents so callers cannot mutate internal state', () => {
    const store = tempStore()
    store.write(document({ revision: 0 }))
    const pool = service(store)
    const copy = pool.document()
    copy.revision = 99
    copy.endpoints.push({ id: 'evil', apiKeyEnv: 'EVIL' })
    expect(pool.document().revision).toBe(1)
    expect(pool.document().endpoints).toHaveLength(1)
  })

  it('stops notifying after dispose', async () => {
    const store = tempStore()
    const pool = service(store)
    const listener = vi.fn()
    pool.onDidChange(listener)
    await pool.save(document({ revision: 0 }))
    expect(listener).toHaveBeenCalledTimes(1)
    pool.dispose()
    await pool.save(document({ revision: 1 }))
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('serves the persisted document to a fresh instance after a restart', async () => {
    const store = tempStore()
    const pool = service(store)
    await pool.save(
      document({
        revision: 0,
        strategy: 'least-used',
        endpoints: [{ id: 'persisted', apiKeyEnv: 'PERSISTED_KEY', label: '主邮箱' }],
      }),
    )

    const restarted = service(new PoolStore(store.file))
    const resolution = restarted.resolve()
    expect(resolution.source).toBe('pool')
    expect(resolution.revision).toBe(1)
    expect(resolution.strategy).toBe('least-used')
    expect(resolution.endpoints[0]).toMatchObject({ id: 'persisted', apiKeyEnv: 'PERSISTED_KEY', label: '主邮箱' })
    expect(restarted.document().version).toBe(POOL_DOCUMENT_VERSION)
  })

  it('keeps the last good snapshot for a future-versioned external write', async () => {
    const store = tempStore()
    const pool = service(store)
    await pool.save(document({ revision: 0, endpoints: [{ id: 'good', apiKeyEnv: 'GOOD_KEY' }] }))

    writeFileSync(
      store.file,
      JSON.stringify({
        version: POOL_DOCUMENT_VERSION + 1,
        revision: 99,
        strategy: 'latency',
        endpoints: [{ id: 'future', apiKeyEnv: 'FUTURE_KEY' }],
      }),
      'utf8',
    )
    await pool.refresh(0)

    const resolution = pool.resolve()
    expect(resolution.source).toBe('pool')
    expect(resolution.revision).toBe(1)
    expect(resolution.endpoints[0]).toMatchObject({ id: 'good', apiKeyEnv: 'GOOD_KEY' })
    expect(pool.warnings().some((warning) => warning.includes('keeping the last good snapshot'))).toBe(true)
  })

  it('shares one in-flight inspection between concurrent refresh calls', async () => {
    const store = tempStore()
    let now = 1_000
    const pool = service(store, { now: () => now, refreshIntervalMs: 1_000 })
    const inspect = vi.spyOn(store, 'inspectAsync')
    // Move past the TTL so both calls would be allowed to inspect.
    now += 2_000
    const first = pool.refresh()
    const second = pool.refresh()
    await Promise.all([first, second])
    expect(inspect).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  })

  it('refuses to save over a corrupt or future-versioned external document', async () => {
    const store = tempStore()
    const pool = service(store)
    await pool.save(document({ revision: 0 }))
    // A newer plugin wrote v9: this (older) plugin must not downgrade it.
    writeFileSync(
      store.file,
      JSON.stringify({ version: 9, revision: 5, strategy: 'round-robin', endpoints: [] }),
      'utf8',
    )
    const result = await pool.save(document({ revision: 1, strategy: 'latency' }))
    expect(result).toMatchObject({ ok: false })
    expect(JSON.parse(readFileSync(store.file, 'utf8'))).toMatchObject({ version: 9, revision: 5 })
    expect(pool.warnings().some((warning) => warning.includes('refusing to overwrite'))).toBe(true)
  })

  it('turns a CLI write that lands during save into a conflict instead of an overwrite', async () => {
    const store = tempStore()
    const pool = service(store)
    await pool.save(document({ revision: 0 }))
    const realWrite = store.writeAsync.bind(store)
    store.writeAsync = async (candidate, expectedRevision) => {
      // A CLI write arrives between the service's read and the store's write.
      writeFileSync(
        store.file,
        JSON.stringify({
          version: 2,
          revision: 42,
          strategy: 'latency',
          endpoints: [{ id: 'cli', apiKeyEnv: 'CLI_KEY' }],
        }),
        'utf8',
      )
      return realWrite(candidate, expectedRevision)
    }

    const result = await pool.save(document({ revision: 1, strategy: 'latency' }))
    expect(result).toEqual({ ok: false, conflictRevision: 42 })
    const disk = JSON.parse(readFileSync(store.file, 'utf8')) as PoolDocument
    expect(disk).toMatchObject({ revision: 42, endpoints: [{ id: 'cli' }] })
    // The winning external document is adopted for the next read.
    expect(pool.document()).toMatchObject({ revision: 42, strategy: 'latency' })
  })

  it('re-adopts an external write that lands right after a save', async () => {
    const store = tempStore()
    const pool = service(store)
    await pool.save(document({ revision: 0 }))
    // Simulate a CLI write between our rename and the next request.
    writeFileSync(
      store.file,
      JSON.stringify({
        version: 2,
        revision: 7,
        strategy: 'least-used',
        endpoints: [{ id: 'cli', apiKeyEnv: 'CLI_KEY' }],
      }),
      'utf8',
    )
    // The default TTL must not hide it: save records a sentinel fingerprint.
    await expect(pool.refresh()).resolves.toBe(true)
    expect(pool.document()).toMatchObject({ revision: 7, strategy: 'least-used' })
  })

  it('clears corruption warnings once the file recovers', async () => {
    const store = tempStore()
    const pool = service(store)
    await pool.save(document({ revision: 0 }))
    writeFileSync(store.file, '{not json', 'utf8')
    await expect(pool.refresh(0)).resolves.toBe(false)
    expect(pool.warnings().length).toBeGreaterThan(0)
    writeFileSync(store.file, JSON.stringify(document({ revision: 5 })), 'utf8')
    await expect(pool.refresh(0)).resolves.toBe(true)
    expect(pool.warnings()).toEqual([])
  })

  it('returns detached resolutions so callers cannot mutate internal state', () => {
    const store = tempStore()
    store.write(document({ revision: 0 }))
    const pool = service(store)
    const resolution = pool.resolve()
    resolution.endpoints.push({ id: 'evil', apiKeyEnv: 'EVIL' })
    resolution.view?.endpoints.push({ id: 'evil-2', apiKeyEnv: 'EVIL_2' })
    expect(pool.resolve().endpoints).toHaveLength(1)
    expect(pool.view()?.endpoints).toHaveLength(1)
  })

  it('maps a busy rename to a conflict result instead of throwing', async () => {
    const store = tempStore()
    const pool = service(store)
    await pool.save(document({ revision: 0 }))
    store.writeAsync = async () => {
      throw new PoolWriteBusyError()
    }
    const result = await pool.save(document({ revision: 1, strategy: 'latency' }))
    expect(result).toEqual({ ok: false, conflictRevision: 1 })
  })

  it('still propagates a non-contention storage failure', async () => {
    const store = tempStore()
    const pool = service(store)
    await pool.save(document({ revision: 0 }))
    store.writeAsync = async () => {
      const error = new Error('no space left on device') as NodeJS.ErrnoException
      error.code = 'ENOSPC'
      throw error
    }
    await expect(pool.save(document({ revision: 1 }))).rejects.toMatchObject({ code: 'ENOSPC' })
  })

  it('starts with a strategy-only document (zero endpoints) as source pool', () => {
    const store = tempStore()
    writeFileSync(
      store.file,
      JSON.stringify({ version: 2, revision: 3, strategy: 'least-used', endpoints: [] }),
      'utf8',
    )
    const pool = service(store)
    const resolution = pool.resolve()
    expect(resolution.source).toBe('pool')
    expect(resolution.revision).toBe(3)
    expect(resolution.strategy).toBe('least-used')
    // Endpoint rows stay composition-owned; only the strategy is overridden.
    expect(resolution.endpoints).toEqual(COMPOSITION.endpoints)
    expect(resolution.view).toEqual({ strategy: 'least-used', endpoints: [] })
    expect(pool.view()).toEqual({ strategy: 'least-used', endpoints: [] })
    expect(pool.hasDocument()).toBe(true)
    expect(pool.strategyOnly()).toBe(true)
    expect(pool.signature()).toContain('pool')
  })

  it('persists a strategy-only change and applies it without touching composition rows', async () => {
    const store = tempStore()
    const pool = service(store)
    const result = await pool.save(document({ revision: 0, strategy: 'latency', endpoints: [] }))
    expect(result).toMatchObject({ ok: true })
    expect(pool.document()).toMatchObject({ revision: 1, strategy: 'latency', endpoints: [] })
    expect(pool.strategyOnly()).toBe(true)
    expect(pool.resolve()).toMatchObject({ source: 'pool', strategy: 'latency' })
    expect(pool.resolve().endpoints).toEqual(COMPOSITION.endpoints)
    expect(pool.view()).toEqual({ strategy: 'latency', endpoints: [] })
  })

  it('reports a conflict (not a throw) when the cross-process lock stays busy', async () => {
    workspace = mkdtempSync(join(tmpdir(), 'anysearch-service-lock-'))
    const store = new PoolStore(join(workspace, 'pool.json'), { lock: { timeoutMs: 80 } })
    const pool = service(store)
    let release: (() => void) | undefined
    const holder = withPoolLock(store.file, () => new Promise<void>((resolve) => {
      release = resolve
    }))
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20)
    })
    try {
      const result = await pool.save(document({ revision: 0 }))
      expect(result).toEqual({ ok: false, conflictRevision: 0 })
      expect(pool.warnings().some((warning) => warning.includes('lock timeout'))).toBe(true)
    } finally {
      release?.()
      await holder
    }
  })
})
