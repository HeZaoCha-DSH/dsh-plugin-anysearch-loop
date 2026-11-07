/**
 * Unit: durable key-pool document.
 *
 * The settings page is the only writer, but two windows can save at once, so
 * these tests pin the atomic-write and cheap-change-detection behaviour the
 * request path depends on.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PoolStore } from '../../src/pool-store.js'

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

function tempStore(): PoolStore {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-pool-'))
  return new PoolStore(join(workspace, 'pool.json'))
}

describe('PoolStore', () => {
  it('starts empty when nothing was saved yet', () => {
    const store = tempStore()
    expect(store.hasEndpoints()).toBe(false)
    expect(store.read()).toEqual({ revision: 0, strategy: 'round-robin', endpoints: [] })
  })

  it('round-trips a document and bumps the revision on every write', () => {
    const store = tempStore()
    const first = store.write({ revision: 0, strategy: 'least-used', endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }] })
    expect(first.revision).toBe(1)
    const second = store.write({
      revision: 0,
      strategy: 'least-used',
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2', account: 'b', dailyQuota: 500 },
      ],
    })
    expect(second.revision).toBe(2)
    expect(second.endpoints[1]).toEqual({ id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2', account: 'b', dailyQuota: 500 })
    expect(store.hasEndpoints()).toBe(true)
  })

  it('detects on-disk changes through the fingerprint', () => {
    const store = tempStore()
    store.write({ revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }] })
    const before = store.fingerprint()
    expect(store.fingerprint()).toBe(before)
    store.write({ revision: 1, strategy: 'round-robin', endpoints: [] })
    expect(store.fingerprint()).not.toBe(before)
    expect(store.hasEndpoints()).toBe(false)
  })

  it('degrades a corrupt document to an empty pool and reports why', () => {
    const store = tempStore()
    writeFileSync(store.file, '{not json', 'utf8')
    expect(store.read().endpoints).toEqual([])
    expect(store.currentWarnings().length).toBeGreaterThan(0)
  })

  it('rejects a contract-violating document and keeps serving', () => {
    const store = tempStore()
    store.write({ revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }] })
    writeFileSync(
      store.file,
      JSON.stringify({ revision: 1, strategy: 'round-robin', endpoints: [{ id: 'bad id', apiKeyEnv: 'K1' }] }),
      'utf8',
    )
    expect(store.read().endpoints).toEqual([])
    expect(store.currentWarnings().some((warning) => warning.includes('invalid'))).toBe(true)
  })

  it('writes valid JSON even when saves race', async () => {
    const store = tempStore()
    await Promise.all(
      Array.from({ length: 8 }, (_value, index) =>
        Promise.resolve().then(() => {
          store.write({
            revision: index,
            strategy: 'round-robin',
            endpoints: [{ id: 'k' + String(index), apiKeyEnv: 'K' + String(index) }],
          })
        }),
      ),
    )
    const parsed = JSON.parse(readFileSync(store.file, 'utf8')) as { endpoints: unknown[] }
    expect(parsed.endpoints.length).toBe(1)
  })
})
