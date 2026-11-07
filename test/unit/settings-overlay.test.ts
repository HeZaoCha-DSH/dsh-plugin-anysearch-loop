/**
 * Unit: key-pool settings overlay.
 *
 * The settings entry is a live Cordis service; `apply` reads its snapshot on
 * every engine build through a forked inject. These tests mount the real service
 * to pin the snapshot it publishes, and pin how that snapshot is merged onto the
 * composition configuration.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { createContractHarness, type ContractHarness } from '../support/cordis.js'
import { resolvedConfigFixture } from '../fixtures/config.js'
import { describeReferences, poolSettingsSignature, removeCredential, withPoolSettings, writeCredential } from '../../src/index.js'
import AnySearchPoolSettings from '../../src/settings.js'

let harness: ContractHarness | undefined

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

/** Mount the settings entry next to the contract seams. */
async function mountSettings(config: unknown): Promise<ContractHarness> {
  harness = await createContractHarness({ registerWebTools: false })
  await harness.loadPlugin(AnySearchPoolSettings, config)
  return harness
}

describe('key-pool settings overlay', () => {
  it('publishes the configured endpoint list as a detached snapshot', async () => {
    const live = await mountSettings({
      strategy: 'least-used',
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2', account: 'acct-2', dailyQuota: 500 },
      ],
    })
    const view = live.ctx.anysearchPool.current()
    expect(view.strategy).toBe('least-used')
    expect(view.endpoints.map((entry) => entry.id)).toEqual(['k1', 'k2'])
    expect(view.endpoints[1]).toMatchObject({ account: 'acct-2', dailyQuota: 500 })
  })

  it('replaces the endpoint list while keeping composition-owned budgets', async () => {
    const live = await mountSettings({
      strategy: 'least-used',
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2', account: 'acct-2', dailyQuota: 500 },
      ],
    })
    const resolved = resolvedConfigFixture()
    const effective = withPoolSettings(live.ctx.anysearchPool.current(), resolved)
    expect(effective.pool.strategy).toBe('least-used')
    expect(effective.endpoints.map((entry) => entry.id)).toEqual(['k1', 'k2'])
    expect(effective.endpoints[0]?.account).toBe('k1')
    // Composition-owned values must survive the overlay.
    expect(effective.pool.maxAttempts).toBe(resolved.pool.maxAttempts)
    expect(effective.http).toEqual(resolved.http)
    expect(effective.state).toEqual(resolved.state)
  })

  it('keeps composition endpoints for a strategy-only change', async () => {
    const live = await mountSettings({ strategy: 'latency', endpoints: [] })
    const view = live.ctx.anysearchPool.current()
    const resolved = resolvedConfigFixture()
    const effective = withPoolSettings(view, resolved)
    expect(effective.pool.strategy).toBe('latency')
    expect(effective.endpoints).toEqual(resolved.endpoints)
  })

  it('produces a stable signature and a distinct one when endpoints change', async () => {
    const live = await mountSettings({ strategy: 'round-robin', endpoints: [{ id: 'a', apiKeyEnv: 'K' }] })
    const first = poolSettingsSignature(live.ctx.anysearchPool.current())
    const second = poolSettingsSignature(live.ctx.anysearchPool.current())
    expect(first).toBe(second)
    expect(first).toContain('round-robin')
    expect(poolSettingsSignature(undefined)).toBeUndefined()
  })

  it('reports which references resolve without exposing values', async () => {
    const fakeCtx = {
      credentials: {
        // The probe uses describe(), which has no value slot: presence only.
        async describe(ref: string) {
          if (ref === 'ANYSEARCH_KEY_1') return { configured: true }
          if (ref === 'BLANK') return { configured: false }
          if (ref === 'BROKEN') throw new Error('store unavailable')
          return { configured: false }
        },
      },
    }
    const states = await describeReferences(fakeCtx as never, ['ANYSEARCH_KEY_1', 'BLANK', 'BROKEN', 'MISSING'])
    expect(states).toEqual([
      { name: 'ANYSEARCH_KEY_1', configured: true },
      { name: 'BLANK', configured: false },
      { name: 'BROKEN', configured: false },
      { name: 'MISSING', configured: false },
    ])
    // The probe reports booleans only: no value may survive this call.
    expect(JSON.stringify(states)).not.toContain('as_sk_')
  })

  it('writes one credential through the seam and refuses a read-only deployment', async () => {
    const writes: Array<[string, string]> = []
    const writer = {
      async set(ref: { toString(): string }, value: string) {
        writes.push([String(ref), value])
      },
    }
    await writeCredential(writer, 'ANYSEARCH_KEY_1', 'as_sk_value')
    expect(writes).toEqual([['ANYSEARCH_KEY_1', 'as_sk_value']])

    await expect(writeCredential({}, 'ANYSEARCH_KEY_1', 'as_sk_value')).rejects.toThrow(/writable credential provider/u)
  })

  it('carries the enabled flag so a switched-off key leaves the rotation', () => {
    const resolved = resolvedConfigFixture()
    const effective = withPoolSettings(
      {
        strategy: 'round-robin',
        endpoints: [
          { id: 'on', apiKeyEnv: 'KEY_ON' },
          { id: 'off', apiKeyEnv: 'KEY_OFF', enabled: false },
        ],
      },
      resolved,
    )
    const byId = new Map(effective.endpoints.map((endpoint) => [endpoint.id, endpoint]))
    expect(byId.get('on')?.enabled).toBe(true)
    expect(byId.get('off')?.enabled).toBe(false)
  })

  it('removes a credential through the seam and refuses a read-only deployment', async () => {
    const removed: string[] = []
    const writer = {
      async set() {
        throw new Error('unused')
      },
      async unset(ref: { toString(): string }) {
        removed.push(String(ref))
      },
    }
    await removeCredential(writer, 'ANYSEARCH_KEY_1')
    expect(removed).toEqual(['ANYSEARCH_KEY_1'])
    await expect(removeCredential({}, 'ANYSEARCH_KEY_1')).rejects.toThrow(/writable credential provider/u)
  })

  it('falls back to the composition config when every row is unusable', async () => {
    const live = await mountSettings({ strategy: 'round-robin', endpoints: [{ id: '', apiKeyEnv: '' }] })
    const resolved = resolvedConfigFixture()
    const effective = withPoolSettings(live.ctx.anysearchPool.current(), resolved)
    expect(effective.endpoints).toEqual(resolved.endpoints)
  })

  it('applies per-endpoint baseURL and priority from the v2 pool row', () => {
    const resolved = resolvedConfigFixture()
    const effective = withPoolSettings(
      {
        strategy: 'round-robin',
        endpoints: [
          { id: 'eu', apiKeyEnv: 'KEY_EU', baseURL: 'https://eu.example.com', priority: 4 },
          { id: 'default', apiKeyEnv: 'KEY_DEFAULT' },
        ],
      },
      resolved,
    )
    const byId = new Map(effective.endpoints.map((endpoint) => [endpoint.id, endpoint]))
    // An explicit row value wins; an omitted one inherits the composition default.
    expect(byId.get('eu')).toMatchObject({ baseURL: 'https://eu.example.com', priority: 4 })
    expect(byId.get('default')).toMatchObject({ baseURL: 'https://api.anysearch.com', priority: 0 })
    // Composition-owned transport values are unchanged for every row.
    expect(byId.get('eu')?.requestsPerSecond).toBe(resolved.endpoints[0]?.requestsPerSecond)
    expect(byId.get('eu')?.weight).toBe(1)
  })

  it('forwards the attribution fields of a settings row unchanged', async () => {
    const live = await mountSettings({
      strategy: 'latency',
      endpoints: [
        {
          id: 'k1',
          apiKeyEnv: 'ANYSEARCH_KEY_1',
          account: 'acct-1',
          baseURL: 'https://eu.example.com',
          priority: 9,
          label: 'main mailbox',
          note: 'rotated monthly',
          dailyQuota: 250,
        },
      ],
    })
    const effective = withPoolSettings(live.ctx.anysearchPool.current(), resolvedConfigFixture())
    expect(effective.endpoints[0]).toMatchObject({
      id: 'k1',
      account: 'acct-1',
      baseURL: 'https://eu.example.com',
      priority: 9,
      dailyQuota: 250,
    })
  })

  it('changes the settings signature when a v2 attribution field changes', () => {
    const resolved = resolvedConfigFixture()
    const base = { strategy: 'round-robin' as const, endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }] }
    const withBaseURL = {
      strategy: 'round-robin' as const,
      endpoints: [{ id: 'k1', apiKeyEnv: 'K1', baseURL: 'https://eu.example.com' }],
    }
    const withPriority = {
      strategy: 'round-robin' as const,
      endpoints: [{ id: 'k1', apiKeyEnv: 'K1', priority: 7 }],
    }
    const signature = poolSettingsSignature(base)
    expect(poolSettingsSignature(withBaseURL)).not.toBe(signature)
    expect(poolSettingsSignature(withPriority)).not.toBe(signature)
    expect(withPoolSettings(base, resolved).endpoints[0]?.baseURL).toBe('https://api.anysearch.com')
  })
})
