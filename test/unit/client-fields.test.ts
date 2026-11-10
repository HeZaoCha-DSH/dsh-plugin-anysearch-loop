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
import { POOL_LIMITS, type PoolEndpointStatus } from '../../src/pool-schema.js'
import type { EndpointTelemetry } from '../../src/telemetry.js'
import { healthOf, statusOf, toEndpoints, toRows } from '../../src/client/fields.js'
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

/* ------------------------------------------------------------------------- */
/* Badge status precedence                                                    */
/* ------------------------------------------------------------------------- */

/** Core status fixture: a credential endpoint the core classifies as healthy. */
function statusFixture(patch: Partial<PoolEndpointStatus> = {}): PoolEndpointStatus {
  return {
    endpointId: 'key-a',
    enabled: true,
    auth: 'credential',
    health: 'healthy',
    consecutiveFailures: 0,
    ...patch,
  }
}

/** Telemetry fixture; zero totals mean "never called in this process". */
function telemetryFixture(patch: Partial<EndpointTelemetry> = {}): EndpointTelemetry {
  return {
    endpointId: 'key-a',
    total: 0,
    succeeded: 0,
    failed: 0,
    consecutiveFailures: 0,
    byCode: {},
    recent: [],
    ...patch,
  }
}

const EARLY = '2026-11-10T10:00:00.000Z'
const LATE = '2026-11-10T11:00:00.000Z'

describe('client badge status precedence', () => {
  it('stops at the row switches before reading any status', () => {
    // A disabled row is stopped whatever the core says; a missing credential is
    // missing before any health claim (the page must not imply it can be probed).
    expect(statusOf(statusFixture({ health: 'auth-failed' }), telemetryFixture(), true, false)).toEqual({
      kind: 'stopped',
      detail: '',
    })
    expect(statusOf(statusFixture({ health: 'exhausted' }), telemetryFixture(), false, true)).toEqual({
      kind: 'missing',
      detail: '',
    })
  })

  it('maps every latched core classification before comparing outcomes', () => {
    expect(statusOf(statusFixture({ health: 'auth-failed', lastSuccessAt: LATE }), undefined, true, true)).toEqual({
      kind: 'issue',
      detail: 'auth_failed',
    })
    expect(statusOf(statusFixture({ health: 'exhausted', lastSuccessAt: LATE }), undefined, true, true)).toEqual({
      kind: 'issue',
      detail: 'quota_exhausted',
    })
    expect(
      statusOf(statusFixture({ health: 'circuit-open', lastErrorKind: 'timeout' }), undefined, true, true),
    ).toEqual({ kind: 'issue', detail: 'timeout' })
    expect(statusOf(statusFixture({ health: 'circuit-open' }), undefined, true, true)).toEqual({
      kind: 'issue',
      detail: 'circuit_open',
    })
    expect(
      statusOf(statusFixture({ health: 'cooldown', cooldownUntil: LATE }), undefined, true, true),
    ).toEqual({ kind: 'watch', detail: 'cooldown' })
  })

  it('classifies the newest real outcome and ignores neutral codes', () => {
    // Newest outcome is a real failure: the code becomes the detail.
    expect(
      statusOf(
        statusFixture({ lastSuccessAt: EARLY, lastErrorAt: LATE, lastErrorKind: 'rate_limited' }),
        undefined,
        true,
        true,
      ),
    ).toEqual({ kind: 'issue', detail: 'rate_limited', at: LATE })

    // Not every failed request says something about the key: the operator
    // cancelled it, or its input was invalid.
    for (const code of ['invalid_request', 'aborted'] as const) {
      const both = statusFixture({ lastSuccessAt: EARLY, lastErrorAt: LATE, lastErrorKind: code })
      expect(statusOf(both, undefined, true, true)).toEqual({ kind: 'healthy', detail: 'lastSuccess', at: EARLY })
      expect(
        statusOf(statusFixture({ lastErrorAt: LATE, lastErrorKind: code }), undefined, true, true),
      ).toEqual({ kind: 'idle', detail: '' })
    }

    // An older failure no longer decides the badge once a success follows it.
    expect(
      statusOf(
        statusFixture({ lastErrorAt: EARLY, lastSuccessAt: LATE, lastErrorKind: 'upstream_error' }),
        undefined,
        true,
        true,
      ),
    ).toEqual({ kind: 'healthy', detail: 'lastSuccess', at: LATE })
  })

  it('reports healthy only with a recorded success and idle otherwise', () => {
    expect(statusOf(statusFixture({ lastSuccessAt: EARLY }), undefined, true, true)).toEqual({
      kind: 'healthy',
      detail: 'lastSuccess',
      at: EARLY,
    })
    expect(statusOf(statusFixture(), undefined, true, true)).toEqual({ kind: 'idle', detail: '' })
  })

  it('falls back to call telemetry when the host reports no status', () => {
    // No status feed at all: the page may only say what telemetry proves.
    expect(statusOf(undefined, telemetryFixture(), true, true)).toEqual({ kind: 'idle', detail: '' })
    expect(
      statusOf(
        undefined,
        telemetryFixture({ total: 2, succeeded: 2, lastSuccessAt: EARLY }),
        true,
        true,
      ),
    ).toEqual({ kind: 'healthy', detail: 'lastSuccess', at: EARLY })
    expect(
      statusOf(
        undefined,
        telemetryFixture({
          total: 4,
          succeeded: 1,
          failed: 3,
          consecutiveFailures: 3,
          lastErrorCode: 'auth_failed',
          lastFailureAt: LATE,
        }),
        true,
        true,
      ),
    ).toEqual({ kind: 'issue', detail: 'auth_failed', at: LATE })
    expect(
      statusOf(
        undefined,
        telemetryFixture({ total: 4, succeeded: 4, failed: 0, consecutiveFailures: 1 }),
        true,
        true,
      ),
    ).toEqual({ kind: 'watch', detail: '' })
  })

  it('keeps healthOf exported for the legacy caller', () => {
    // The legacy helper is still the fallback implementation; both must agree.
    expect(healthOf(telemetryFixture({ total: 4, succeeded: 4, consecutiveFailures: 1 }), true, true)).toBe('watch')
    expect(healthOf(telemetryFixture(), true, true)).toBe('idle')
    expect(healthOf(telemetryFixture(), false, true)).toBe('missing')
    expect(healthOf(telemetryFixture(), true, false)).toBe('stopped')
  })
})
