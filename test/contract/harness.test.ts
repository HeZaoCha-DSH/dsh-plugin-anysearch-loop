/**
 * Self-test for the contract harness: real Cordis services, fake credential and
 * prompt seams, and a trivial plugin lifecycle including dispose and HMR.
 *
 * If this file fails, every other contract test is meaningless.
 */

import { describe, expect, it } from 'vitest'
import { createContractHarness } from '../support/cordis.js'
import { invokeTool } from '../support/tools.js'

const trivialPlugin = {
  name: 'test-trivial-plugin',
  inject: ['tools', 'web', 'credentials', 'systemPrompt'],
  apply(ctx: { tools: { register(definition: unknown): () => void; get(name: string): unknown }; effect(callback: () => () => void): void }) {
    ctx.tools.register({
      name: 'trivial_probe',
      description: 'echoes its argument',
      parameters: { value: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { echo: { type: 'string' } }, required: ['echo'] },
        render: (_args: unknown, value: { echo: string }) => [{ type: 'text', text: value.echo }],
      },
      async execute(args: { value: string }) {
        return { echo: args.value }
      },
    })
  },
}

describe('contract harness', () => {
  it('provides real tools and web services plus fake seams', async () => {
    const harness = await createContractHarness({ credentials: { ANYSEARCH_API_KEY: 'test-key' } })
    try {
      expect(harness.tools).toBeDefined()
      expect(harness.web).toBeDefined()
      expect(harness.credentials.values.get('ANYSEARCH_API_KEY')).toBe('test-key')
      expect(harness.toolNames()).toContain('web_search')
      expect(harness.toolNames()).toContain('web_fetch')
      expect(harness.systemPrompt.sections.length).toBeGreaterThan(0)
    } finally {
      await harness.dispose()
    }
  })

  it('loads a plugin, registers a tool, and cleans it up on dispose', async () => {
    const harness = await createContractHarness()
    try {
      const fiber = await harness.loadPlugin(trivialPlugin)
      expect(harness.toolNames()).toContain('trivial_probe')
      const value = await invokeTool(harness.tools, 'trivial_probe', { value: 'hello' })
      expect(value).toEqual({ echo: 'hello' })
      await fiber.dispose()
      expect(harness.toolNames()).not.toContain('trivial_probe')
    } finally {
      await harness.dispose()
    }
  })

  it('supports HMR by unloading and reloading without duplicate registrations', async () => {
    const harness = await createContractHarness()
    try {
      let fiber = await harness.loadPlugin(trivialPlugin)
      for (let cycle = 0; cycle < 3; cycle += 1) {
        await fiber.dispose()
        fiber = await harness.loadPlugin(trivialPlugin)
        expect(harness.toolNames().filter((name) => name === 'trivial_probe')).toHaveLength(1)
      }
      expect(harness.toolNames().filter((name) => name === 'trivial_probe')).toHaveLength(1)
    } finally {
      await harness.dispose()
    }
  })

  it('forwards cancellation through exec.signal', async () => {
    const harness = await createContractHarness()
    try {
      await harness.loadPlugin({
        name: 'test-abort-plugin',
        inject: ['tools'],
        apply(ctx: { tools: { register(definition: unknown): () => void } }) {
          ctx.tools.register({
            name: 'abort_probe',
            description: 'waits for cancellation',
            parameters: {},
            output: {
              schema: { type: 'object', additionalProperties: false, properties: { aborted: { type: 'boolean' } }, required: ['aborted'] },
              render: () => [{ type: 'text', text: 'done' }],
            },
            execute(_args: unknown, exec: { signal: AbortSignal }) {
              return new Promise((resolve) => {
                if (exec.signal.aborted) {
                  resolve({ aborted: true })
                  return
                }
                exec.signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true })
              })
            },
          })
        },
      })
      const controller = new AbortController()
      const pending = invokeTool(harness.tools, 'abort_probe', {}, { signal: controller.signal })
      controller.abort(new Error('cancelled by test'))
      await expect(pending).resolves.toEqual({ aborted: true })
    } finally {
      await harness.dispose()
    }
  })
})
