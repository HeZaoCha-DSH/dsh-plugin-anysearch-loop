/**
 * Minimal Cordis harness for contract tests.
 *
 * Builds a real Context with the real ToolRuntime (ToolsService) and WebRuntime,
 * a fake CredentialProvider, a registrar-compatible fake SystemPrompt, and the
 * real model-facing web tools so plugin behaviour can be exercised without a
 * DSH host process.
 *
 * @module test/support/cordis
 */

import { Context, Service, type Fiber, type Plugin } from '@deepseek-ai/cordis'
import { ToolsService, type ToolDefinition, type ToolRegistry } from '@deepseek-ai/dsh-tools'
import { WebRuntime } from '@deepseek-ai/dsh-web'
import {
  CredentialProvider,
  type CredentialInfo,
  type CredentialKey,
  type CredentialRecord,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialRef,
  type ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import { applyWebFetchTool, applyWebSearchTool, WEB_SEARCH_MAX_QUERIES, WEB_SEARCH_MAX_RESULTS } from '@deepseek-ai/dsh-tool-web'

/** A prompt-section registration accepted by the fake registry. */
export interface FakePromptSection {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: unknown) => string)
  readonly interpolate?: boolean
  readonly complete?: boolean
}

/** A prompt-context registration accepted by the fake registry. */
export interface FakePromptContext {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: unknown) => string)
}

/** Section orders mirrored from @deepseek-ai/dsh-system-prompt. */
const SECTION_ORDER_BY_NAME: Record<string, number> = {
  TOOL_WEB_SEARCH: 2000,
  TOOL_WEB_FETCH: 2100,
  WEB_SURFACE: 10100,
}

const CONTEXT_ORDER_BY_NAME: Record<string, number> = {
  WORKING_DIRECTORY: 100,
  WEB_SURFACE: 210,
}

/**
 * In-memory SystemPrompt replacement.
 *
 * Implements the registration surface plugins use (section/context/tools/
 * variable) plus the ordering resolvers, and records registrations so tests can
 * assert tool guidance was added and removed.
 */
export class FakeSystemPrompt extends Service {
  readonly sections: FakePromptSection[] = []
  readonly contexts: FakePromptContext[] = []
  readonly variables = new Map<string, (context: unknown) => string | undefined>()
  readonly toolProviders: ((context: unknown) => { schemas: readonly unknown[] })[] = []
  private suppressionCount = 0

  constructor(ctx: Context) {
    super(ctx, 'systemPrompt')
  }

  section(section: FakePromptSection): () => void {
    this.sections.push(section)
    return () => {
      const index = this.sections.indexOf(section)
      if (index >= 0) this.sections.splice(index, 1)
    }
  }

  getSectionOrder(name: string): number {
    return SECTION_ORDER_BY_NAME[name] ?? 0
  }

  getContextOrder(name: string): number {
    return CONTEXT_ORDER_BY_NAME[name] ?? 0
  }

  context(context: FakePromptContext): () => void {
    this.contexts.push(context)
    return () => {
      const index = this.contexts.indexOf(context)
      if (index >= 0) this.contexts.splice(index, 1)
    }
  }

  suppressRuntimeContext(): () => void {
    this.suppressionCount += 1
    let active = true
    return () => {
      if (!active) return
      active = false
      this.suppressionCount -= 1
    }
  }

  tools(provider: (context: unknown) => { schemas: readonly unknown[] }): () => void {
    this.toolProviders.push(provider)
    return () => {
      const index = this.toolProviders.indexOf(provider)
      if (index >= 0) this.toolProviders.splice(index, 1)
    }
  }

  variable(name: string, provider: (context: unknown) => string | undefined): () => void {
    if (this.variables.has(name)) throw new Error('duplicate prompt variable: ' + name)
    this.variables.set(name, provider)
    return () => {
      this.variables.delete(name)
    }
  }

  /** Number of active runtime-context suppressors. */
  get suppressed(): number {
    return this.suppressionCount
  }

  /** Drop every registration (used between HMR mounts). */
  clear(): void {
    this.sections.length = 0
    this.contexts.length = 0
    this.variables.clear()
    this.toolProviders.length = 0
    this.suppressionCount = 0
  }
}

/**
 * In-memory CredentialProvider.
 *
 * Records every resolve so tests can assert per-operation credential reads
 * (rotation must apply to the next call).
 */
export class FakeCredentialProvider extends CredentialProvider {
  readonly values = new Map<string, string>()
  readonly resolveCalls: string[] = []
  private readonly records = new Map<string, CredentialRecord>()

  constructor(ctx: Context, initial: Readonly<Record<string, string>> = {}) {
    super(ctx)
    for (const [reference, value] of Object.entries(initial)) {
      this.values.set(reference, value)
    }
  }

  async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    const name = String(ref)
    this.resolveCalls.push(name)
    const value = this.values.get(name)
    return value === undefined ? undefined : { value, source: 'test' }
  }

  async describe(ref: CredentialRef): Promise<CredentialInfo> {
    const name = String(ref)
    const configured = this.values.has(name)
    return configured ? { configured: true, source: 'test', writable: true } : { configured: false, writable: true }
  }

  async set(ref: CredentialRef, value: string): Promise<void> {
    this.values.set(String(ref), value)
    this.notifyUpdated(ref)
  }

  async unset(ref: CredentialRef): Promise<void> {
    this.values.delete(String(ref))
    this.notifyUpdated(ref)
  }

  async readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
    return this.records.get(String(key))
  }

  async describeRecord(key: CredentialKey): Promise<CredentialRecordInfo> {
    const record = this.records.get(String(key))
    return record === undefined ? { configured: false, writable: true } : { configured: true, kind: record.kind, writable: true }
  }

  async listRecords(): Promise<readonly CredentialRecordEntry[]> {
    const entries: CredentialRecordEntry[] = []
    for (const [joined, record] of this.records) {
      entries.push({ key: joined as unknown as CredentialKey, kind: record.kind })
    }
    return entries
  }

  async modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    const current = this.records.get(String(key))
    const next = await mutate(current)
    if (next === undefined) return current
    this.records.set(String(key), next)
    this.notifyRecordUpdated(key)
    return next
  }

  async deleteRecord(key: CredentialKey): Promise<void> {
    this.records.delete(String(key))
    this.notifyRecordUpdated(key)
  }

  /** Convenience: set a credential value without going through the seam. */
  setValue(reference: string, value: string | undefined): void {
    if (value === undefined) {
      this.values.delete(reference)
      return
    }
    this.values.set(reference, value)
  }
}

/** Options accepted by createContractHarness. */
export interface ContractHarnessOptions {
  /** Initial credential reference -> value map. */
  readonly credentials?: Readonly<Record<string, string>>
  /** Web seam search provider id; defaults to 'anysearch'. */
  readonly searchProvider?: string | undefined
  /** Web seam fetch provider id; defaults to 'anysearch'. */
  readonly fetchProvider?: string | undefined
  /** Install the real web_search/web_fetch tools; defaults to true. */
  readonly registerWebTools?: boolean
}

/** A live contract-test environment. */
export interface ContractHarness {
  readonly ctx: Context
  readonly tools: ToolsService
  readonly web: WebRuntime
  readonly credentials: FakeCredentialProvider
  readonly systemPrompt: FakeSystemPrompt
  /** Load one plugin and settle once it is ACTIVE. */
  loadPlugin(plugin: Plugin, config?: unknown): Promise<Fiber>
  /** Every tool name currently registered. */
  toolNames(): string[]
  /** Tear the whole context down. */
  dispose(): Promise<void>
}

function createTestToolRegistry(): ToolRegistry {
  const own = new Map<string, ToolDefinition>()
  const included = new Set<Pick<ToolRegistry, 'get' | 'getAll'>>()
  return {
    register(tool) {
      own.set(tool.name, tool)
      return () => {
        if (own.get(tool.name) === tool) own.delete(tool.name)
      }
    },
    include(registry) {
      included.add(registry)
      return () => {
        included.delete(registry)
      }
    },
    get(name, scope) {
      const direct = own.get(name)
      if (direct !== undefined) return direct
      for (const source of included) {
        const found = source.get(name, scope)
        if (found !== undefined) return found
      }
      return undefined
    },
    getAll(scope) {
      const all = [...own.values()]
      for (const source of included) {
        for (const item of source.getAll(scope)) {
          if (!own.has(item.name)) all.push(item)
        }
      }
      return all
    },
  }
}

/** Build a contract harness with real tool/web services and fake seams. */
export async function createContractHarness(options: ContractHarnessOptions = {}): Promise<ContractHarness> {
  const ctx = new Context()
  // Order matters: ToolsService injects systemPrompt, so the seams must exist
  // before its fiber can leave PENDING.
  const systemPrompt = new FakeSystemPrompt(ctx)
  const credentials = new FakeCredentialProvider(ctx, options.credentials ?? {})
  const toolsFiber = ctx.plugin(ToolsService)
  await toolsFiber
  const webFiber = ctx.plugin(WebRuntime, {
    searchProvider: options.searchProvider,
    fetchProvider: options.fetchProvider,
  })
  await webFiber
  if (ctx.tools === undefined) {
    throw new Error('contract harness: ctx.tools did not load; ToolsService stayed pending')
  }
  ctx.tools.setRoot(createTestToolRegistry())
  ;(ctx as unknown as { agents: { list(): unknown[]; get(id: string): undefined } }).agents = {
    list: () => [],
    get: () => undefined,
  }

  if (options.registerWebTools !== false) {
    applyWebSearchTool(ctx, WEB_SEARCH_MAX_RESULTS, WEB_SEARCH_MAX_QUERIES, 800, 30000, () => true)
    applyWebFetchTool(ctx, 30000, 200000)
  }

  const tools = ctx.tools
  const web = ctx.web

  return {
    ctx,
    tools,
    web,
    credentials,
    systemPrompt,
    toolNames() {
      return tools.getAll().map((definition) => definition.name)
    },
    async loadPlugin(plugin: Plugin, config?: unknown): Promise<Fiber> {
      const fiber = config === undefined ? ctx.plugin(plugin) : ctx.plugin(plugin, config as never)
      await fiber
      return fiber
    },
    async dispose() {
      await ctx.fiber.dispose()
      systemPrompt.clear()
    },
  }
}
