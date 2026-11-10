/**
 * Unit: browser-half field mapping for the key pool.
 *
 * The settings page edits strings; the HTTP route accepts the typed pool
 * document. These helpers are the only translation layer, so they are pinned
 * here without a DOM: attribution fields must round-trip and blank optional
 * inputs must stay omitted (otherwise a blank row would send `null`/`0` and
 * change the meaning of the pool).
 */

import { describe, expect, it } from 'vitest'
import { CREDENTIAL_REFERENCE_PATTERN } from '../../src/endpoint-rules.js'
import { POOL_LIMITS } from '../../src/pool-schema.js'
import { toEndpoints, toRows } from '../../src/client/fields.js'
import { isIdentityLocked, nextIdentity, stableUid } from '../../src/client/identity.js'

describe('client pool field mapping', () => {
  it('round-trips every attribution field', () => {
    const rows = toRows([
      {
        id: 'key-a',
        apiKeyEnv: 'ANYSEARCH_KEY_A',
        baseURL: 'https://a.example.com',
        account: 'acct-a',
        dailyQuota: 500,
        priority: 10,
        label: '主邮箱',
        note: '渠道 A',
      },
    ])
    expect(rows[0]).toMatchObject({
      baseURL: 'https://a.example.com',
      account: 'acct-a',
      dailyQuota: '500',
      priority: '10',
      label: '主邮箱',
      note: '渠道 A',
    })
    expect(toEndpoints(rows)).toEqual([
      {
        id: 'key-a',
        apiKeyEnv: 'ANYSEARCH_KEY_A',
        baseURL: 'https://a.example.com',
        account: 'acct-a',
        dailyQuota: 500,
        priority: 10,
        label: '主邮箱',
        note: '渠道 A',
      },
    ])
  })

  it('omits blank optional fields instead of sending empty strings or zero', () => {
    const rows = toRows([{ id: 'key-b', apiKeyEnv: 'ANYSEARCH_KEY_B' }])
    expect(rows[0]).toMatchObject({ baseURL: '', account: '', dailyQuota: '', priority: '' })
    expect(toEndpoints(rows)).toEqual([{ id: 'key-b', apiKeyEnv: 'ANYSEARCH_KEY_B' }])
  })

  it('preserves an explicit zero priority and a disabled row', () => {
    const rows = toRows([
      { id: 'key-c', apiKeyEnv: 'ANYSEARCH_KEY_C', priority: 0, enabled: false },
    ])
    expect(rows[0]?.priority).toBe('0')
    expect(toEndpoints(rows)).toEqual([
      { id: 'key-c', apiKeyEnv: 'ANYSEARCH_KEY_C', priority: 0, enabled: false },
    ])
  })

  it('keeps row identity stable across a document round-trip', () => {
    const endpoints = [{ id: 'key-d', apiKeyEnv: 'ANYSEARCH_KEY_D', baseURL: 'https://d.example.com' }]
    const rows = toRows(endpoints)
    // The uid is derived from the persisted id only, never from the array
    // index: a reorder or a later save must not re-key the row.
    expect(rows[0]?.uid).toBe('saved-key-d')
    expect(rows[0]?.uid).toBe(stableUid('key-d'))
    expect(toRows(endpoints)).toEqual(rows)
    expect(toEndpoints(rows)).toEqual([{ id: 'key-d', apiKeyEnv: 'ANYSEARCH_KEY_D', baseURL: 'https://d.example.com' }])
  })

  it('keeps saved uids stable across reordering and later saves', () => {
    const endpoints = [
      { id: 'key-a', apiKeyEnv: 'ANYSEARCH_KEY_A' },
      { id: 'key-b', apiKeyEnv: 'ANYSEARCH_KEY_B' },
    ]
    const first = toRows(endpoints)
    const reordered = toRows([...endpoints].reverse())
    // Drafts, the expanded row and delete confirmation follow the uid, so the
    // same persisted endpoint must keep it at any position.
    expect(reordered[0]?.uid).toBe(first[1]?.uid)
    expect(reordered[1]?.uid).toBe(first[0]?.uid)
    expect(toRows(endpoints)).toEqual(first)
  })
})

describe('new-row identity generation', () => {
  it('starts at key-1 / ANYSEARCH_KEY_1 for an empty pool', () => {
    expect(nextIdentity([])).toEqual({ id: 'key-1', apiKeyEnv: 'ANYSEARCH_KEY_1' })
  })

  it('skips ids and references already used by the editor rows', () => {
    const rows = toRows([
      { id: 'key-1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
      { id: 'key-3', apiKeyEnv: 'ANYSEARCH_KEY_3' },
    ])
    // rows.length + 1 = 3 already exists, so the next free suffix is 4.
    const next = nextIdentity(rows)
    expect(next).toEqual({ id: 'key-4', apiKeyEnv: 'ANYSEARCH_KEY_4' })
    for (const row of rows) {
      expect(next.id).not.toBe(row.id)
      expect(next.apiKeyEnv).not.toBe(row.apiKeyEnv)
    }
  })

  it('produces a schema-valid identity within the pool limits', () => {
    const rows = toRows(
      Array.from({ length: POOL_LIMITS.maxEndpoints }, (_, index) => ({
        id: 'key-' + String(index + 1),
        apiKeyEnv: 'ANYSEARCH_KEY_' + String(index + 1),
      })),
    )
    const next = nextIdentity(rows)
    expect(next.id.startsWith('key-')).toBe(true)
    expect(next.id.length).toBeGreaterThan(0)
    expect(next.id.length).toBeLessThanOrEqual(POOL_LIMITS.maxIdChars)
    expect(CREDENTIAL_REFERENCE_PATTERN.test(next.apiKeyEnv)).toBe(true)
    expect(rows.some((row) => row.id === next.id || row.apiKeyEnv === next.apiKeyEnv)).toBe(false)
  })

  it('locks only an identity that already exists in the saved pool', () => {
    expect(isIdentityLocked(false)).toBe(false)
    expect(isIdentityLocked(true)).toBe(true)
  })
})
