/**
 * Unit: key-pool settings overlay.
 *
 * The settings entry is a live Cordis service; `apply` reads it on every engine
 * build. These tests mount the real service and pin how its document is merged
 * onto the composition configuration.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { createContractHarness, type ContractHarness } from '../support/cordis.js'
import { resolvedConfigFixture } from '../fixtures/config.js'
import {
  poolSettingsSignature,
  readPoolSettings,
  withPoolSettings,
} from '../../src/index.js'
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
  it('reports no overlay when the settings entry is not mounted', async () => {
    harness = await createContractHarness({ registerWebTools: false })
    expect(readPoolSettings(harness.ctx)).toBeUndefined()
    expect(poolSettingsSignature(harness.ctx)).toBeUndefined()
    const resolved = resolvedConfigFixture()
    expect(withPoolSettings(harness.ctx, resolved)).toBe(resolved)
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
    const effective = withPoolSettings(live.ctx, resolved)
    expect(effective.pool.strategy).toBe('least-used')
    expect(effective.endpoints.map((entry) => entry.id)).toEqual(['k1', 'k2'])
    expect(effective.endpoints[0]?.account).toBe('k1')
    expect(effective.endpoints[1]?.account).toBe('acct-2')
    expect(effective.endpoints[1]?.dailyQuota).toBe(500)
    // Composition-owned values must survive the overlay.
    expect(effective.pool.maxAttempts).toBe(resolved.pool.maxAttempts)
    expect(effective.http).toEqual(resolved.http)
    expect(effective.state).toEqual(resolved.state)
  })

  it('keeps composition endpoints for a strategy-only change', async () => {
    const live = await mountSettings({ strategy: 'latency', endpoints: [] })
    const resolved = resolvedConfigFixture()
    const effective = withPoolSettings(live.ctx, resolved)
    expect(effective.pool.strategy).toBe('latency')
    expect(effective.endpoints).toEqual(resolved.endpoints)
  })

  it('produces a stable signature that changes only with the settings document', async () => {
    const live = await mountSettings({ strategy: 'round-robin', endpoints: [{ id: 'a', apiKeyEnv: 'K' }] })
    const first = poolSettingsSignature(live.ctx)
    const second = poolSettingsSignature(live.ctx)
    expect(first).toBe(second)
    expect(first).toContain('round-robin')
  })

  it('drops rows that cannot form a usable endpoint', async () => {
    const live = await mountSettings({ strategy: 'round-robin', endpoints: [{ id: '', apiKeyEnv: '' }] })
    const resolved = resolvedConfigFixture()
    const effective = withPoolSettings(live.ctx, resolved)
    // An all-invalid document must not silently empty the pool.
    expect(effective.endpoints).toEqual(resolved.endpoints)
  })
})
