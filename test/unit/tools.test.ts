/**
 * Unit: tool schemas, argument validation, canonical output and rendering.
 *
 * Exercises the four model-facing tools through a real tool registry with a
 * fake Engine, asserting the contract in docs/contracts/tool-surface.md:
 * preserved upstream schemas, declared output schemas that accept the produced
 * values, and renderers that never leak secrets, query text or full URLs beyond
 * what the model must see.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assertSupportedJsonSchema, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createFakeEngine, type FakeEngine } from '../support/fake-engine.js'
import { createContractHarness, type ContractHarness } from '../support/cordis.js'
import { invokeTool, renderToolContent, requireTool, validateToolOutput } from '../support/tools.js'
import { ANYSEARCH_SEARCH_TOOL_NAME, registerAdvancedSearchTool } from '../../src/tools/search.js'
import { ANYSEARCH_BATCH_SEARCH_TOOL_NAME, registerBatchSearchTool } from '../../src/tools/batch.js'
import { ANYSEARCH_CAPABILITIES_TOOL_NAME, registerCapabilitiesTool } from '../../src/tools/capabilities.js'
import { ANYSEARCH_QUOTA_TOOL_NAME, QUOTA_ESTIMATE_NOTE, registerQuotaTool } from '../../src/tools/quota.js'
import { ANYSEARCH_TOOL_TIMEOUT_MS, ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS, DEFAULT_MAX_RENDERED_CONTENT_CHARS } from '../../src/limits.js'
import {
  batchResultFixture,
  domainsResultFixture,
  quotaSnapshotFixture,
  searchResultFixture,
  subDomainsResultFixture,
} from '../fixtures/scenarios.js'
import type { BatchResult, DomainsResult, QuotaSnapshot, SearchResult, SubDomainsResult } from '../../src/engine.js'

let harness: ContractHarness
let engine: FakeEngine

/** Model-facing JSON Schema projection of one tool's parameters. */
interface ParameterJson {
  readonly type?: string
  readonly properties?: Readonly<Record<string, { readonly type?: string; readonly enum?: readonly string[] }>>
  readonly required?: readonly string[]
}

/** Read the compiled parameter schema (defineTool compiles the author spec to JSON Schema). */
function parametersOf(definition: ToolDefinition): ParameterJson {
  return definition.parameters as unknown as ParameterJson
}

beforeEach(async () => {
  harness = await createContractHarness({ registerWebTools: false })
  engine = createFakeEngine()
  registerAdvancedSearchTool(harness.ctx, engine, DEFAULT_MAX_RENDERED_CONTENT_CHARS)
  registerBatchSearchTool(harness.ctx, engine, DEFAULT_MAX_RENDERED_CONTENT_CHARS)
  registerCapabilitiesTool(harness.ctx, engine)
  registerQuotaTool(harness.ctx, engine)
})

afterEach(async () => {
  await harness.dispose()
})

describe('tool registration surface', () => {
  it('registers exactly the four documented tool names', () => {
    expect(harness.toolNames().sort()).toEqual(
      [
        ANYSEARCH_BATCH_SEARCH_TOOL_NAME,
        ANYSEARCH_CAPABILITIES_TOOL_NAME,
        ANYSEARCH_QUOTA_TOOL_NAME,
        ANYSEARCH_SEARCH_TOOL_NAME,
      ].sort(),
    )
    expect(ANYSEARCH_SEARCH_TOOL_NAME).toBe('anysearch_search')
    expect(ANYSEARCH_BATCH_SEARCH_TOOL_NAME).toBe('anysearch_batch_search')
    expect(ANYSEARCH_CAPABILITIES_TOOL_NAME).toBe('anysearch_capabilities')
    expect(ANYSEARCH_QUOTA_TOOL_NAME).toBe('anysearch_quota')
  })

  it('declares supported output JSON Schemas for every tool', () => {
    for (const name of harness.toolNames()) {
      const definition = requireTool(harness.tools, name)
      expect(definition.output.schema).toBeDefined()
      expect(() => assertSupportedJsonSchema(definition.output.schema)).not.toThrow()
    }
  })

  it('declares cooperative timeouts and concurrency safety', () => {
    const search = requireTool(harness.tools, ANYSEARCH_SEARCH_TOOL_NAME)
    expect(search.timeoutMs).toBe(ANYSEARCH_TOOL_TIMEOUT_MS)
    expect(search.isConcurrencySafe?.({ query: 'x' })).toBe(true)

    const quota = requireTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME)
    expect(quota.timeoutMs).toBe(ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS)
  })
})

describe('anysearch_search', () => {
  it('keeps the upstream parameter surface', () => {
    const parameters = parametersOf(requireTool(harness.tools, ANYSEARCH_SEARCH_TOOL_NAME))
    expect(parameters.type).toBe('object')
    expect(parameters.properties?.['query']?.type).toBe('string')
    expect(parameters.required).toContain('query')
    expect(parameters.properties?.['maxResults']?.type).toBe('integer')
    expect(parameters.properties?.['tag']?.type).toBe('string')
    expect(parameters.properties?.['params']?.type).toBe('object')
    expect(parameters.properties?.['zone']?.enum).toEqual(['cn', 'intl'])
    expect(parameters.properties?.['language']?.type).toBe('string')
    expect(parameters.properties?.['includeContent']?.type).toBe('boolean')
  })

  it('executes, validates its declared output, and renders sources', async () => {
    engine = createFakeEngine({ search: async () => searchResultFixture() })
    const definition = requireTool(harness.tools, ANYSEARCH_SEARCH_TOOL_NAME)
    // Re-register over a fresh harness so the fake engine is the one in use.
    await harness.dispose()
    harness = await createContractHarness({ registerWebTools: false })
    registerAdvancedSearchTool(harness.ctx, engine, DEFAULT_MAX_RENDERED_CONTENT_CHARS)

    const args = { query: 'alpha' }
    const value = (await invokeTool(harness.tools, ANYSEARCH_SEARCH_TOOL_NAME, args)) as SearchResult & {
      renderedContentTruncated: boolean
    }
    expect(validateToolOutput(definition, value)).toEqual([])
    expect(value.results).toHaveLength(2)
    expect(value.renderedContentTruncated).toBe(false)

    const text = renderToolContent(definition, args, value)
    expect(text).toContain('AnySearch returned 2 result(s)')
    expect(text).toContain('Sources:')
    expect(text).toContain('https://example.com/alpha')
    expect(text).toContain('Cite relevant source URLs as markdown links')
  })

  it('rejects a blank query and out-of-range maxResults', async () => {
    await expect(invokeTool(harness.tools, ANYSEARCH_SEARCH_TOOL_NAME, { query: '   ' })).rejects.toThrow(/query/u)
    await expect(
      invokeTool(harness.tools, ANYSEARCH_SEARCH_TOOL_NAME, { query: 'x', maxResults: 21 }),
    ).rejects.toThrow(/maxResults/u)
  })

  it('forwards the engine call context and cancellation signal', async () => {
    const controller = new AbortController()
    await invokeTool(harness.tools, ANYSEARCH_SEARCH_TOOL_NAME, { query: 'ctx' }, { signal: controller.signal })
    const call = engine.lastCall('search')
    expect(call?.context?.requestId.length).toBeGreaterThan(0)
    // Cancellation must be forwarded, never swallowed.
    expect(call?.context?.signal).toBe(controller.signal)
  })

  it('strips URL-backed content when includeContent is false and keeps URL-less content', async () => {
    const urlLess = { title: 'Table', snippet: 'rows', content: 'structured body' }
    engine = createFakeEngine({
      search: async () =>
        searchResultFixture({
          results: [
            { title: 'Alpha', url: 'https://example.com/alpha', content: 'page body' },
            urlLess,
          ],
        }),
    })
    await harness.dispose()
    harness = await createContractHarness({ registerWebTools: false })
    registerAdvancedSearchTool(harness.ctx, engine, DEFAULT_MAX_RENDERED_CONTENT_CHARS)
    const definition = requireTool(harness.tools, ANYSEARCH_SEARCH_TOOL_NAME)

    const value = (await invokeTool(harness.tools, ANYSEARCH_SEARCH_TOOL_NAME, { query: 'content' })) as SearchResult
    const citeable = value.results.find((item) => item.url !== undefined)
    const structured = value.results.find((item) => item.url === undefined)
    expect(citeable?.content).toBeUndefined()
    expect(structured?.content).toBe('structured body')

    const text = renderToolContent(definition, { query: 'content' }, value)
    expect(text).toContain('structured body')
    expect(text).not.toContain('page body')
  })
})

describe('anysearch_batch_search', () => {
  it('keeps the upstream item schema and one-to-five bound', async () => {
    const parameters = parametersOf(requireTool(harness.tools, ANYSEARCH_BATCH_SEARCH_TOOL_NAME))
    expect(parameters.properties?.['items']?.type).toBe('array')
    expect(parameters.required).toContain('items')

    await expect(invokeTool(harness.tools, ANYSEARCH_BATCH_SEARCH_TOOL_NAME, { items: [] })).rejects.toThrow(/at least one/u)
    const tooMany = Array.from({ length: 6 }, (_value, index) => ({ query: 'q' + String(index) }))
    await expect(invokeTool(harness.tools, ANYSEARCH_BATCH_SEARCH_TOOL_NAME, { items: tooMany })).rejects.toThrow(
      /at most 5/u,
    )
  })

  it('executes and validates its declared output', async () => {
    engine = createFakeEngine({ batchSearch: async () => batchResultFixture() })
    await harness.dispose()
    harness = await createContractHarness({ registerWebTools: false })
    registerBatchSearchTool(harness.ctx, engine, DEFAULT_MAX_RENDERED_CONTENT_CHARS)
    const definition = requireTool(harness.tools, ANYSEARCH_BATCH_SEARCH_TOOL_NAME)

    const args = { items: [{ query: 'alpha' }, { query: 'beta' }] }
    const value = (await invokeTool(harness.tools, ANYSEARCH_BATCH_SEARCH_TOOL_NAME, args)) as BatchResult & {
      renderedContentTruncated: boolean
    }
    expect(validateToolOutput(definition, value)).toEqual([])
    expect(value.summary).toEqual({ total: 2, succeeded: 1, failed: 1 })

    const text = renderToolContent(definition, args, value)
    expect(text).toContain('AnySearch batch completed: 1 succeeded, 1 failed')
  })
})

describe('anysearch_capabilities', () => {
  it('returns the domain catalog without domains and the capability catalog with them', async () => {
    const definition = requireTool(harness.tools, ANYSEARCH_CAPABILITIES_TOOL_NAME)

    const domains = (await invokeTool(harness.tools, ANYSEARCH_CAPABILITIES_TOOL_NAME, {})) as DomainsResult & {
      kind: string
    }
    expect(validateToolOutput(definition, domains)).toEqual([])
    expect(domains.kind).toBe('domains')
    expect(renderToolContent(definition, {}, domains)).toContain('Available AnySearch domains')

    const sub = (await invokeTool(harness.tools, ANYSEARCH_CAPABILITIES_TOOL_NAME, {
      domains: ['web'],
    })) as SubDomainsResult & { kind: string }
    expect(validateToolOutput(definition, sub)).toEqual([])
    expect(sub.kind).toBe('sub_domains')
    expect(renderToolContent(definition, { domains: ['web'] }, sub)).toContain('AnySearch vertical capabilities')
  })

  it('rejects empty and oversized domain lists', async () => {
    await expect(invokeTool(harness.tools, ANYSEARCH_CAPABILITIES_TOOL_NAME, { domains: [] })).rejects.toThrow(
      /at least one/u,
    )
    const tooMany = ['a', 'b', 'c', 'd', 'e', 'f']
    await expect(
      invokeTool(harness.tools, ANYSEARCH_CAPABILITIES_TOOL_NAME, { domains: tooMany }),
    ).rejects.toThrow(/at most 5/u)
  })

  it('uses a fixture engine that returns the documented catalogs', async () => {
    engine = createFakeEngine({
      listDomains: async () => domainsResultFixture(),
      getSubDomains: async () => subDomainsResultFixture(),
    })
    await harness.dispose()
    harness = await createContractHarness({ registerWebTools: false })
    registerCapabilitiesTool(harness.ctx, engine)

    const domains = (await invokeTool(harness.tools, ANYSEARCH_CAPABILITIES_TOOL_NAME, {})) as DomainsResult
    expect(domains.domains.map((domain) => domain.domain)).toEqual(['web', 'news'])

    await invokeTool(harness.tools, ANYSEARCH_CAPABILITIES_TOOL_NAME, { domains: ['web'] })
    const subCall = engine.lastCall('getSubDomains')
    expect(subCall?.request).toEqual(['web'])
  })
})

describe('anysearch_quota', () => {
  it('keeps the documented parameter surface', () => {
    const parameters = parametersOf(requireTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME))
    expect(parameters.properties?.['endpointId']?.type).toBe('string')
    expect(parameters.properties?.['probe']?.type).toBe('boolean')
    expect(parameters.required ?? []).toEqual([])
  })

  it('renders the estimation contract and hides hosts-only detail', async () => {
    engine = createFakeEngine({ quotaSnapshot: async () => quotaSnapshotFixture() })
    await harness.dispose()
    harness = await createContractHarness({ registerWebTools: false })
    registerQuotaTool(harness.ctx, engine)
    const definition = requireTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME)

    const value = (await invokeTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME, {})) as QuotaSnapshot
    expect(validateToolOutput(definition, value)).toEqual([])

    const text = renderToolContent(definition, {}, value)
    const lines = text.split('\n')
    // The fixture has one estimated and one 402-authoritative account.
    expect(lines[0]).toContain('mixed')
    expect(lines[0]).toContain(value.resetAt)
    expect(text).toContain('used 120/1000')
    expect(text).toContain('estimated remaining 880')
    expect(text).toContain('health=healthy')
    expect(text).toContain('QPS remaining 7/10')
    expect(text).toContain('api.anysearch.com')
    expect(text.trim().endsWith(QUOTA_ESTIMATE_NOTE)).toBe(true)
    expect(text).toContain('local metering')
    expect(text).not.toContain('https://')
    expect(text).not.toContain('sk_')
    expect(text.toLowerCase()).not.toContain('authoritative daily')
  })

  it('reports authoritative only when every account is authoritative', async () => {
    const snapshot = quotaSnapshotFixture({
      accounts: [
        {
          account: 'account-b',
          limit: 1000,
          used: 1000,
          estimatedRemaining: 0,
          confidence: 'authoritative',
          exhausted: true,
          last402At: '2026-11-07T01:00:00Z',
          resetAt: '2026-11-08T00:00:00Z',
        },
      ],
    })
    engine = createFakeEngine({ quotaSnapshot: async () => snapshot })
    await harness.dispose()
    harness = await createContractHarness({ registerWebTools: false })
    registerQuotaTool(harness.ctx, engine)
    const definition = requireTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME)
    const text = renderToolContent(definition, {}, snapshot)
    expect(text.split('\n')[0]).toContain('authoritative')
  })

  it('forwards probe and endpointId to the engine', async () => {
    await invokeTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME, { probe: true, endpointId: 'endpoint-2' })
    const call = engine.lastCall('quotaSnapshot')
    expect(call?.request).toEqual({ probe: true, endpointId: 'endpoint-2' })
  })

  it('rejects a blank endpointId', async () => {
    await expect(
      invokeTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME, { endpointId: '   ' }),
    ).rejects.toThrow(/endpointId/u)
  })

  it('renders configuration warnings without claiming authority', async () => {
    const snapshot = quotaSnapshotFixture({
      warnings: ['endpoints "a", "b" share account "shared" but declare different dailyQuota values'],
    })
    engine = createFakeEngine({ quotaSnapshot: async () => snapshot })
    await harness.dispose()
    harness = await createContractHarness({ registerWebTools: false })
    registerQuotaTool(harness.ctx, engine)
    const definition = requireTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME)
    const value = (await invokeTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME, {})) as QuotaSnapshot
    expect(validateToolOutput(definition, value)).toEqual([])
    const text = renderToolContent(definition, {}, value)
    expect(text).toContain('Warnings:')
    expect(text).toContain('different dailyQuota')
    expect(text.trim().endsWith(QUOTA_ESTIMATE_NOTE)).toBe(true)
  })

  it('renders probe results with the consumed-quota disclosure', async () => {
    const snapshot = quotaSnapshotFixture({
      probe: [
        { endpointId: 'endpoint-2', recovered: true, message: 'endpoint recovered', consumedQuota: true },
        { endpointId: 'endpoint-1', recovered: false, errorCode: 'quota_exhausted', message: 'still exhausted', consumedQuota: false },
      ],
    })
    engine = createFakeEngine({ quotaSnapshot: async () => snapshot })
    await harness.dispose()
    harness = await createContractHarness({ registerWebTools: false })
    registerQuotaTool(harness.ctx, engine)
    const definition = requireTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME)
    const value = (await invokeTool(harness.tools, ANYSEARCH_QUOTA_TOOL_NAME, { probe: true })) as QuotaSnapshot
    expect(validateToolOutput(definition, value)).toEqual([])
    const text = renderToolContent(definition, { probe: true }, value)
    expect(text).toContain('Probe results:')
    expect(text).toContain('endpoint-2: recovered')
    expect(text).toContain('consumed quota: yes')
    expect(text).toContain('consumed quota: no')
  })
})
