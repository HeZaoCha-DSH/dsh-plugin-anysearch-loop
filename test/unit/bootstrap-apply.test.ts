/**
 * Unit: production `apply` wiring.
 *
 * The production entry builds the native engine, the key-pool source, the
 * observable/telemetry layer and the HTTP wiring. Other suites exercise
 * `applyWithEngine`; this one runs the real `apply` (with the settings service
 * mounted first) so the composition root stays covered without a DSH process.
 *
 * Skipped when the platform native addon is not built.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { apply } from '../../src/index.js'
import AnySearchPoolSettings from '../../src/settings.js'
import { createContractHarness, type ContractHarness } from '../support/cordis.js'
import { invokeTool } from '../support/tools.js'
import { rawConfigFixture } from '../fixtures/config.js'
import { nativeSkipReason } from '../support/native.js'

const skipReason = nativeSkipReason()
let workspace: string | undefined
let harness: ContractHarness | undefined

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-apply-'))
})

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

describe.skipIf(skipReason !== undefined)('production apply wiring', () => {
  it('mounts the native engine, tools and lifecycle with a settings-service pool', async () => {
    const root = workspace as string
    const stateFile = join(root, 'quota-state.json')
    harness = await createContractHarness({ registerWebTools: false })
    await harness.loadPlugin(AnySearchPoolSettings, {
      strategy: 'latency',
      endpoints: [
        { id: 'key-a', apiKeyEnv: 'ANYSEARCH_KEY_A', account: 'acct-a', baseURL: 'https://api.anysearch.com' },
        { id: 'key-b', apiKeyEnv: 'ANYSEARCH_KEY_B', account: 'acct-b' },
      ],
    })

    apply(
      harness.ctx,
      rawConfigFixture({
        state: { file: stateFile, flushIntervalMs: 1000 },
        quota: { persist: true },
        recovery: { mode: 'off' },
      }),
    )

    const names = harness.toolNames()
    for (const owned of [
      'anysearch_batch_search',
      'anysearch_capabilities',
      'anysearch_quota',
      'anysearch_search',
    ]) {
      expect(names).toContain(owned)
    }
    // The fallback loads in its own Cordis fiber and DSH checks visibility for this Agent.
    await expect.poll(() => harness?.toolNames()).toContain('web_fetch')
    expect(harness.tools.get('web_fetch')).toBeDefined()

    // The quota tool exercises the native engine, the swappable holder and the
    // observable/telemetry wrappers without any network call.
    const snapshot = (await invokeTool(harness.tools, 'anysearch_quota', {}, { callId: 'call_apply_quota' })) as {
      generatedAt?: string
      endpoints?: Array<{ id: string }>
    }
    expect(typeof snapshot.generatedAt).toBe('string')
    const ids = (snapshot.endpoints ?? []).map((endpoint) => endpoint.id).sort()
    expect(ids).toEqual(['key-a', 'key-b'])
  })

  it('fails loudly with an actionable message for invalid composition config', async () => {
    harness = await createContractHarness({ registerWebTools: false })
    expect(() =>
      apply(harness?.ctx as never, { pool: { requestTimeoutMs: 20_000, operationBudgetMs: 20_000 } }),
    ).toThrow(/operationBudgetMs/u)
  })
})
