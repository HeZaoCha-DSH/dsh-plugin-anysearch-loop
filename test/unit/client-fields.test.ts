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
import { toEndpoints, toRows } from '../../src/client/fields.js'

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
    expect(rows[0]?.uid).toBe('saved-0-key-d')
    expect(toRows(endpoints)).toEqual(rows)
    expect(toEndpoints(rows)).toEqual([{ id: 'key-d', apiKeyEnv: 'ANYSEARCH_KEY_D', baseURL: 'https://d.example.com' }])
  })
})
