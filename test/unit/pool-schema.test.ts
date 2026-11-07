/**
 * Unit: key-pool document validation.
 *
 * The validator is shared by the settings page (instant field errors) and the
 * HTTP handler (authoritative rejection), so every rule is pinned once here.
 * Field rules themselves live in `src/endpoint-rules.ts`; this suite pins how
 * they surface as field errors and how the v2 document shape is normalized.
 */

import { describe, expect, it } from 'vitest'
import {
  POOL_DOCUMENT_VERSION,
  POOL_LIMITS,
  emptyPoolDocument,
  hasControlCharacter,
  isPoolStrategy,
  validatePoolDocument,
} from '../../src/pool-schema.js'
import { ENDPOINT_LIMITS } from '../../src/endpoint-rules.js'

const BASE = { revision: 0, strategy: 'round-robin', endpoints: [] } as const

function errorsOf(input: unknown): string[] {
  const result = validatePoolDocument(input)
  return result.ok ? [] : result.fields.map((field) => field.path)
}

function row(errors: string[], path: string): string | undefined {
  return errors.find((candidate) => candidate === path)
}

function documentWith(row: Record<string, unknown>): Record<string, unknown> {
  return { revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'K1', ...row }] }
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
      expect(result.document.version).toBe(POOL_DOCUMENT_VERSION)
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
    const bad = (id: string): string[] => errorsOf(documentWith({ id }))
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
    const bad = (ref: string): string[] => errorsOf(documentWith({ apiKeyEnv: ref }))
    expect(bad('')).toContain('endpoints[0].apiKeyEnv')
    expect(bad('has-dash')).toContain('endpoints[0].apiKeyEnv')
    expect(bad('1leading')).toContain('endpoints[0].apiKeyEnv')
    expect(bad('WITH_UNDERSCORE_1')).toEqual([])
  })

  it('validates account length and characters, and treats blank as unset', () => {
    const withAccount = (account: unknown): ReturnType<typeof validatePoolDocument> =>
      validatePoolDocument(documentWith({ account }))
    expect(withAccount('x'.repeat(POOL_LIMITS.maxAccountChars + 1)).ok).toBe(false)
    expect(withAccount('two words').ok).toBe(false)
    expect(withAccount(7).ok).toBe(false)
    const blank = withAccount('   ')
    expect(blank.ok).toBe(true)
    if (blank.ok) expect(blank.document.endpoints[0]).not.toHaveProperty('account')
    const named = withAccount('acct-a')
    if (named.ok) expect(named.document.endpoints[0]?.account).toBe('acct-a')
  })

  it('validates the daily quota and treats zero as unset', () => {
    const withQuota = (dailyQuota: unknown): ReturnType<typeof validatePoolDocument> =>
      validatePoolDocument(documentWith({ dailyQuota }))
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

  it('validates and preserves the endpoint base URL, stripping trailing slashes', () => {
    const withURL = (baseURL: unknown): ReturnType<typeof validatePoolDocument> =>
      validatePoolDocument(documentWith({ baseURL }))
    const ok = withURL('https://api.example.com/v1/')
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.document.endpoints[0]?.baseURL).toBe('https://api.example.com/v1')
    // Omitted/blank means "inherit the plugin configuration".
    const blank = withURL('   ')
    expect(blank.ok).toBe(true)
    if (blank.ok) expect(blank.document.endpoints[0]).not.toHaveProperty('baseURL')
    for (const value of ['/v1', 'ftp://api.example.com', 'https://user:pass@api.example.com', 'https://api.example.com?x=1', 'https://api.example.com#f']) {
      expect(withURL(value).ok).toBe(false)
    }
    expect(withURL('https://api.example.com/' + 'x'.repeat(ENDPOINT_LIMITS.maxBaseURLChars)).ok).toBe(false)
    expect(withURL(7).ok).toBe(false)
  })

  it('validates and preserves the selection priority', () => {
    const withPriority = (priority: unknown): ReturnType<typeof validatePoolDocument> =>
      validatePoolDocument(documentWith({ priority }))
    for (const value of [0, 1, 100]) {
      const ok = withPriority(value)
      expect(ok.ok).toBe(true)
      if (ok.ok) expect(ok.document.endpoints[0]?.priority).toBe(value)
    }
    for (const value of [-1, 101, 1.5, 'high']) expect(withPriority(value).ok).toBe(false)
    const omitted = withPriority(undefined)
    if (omitted.ok) expect(omitted.document.endpoints[0]).not.toHaveProperty('priority')
  })

  it('validates and preserves label, note and enabled', () => {
    const ok = validatePoolDocument({
      revision: 0,
      strategy: 'round-robin',
      endpoints: [
        { id: 'k1', apiKeyEnv: 'K1', label: '  primary mailbox ', note: 'finance team', enabled: false },
        { id: 'k2', apiKeyEnv: 'K2' },
      ],
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.document.endpoints[0]).toMatchObject({
        label: 'primary mailbox',
        note: 'finance team',
        enabled: false,
      })
    }
    // `enabled: true` is the default and is not persisted.
    const enabled = validatePoolDocument(documentWith({ enabled: true }))
    if (enabled.ok) expect(enabled.document.endpoints[0]).not.toHaveProperty('enabled')
    // A pasted key must never survive in operator-facing text.
    expect(errorsOf(documentWith({ label: 'as_sk_live_123456' }))).toContain('endpoints[0].label')
    expect(errorsOf(documentWith({ note: 'as_sk_live_123456' }))).toContain('endpoints[0].note')
    expect(errorsOf(documentWith({ label: 'x'.repeat(POOL_LIMITS.maxLabelChars + 1) }))).toContain('endpoints[0].label')
    expect(errorsOf(documentWith({ note: 'x'.repeat(POOL_LIMITS.maxNoteChars + 1) }))).toContain('endpoints[0].note')
    expect(errorsOf(documentWith({ label: 'tab\there' }))).toContain('endpoints[0].label')
  })

  it('rejects non-object rows', () => {
    expect(errorsOf({ revision: 0, strategy: 'round-robin', endpoints: ['x'] })).toContain('endpoints[0]')
  })

  it('rejects wrong types instead of silently dropping them', () => {
    const result = validatePoolDocument(documentWith({ label: 7, note: null, enabled: 'yes' }))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      const paths = result.fields.map((field) => field.path)
      expect(paths).toContain('endpoints[0].label')
      expect(paths).toContain('endpoints[0].enabled')
      // `null` is the documented "unset" for an optional field.
      expect(paths).not.toContain('endpoints[0].note')
    }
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
    expect(emptyPoolDocument()).toEqual({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [],
    })
    expect(hasControlCharacter('plain')).toBe(false)
    expect(hasControlCharacter('tab\there')).toBe(true)
    expect(POOL_LIMITS.maxEndpoints).toBe(ENDPOINT_LIMITS.maxEndpoints)
    expect(POOL_LIMITS.maxLabelChars).toBe(64)
    expect(POOL_LIMITS.maxBaseURLChars).toBe(ENDPOINT_LIMITS.maxBaseURLChars)
  })

  it('exposes the strategy guard', () => {
    expect(isPoolStrategy('latency')).toBe(true)
    expect(isPoolStrategy('nope')).toBe(false)
    expect(isPoolStrategy(1)).toBe(false)
  })
})

describe('pool document versions', () => {
  it('treats a missing version as legacy v1 and normalizes it to the current version', () => {
    const result = validatePoolDocument({ revision: 0, strategy: 'round-robin', endpoints: [] })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.document.version).toBe(POOL_DOCUMENT_VERSION)
  })

  it('accepts v1 documents and v1 rows without baseURL or priority', () => {
    const result = validatePoolDocument({
      version: 1,
      revision: 2,
      strategy: 'least-used',
      endpoints: [{ id: 'legacy', apiKeyEnv: 'K1', account: 'a' }],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.document.version).toBe(POOL_DOCUMENT_VERSION)
      expect(result.document.endpoints[0]).toEqual({ id: 'legacy', apiKeyEnv: 'K1', account: 'a' })
    }
  })

  it('accepts the current v2 document', () => {
    const result = validatePoolDocument({ ...BASE, version: POOL_DOCUMENT_VERSION })
    expect(result.ok).toBe(true)
  })

  it('rejects a document written by a newer plugin', () => {
    const result = validatePoolDocument({ ...BASE, version: POOL_DOCUMENT_VERSION + 1 })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      const field = result.fields.find((candidate) => candidate.path === 'version')
      expect(field?.message).toMatch(/newer than this plugin supports/u)
    }
  })

  it('rejects invalid version values', () => {
    for (const version of [0, -1, 1.5, '2']) {
      const fields = errorsOf({ ...BASE, version })
      expect(row(fields, 'version')).toBe('version')
    }
  })
})
