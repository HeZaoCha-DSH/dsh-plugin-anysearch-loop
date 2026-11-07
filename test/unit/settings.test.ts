/**
 * Unit: key-pool settings surface.
 *
 * The DSH Settings UI renders any service whose Config exposes volatile
 * fields, so this module owns the user-editable endpoint list. These tests pin
 * the validation rules that keep a half-edited document safe: invalid rows are
 * dropped, order is preserved, and key material never appears (only references).
 */

import { describe, expect, it } from 'vitest'
import { normalizePoolSettings } from '../../src/settings.js'

describe('normalizePoolSettings', () => {
  it('keeps valid rows in the order the user configured', () => {
    const view = normalizePoolSettings('round-robin', [
      { id: 'key-a', apiKeyEnv: 'ANYSEARCH_API_KEY_A' },
      { id: 'key-b', apiKeyEnv: 'ANYSEARCH_API_KEY_B', account: 'acct-b', dailyQuota: 500 },
    ])
    expect(view.strategy).toBe('round-robin')
    expect(view.endpoints.map((entry) => entry.id)).toEqual(['key-a', 'key-b'])
    expect(view.endpoints[1]).toEqual({ id: 'key-b', apiKeyEnv: 'ANYSEARCH_API_KEY_B', account: 'acct-b', dailyQuota: 500 })
  })

  it('drops rows a user can create while typing (blank id, blank reference, duplicates)', () => {
    const view = normalizePoolSettings('least-used', [
      { id: '', apiKeyEnv: 'KEY' },
      { id: 'no-ref', apiKeyEnv: '   ' },
      { id: 'dup', apiKeyEnv: 'KEY_1' },
      { id: 'dup', apiKeyEnv: 'KEY_2' },
    ])
    expect(view.endpoints).toHaveLength(1)
    expect(view.endpoints[0]?.apiKeyEnv).toBe('KEY_1')
  })

  it('rejects ids with whitespace or control characters and over-long ids', () => {
    const view = normalizePoolSettings('latency', [
      { id: 'has space', apiKeyEnv: 'KEY' },
      { id: 'tab\tid', apiKeyEnv: 'KEY' },
      { id: 'x'.repeat(65), apiKeyEnv: 'KEY' },
      { id: 'ok', apiKeyEnv: 'KEY' },
    ])
    expect(view.endpoints.map((entry) => entry.id)).toEqual(['ok'])
  })

  it('treats an empty account as unset so the core falls back to the id', () => {
    const view = normalizePoolSettings('round-robin', [{ id: 'a', apiKeyEnv: 'K', account: '   ' }])
    expect(view.endpoints[0]).not.toHaveProperty('account')
  })

  it('caps the pool at 32 endpoints without dropping earlier rows', () => {
    const rows = Array.from({ length: 40 }, (_value, index) => ({
      id: 'endpoint-' + String(index),
      apiKeyEnv: 'KEY_' + String(index),
    }))
    const view = normalizePoolSettings('round-robin', rows)
    expect(view.endpoints).toHaveLength(32)
    expect(view.endpoints[31]?.id).toBe('endpoint-31')
  })

  it('never contains key material: rows only carry references', () => {
    const view = normalizePoolSettings('round-robin', [{ id: 'a', apiKeyEnv: 'ANYSEARCH_API_KEY_1' }])
    const serialized = JSON.stringify(view)
    expect(serialized).toContain('ANYSEARCH_API_KEY_1')
    expect(serialized).not.toContain('as_sk_')
  })
})
