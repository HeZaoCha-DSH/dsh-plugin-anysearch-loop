/**
 * Integration: production `apply` path HMR (HOST-001 P2-9 / task-17).
 *
 * The contract suite reloads `applyWithEngine` with a fake engine; this suite
 * drives the real `apply` (native addon + PoolService + telemetry persister +
 * lifecycle effect) through 20 load/dispose cycles and asserts:
 * - no duplicate registrations after any reload;
 * - the native engine is rebuilt and works after every reload (local quota
 *   snapshot only — no network request);
 * - `pool.json` written between reloads changes the effective endpoint set
 *   (PoolService source priority), and removing it falls back to composition;
 * - dispose flushes quota state and telemetry, and neither file carries key
 *   material or credential reference values.
 *
 * Skips with an explicit message until the platform addon was built.
 */

import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createContractHarness } from '../../support/cordis.js'
import { nativeArtifactStatus } from '../../support/native.js'
import { invokeTool } from '../../support/tools.js'
import { apply, inject, name as pluginName } from '../../../src/index.js'

const nativeStatus = nativeArtifactStatus()

/** Temp directories created by this suite. */
const createdDirs: string[] = []

afterAll(async () => {
  for (const dir of createdDirs) await rm(dir, { recursive: true, force: true })
})

describe.skipIf(!nativeStatus.available)('production apply path HMR', () => {
  it('survives 20 reloads and keeps pool/telemetry lifecycle working', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anysearch-hmr-'))
    createdDirs.push(dir)
    const stateFile = join(dir, 'quota-state.json')
    const poolFile = join(dir, 'pool.json')
    const telemetryFile = join(dir, 'telemetry.json')
    const harness = await createContractHarness({
      registerWebTools: true,
      credentials: { ANYSEARCH_HMR_KEY: 'hmr-not-a-real-key' },
    })
    const config = {
      apiKeyEnv: 'ANYSEARCH_HMR_KEY',
      baseURL: 'https://api.anysearch.com',
      providerId: 'anysearch',
      endpoints: [{ id: 'hmr-1', account: 'hmr-account', dailyQuota: 1000 }],
      recovery: { mode: 'off' },
      quota: { defaultDailyLimit: 1000, persist: true },
      state: { file: stateFile, flushIntervalMs: 1000 },
    }
    const plugin = {
      name: pluginName,
      inject,
      apply(ctx: Parameters<typeof apply>[0]): void {
        apply(ctx, config)
      },
    }
    try {
      for (let cycle = 0; cycle < 20; cycle += 1) {
        // Write a two-endpoint pool for the second third of the run, then remove
        // it: every reload must pick the correct source at load time.
        if (cycle === 5) {
          await writeFile(
            poolFile,
            JSON.stringify({
              version: 2,
              revision: 1,
              strategy: 'round-robin',
              endpoints: [
                { id: 'pool-a', apiKeyEnv: 'KEY_A', account: 'pool-a', dailyQuota: 500, enabled: true },
                { id: 'pool-b', apiKeyEnv: 'KEY_B', account: 'pool-b', dailyQuota: 500, enabled: true },
              ],
            }),
            'utf8',
          )
        }
        if (cycle === 15) await unlink(poolFile)

        const fiber = await harness.loadPlugin(plugin)
        const names = harness.toolNames()
        for (const toolName of [
          'anysearch_search',
          'anysearch_batch_search',
          'anysearch_capabilities',
          'anysearch_quota',
        ]) {
          expect(names.filter((entry) => entry === toolName), `cycle ${cycle}: ${toolName}`).toHaveLength(1)
        }
        const snapshot = (await invokeTool(harness.tools, 'anysearch_quota', { probe: false })) as {
          summary: { endpoints: number }
        }
        const expectedEndpoints = cycle >= 5 && cycle < 15 ? 2 : 1
        expect(snapshot.summary.endpoints, `cycle ${cycle}: effective endpoints`).toBe(expectedEndpoints)

        await fiber.dispose()
        expect(harness.toolNames()).not.toContain('anysearch_search')
        expect(harness.toolNames()).not.toContain('anysearch_quota')
      }

      const stateText = await readFile(stateFile, 'utf8')
      const state = JSON.parse(stateText) as { version: number }
      expect(Number.isSafeInteger(state.version)).toBe(true)
      const telemetry = JSON.parse(await readFile(telemetryFile, 'utf8')) as { day: string; calls: number }
      expect(typeof telemetry.day).toBe('string')
      expect(telemetry.calls).toBeGreaterThanOrEqual(0)
      // Neither file may carry key material or a credential reference value.
      for (const text of [stateText, await readFile(telemetryFile, 'utf8')]) {
        expect(text).not.toContain('hmr-not-a-real-key')
        expect(text).not.toContain('ANYSEARCH_HMR_KEY')
      }
    } finally {
      await harness.dispose()
    }
  }, 120_000)
})
