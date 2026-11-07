/**
 * Unit: key-pool document validation.
 *
 * The validator is shared by the settings page (instant field errors) and the
 * HTTP handler (authoritative rejection), so every rule is pinned once here.
 */

import { describe, expect, it } from 'vitest'
import { POOL_LIMITS, emptyPoolDocument, hasControlCharacter, isPoolStrategy, validatePoolDocument } from '../../src/pool-schema.js'

function errorsOf(input: unknown): string[] {
  const result = validatePoolDocument(input)
  return result.ok ? [] : result.fields.map((field) => field.path)
}

describe('validatePoolDocument', () => {
  it('accepts a minimal document and strips unknown row fields', () => {
    const result = validatePoolDocument({
      revision: 3,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'K1', unknown: true }],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.document.revision).toBe(3)
      expect(result.document.endpoints).toEqual([{ id: 'k1', apiKeyEnv: 'K1' }])
    }
  })

  it('rejects a non-object document', () => {
    expect(validatePoolDocument(null).ok).toBe(false)
    expect(validatePoolDocument([]).ok).toBe(false)
    expect(errorsOf('nope')).toContain('')
  })

  it('reports strategy and revision problems', () => {
    expect(errorsOf({ revision: 0, strategy: 'random', endpoints: [] })).toContain('strategy')
    expect(errorsOf({ revision: -1, strategy: 'round-robin', endpoints: [] })).toContain('revision')
    expect(errorsOf({ revision: 1.5, strategy: 'round-robin', endpoints: [] })).toContain('revision')
  })

  it('requires an array of rows and enforces the endpoint cap', () => {
    expect(errorsOf({ revision: 0, strategy: 'round-robin', endpoints: 'x' })).toContain('endpoints')
    const tooMany = Array.from({ length: POOL_LIMITS.maxEndpoints + 1 }, (_value, index) => ({
      id: 'k' + String(index),
      apiKeyEnv: 'K' + String(index),
    }))
    expect(errorsOf({ revision: 0, strategy: 'round-robin', endpoints: tooMany })).toContain('endpoints')
  })

  it('validates ids: blank, too long, whitespace, duplicates', () => {
    const bad = (id: string): string[] =>
      errorsOf({ revision: 0, strategy: 'round-robin', endpoints: [{ id, apiKeyEnv: 'K1' }] })
    expect(bad('')).toContain('endpoints[0].id')
    expect(bad('x'.repeat(POOL_LIMITS.maxIdChars + 1))).toContain('endpoints[0].id')
    expect(bad('bad id')).toContain('endpoints[0].id')
    expect(
      errorsOf({
        revision: 0,
        strategy: 'round-robin',
        endpoints: [
          { id: 'same', apiKeyEnv: 'K1' },
          { id: 'same', apiKeyEnv: 'K2' },
        ],
      }),
    ).toContain('endpoints[1].id')
  })

  it('validates the credential reference syntax', () => {
    const bad = (ref: string): string[] =>
      errorsOf({ revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: ref }] })
    expect(bad('')).toContain('endpoints[0].apiKeyEnv')
    expect(bad('has-dash')).toContain('endpoints[0].apiKeyEnv')
    expect(bad('1leading')).toContain('endpoints[0].apiKeyEnv')
    expect(bad('WITH_UNDERSCORE_1')).toEqual([])
  })

  it('validates account length and characters, and treats blank as unset', () => {
    const withAccount = (account: string): ReturnType<typeof validatePoolDocument> =>
      validatePoolDocument({ revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'K1', account }] })
    expect(withAccount('x'.repeat(POOL_LIMITS.maxAccountChars + 1)).ok).toBe(false)
    expect(withAccount('two words').ok).toBe(false)
    const blank = withAccount('   ')
    expect(blank.ok).toBe(true)
    if (blank.ok) expect(blank.document.endpoints[0]).not.toHaveProperty('account')
  })

  it('validates the daily quota and treats zero as unset', () => {
    const withQuota = (dailyQuota: unknown): ReturnType<typeof validatePoolDocument> =>
      validatePoolDocument({ revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'K1', dailyQuota }] })
    expect(withQuota('1000').ok).toBe(false)
    expect(withQuota(1.5).ok).toBe(false)
    // Zero means "use the deployment default", not "no quota".
    expect(withQuota(0)).toMatchObject({ ok: true })
    expect(withQuota(POOL_LIMITS.maxDailyLimit + 1).ok).toBe(false)
    const zero = withQuota(0)
    expect(zero.ok).toBe(true)
    if (zero.ok) expect(zero.document.endpoints[0]).not.toHaveProperty('dailyQuota')
    const ok = withQuota(500)
    if (ok.ok) expect(ok.document.endpoints[0]?.dailyQuota).toBe(500)
  })

  it('rejects non-object rows', () => {
    expect(errorsOf({ revision: 0, strategy: 'round-robin', endpoints: ['x'] })).toContain('endpoints[0]')
  })

  it('refuses a document that would disable the whole pool', () => {
    const allOff = validatePoolDocument({
      revision: 0,
      strategy: 'round-robin',
      endpoints: [
        { id: 'a', apiKeyEnv: 'K1', enabled: false },
        { id: 'b', apiKeyEnv: 'K2', enabled: false },
      ],
    })
    expect(allOff.ok).toBe(false)
    if (!allOff.ok) {
      expect(allOff.fields.some((field) => field.path === 'endpoints')).toBe(true)
    }
    const oneOn = validatePoolDocument({
      revision: 0,
      strategy: 'round-robin',
      endpoints: [
        { id: 'a', apiKeyEnv: 'K1', enabled: false },
        { id: 'b', apiKeyEnv: 'K2' },
      ],
    })
    expect(oneOn.ok).toBe(true)
  })

  it('exposes the shared helpers the host and the CLI rely on', () => {
    expect(emptyPoolDocument()).toEqual({ revision: 0, strategy: 'round-robin', endpoints: [] })
    expect(hasControlCharacter('plain')).toBe(false)
    expect(hasControlCharacter('tab\there')).toBe(true)
    expect(POOL_LIMITS.maxEndpoints).toBe(32)
    expect(POOL_LIMITS.maxLabelChars).toBe(64)
  })

  it('ignores non-string label, note and enabled values', () => {
    const result = validatePoolDocument({
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: 'a', apiKeyEnv: 'K1', label: 7, note: null, enabled: 'yes' }],
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.fields.some((field) => field.path === 'endpoints[0].enabled')).toBe(true)
    }
  })

  it('exposes the strategy guard', () => {
    expect(isPoolStrategy('latency')).toBe(true)
    expect(isPoolStrategy('nope')).toBe(false)
    expect(isPoolStrategy(1)).toBe(false)
  })
})
