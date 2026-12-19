/**
 * Unit: settings page interaction without a DOM or a React install (Phase 2).
 *
 * The browser half runs in the DSH shell and is excluded from coverage, so the
 * bundle assertions alone cannot prove two acceptance behaviours:
 *
 *   - the editor really renders the v2 attribution fields (owner account,
 *     owner base URL, rotation priority, source label) and posts them as one
 *     pool document;
 *   - a key write on a freshly added row goes pool-then-key, because the key
 *     route only accepts references that already belong to a saved endpoint.
 *
 * This suite renders the real `createSettingsPage` through a ~150-line hook
 * runtime (createElement/useState/useEffect/useMemo plus re-render) and drives
 * it against a fake same-origin server. It still cannot cover real DOM/React
 * scheduling, CSS, the DSH slot/locale services, or real HTTP: those remain in
 * the manual browser acceptance list (docs: test-output/team-reviews/settings/
 * ui-acceptance.md).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DICT } from '../../src/client/i18n.js'
import { createSettingsPage, type ClientContext, type ReactLike } from '../../src/client/page.js'
import {
  POOL_DOCUMENT_VERSION,
  POOL_LIMITS,
  type PoolEndpoint,
  type PoolEndpointStatus,
  type PoolStrategy,
  type PoolView,
} from '../../src/pool-schema.js'
import type { EndpointTelemetry, TelemetrySnapshot } from '../../src/telemetry.js'

/* ------------------------------------------------------------------------- */
/* Minimal React hook runtime (no dependency)                                 */
/* ------------------------------------------------------------------------- */

type Props = Record<string, unknown>

interface VNode {
  kind: 'vnode'
  type: unknown
  props: Props
  children: unknown[]
}

interface StateSlot {
  kind: 'state'
  value: unknown
}

interface MemoSlot {
  kind: 'memo'
  deps: readonly unknown[]
  value: unknown
}

interface EffectSlot {
  kind: 'effect'
  deps: readonly unknown[] | undefined
  effect: () => void | (() => void)
  cleanup: (() => void) | undefined
}

type HookSlot = StateSlot | MemoSlot | EffectSlot

function isVNode(value: unknown): value is VNode {
  return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'vnode'
}

function sameDeps(previous: readonly unknown[], next: readonly unknown[]): boolean {
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (!Object.is(previous[index], next[index])) return false
  }
  return true
}

function flatten(children: readonly unknown[]): unknown[] {
  const flat: unknown[] = []
  for (const child of children) {
    if (Array.isArray(child)) flat.push(...flatten(child))
    else flat.push(child)
  }
  return flat
}

function createElement(type: unknown, props?: Props | null, ...children: unknown[]): VNode {
  return { kind: 'vnode', type, props: props ?? {}, children: flatten(children) }
}

function createClientContext(): ClientContext {
  const dictionary: Record<string, string> = DICT.zh ?? {}
  const translate = (key: string): string => dictionary[key] ?? key
  return {
    slots: { inject: () => undefined, register: () => undefined },
    locale: { bind: () => translate, register: () => undefined },
    effect: () => undefined,
  }
}

interface PageDriver {
  settle(): Promise<void>
  tree(): VNode
  /** Run every effect cleanup, as React does on unmount. */
  unmount(): void
}

/**
 * Render the page through a hook runtime; `settle` drains promise callbacks and
 * re-renders until three consecutive quiet macrotasks, mirroring act().
 */
function createPageDriver(): PageDriver {
  const hooks: HookSlot[] = []
  let hookIndex = 0
  let pendingEffects: number[] = []
  let dirty = true
  let currentTree: VNode | undefined

  const useState = <T>(initial: T | (() => T)): [T, (next: T | ((value: T) => T)) => void] => {
    const index = hookIndex
    hookIndex += 1
    const existing = hooks[index]
    if (existing === undefined || existing.kind !== 'state') {
      hooks[index] = {
        kind: 'state',
        value: typeof initial === 'function' ? (initial as () => T)() : initial,
      }
    }
    const slot = hooks[index]
    if (slot === undefined || slot.kind !== 'state') throw new Error('useState slot corrupted')
    const set = (next: T | ((value: T) => T)): void => {
      const previous = slot.value as T
      const value = typeof next === 'function' ? (next as (value: T) => T)(previous) : next
      if (Object.is(value, previous)) return
      slot.value = value
      dirty = true
    }
    return [slot.value as T, set]
  }

  const useMemo = <T>(factory: () => T, deps: readonly unknown[]): T => {
    const index = hookIndex
    hookIndex += 1
    const existing = hooks[index]
    if (existing !== undefined && existing.kind === 'memo' && sameDeps(existing.deps, deps)) {
      return existing.value as T
    }
    const value = factory()
    hooks[index] = { kind: 'memo', deps, value }
    return value
  }

  const useEffect = (effect: () => void | (() => void), deps?: readonly unknown[]): void => {
    const index = hookIndex
    hookIndex += 1
    const existing = hooks[index]
    if (existing !== undefined && existing.kind === 'effect') {
      if (deps !== undefined && existing.deps !== undefined && sameDeps(existing.deps, deps)) return
      existing.deps = deps
      existing.effect = effect
      pendingEffects.push(index)
      return
    }
    hooks[index] = { kind: 'effect', deps, effect, cleanup: undefined }
    pendingEffects.push(index)
  }

  const React: ReactLike = { createElement, useState, useEffect, useMemo }
  const ctx = createClientContext()
  const component = createSettingsPage(React)

  const runEffects = (): void => {
    const queued = pendingEffects
    pendingEffects = []
    for (const index of queued) {
      const slot = hooks[index]
      if (slot === undefined || slot.kind !== 'effect') continue
      if (slot.cleanup !== undefined) slot.cleanup()
      const returned = slot.effect()
      slot.cleanup = typeof returned === 'function' ? returned : undefined
    }
  }

  const flush = (): boolean => {
    let rendered = false
    for (let guard = 0; guard < 100; guard += 1) {
      if (!dirty) return rendered
      dirty = false
      hookIndex = 0
      pendingEffects = []
      const output = component({ ctx })
      if (!isVNode(output)) throw new Error('settings page did not return an element')
      currentTree = output
      runEffects()
      rendered = true
    }
    throw new Error('settings page re-rendered without settling')
  }

  const settle = async (): Promise<void> => {
    let quiet = 0
    for (let round = 0; round < 30; round += 1) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0)
      })
      quiet = flush() ? 0 : quiet + 1
      if (quiet >= 3) return
    }
    throw new Error('settings page did not settle')
  }

  const tree = (): VNode => {
    flush()
    if (currentTree === undefined) throw new Error('settings page has not rendered yet')
    return currentTree
  }

  const unmount = (): void => {
    for (const slot of hooks) {
      if (slot.kind !== 'effect' || slot.cleanup === undefined) continue
      slot.cleanup()
      slot.cleanup = undefined
    }
  }

  return { settle, tree, unmount }
}

/* ------------------------------------------------------------------------- */
/* Tree queries and event simulation                                          */
/* ------------------------------------------------------------------------- */

function expectNode(root: VNode, predicate: (node: VNode) => boolean, description: string): VNode {
  const pending: unknown[] = [root]
  while (pending.length > 0) {
    const node = pending.pop()
    if (Array.isArray(node)) {
      pending.push(...node)
      continue
    }
    if (!isVNode(node)) continue
    if (predicate(node)) return node
    pending.push(...node.children)
  }
  throw new Error('missing ' + description)
}

function textOf(node: unknown): string {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((child) => textOf(child)).join('')
  if (!isVNode(node)) return ''
  return node.children.map((child) => textOf(child)).join('')
}

function buttonByLabel(root: VNode, label: string): VNode {
  return expectNode(root, (node) => node.type === 'button' && textOf(node).trim() === label, 'button "' + label + '"')
}

function labelByText(root: VNode, text: string): VNode {
  return expectNode(root, (node) => node.type === 'label' && textOf(node).trim() === text, 'label "' + text + '"')
}

function inputById(root: VNode, id: string): VNode {
  return expectNode(root, (node) => node.type === 'input' && node.props.id === id, 'input #' + id)
}

function passwordInput(root: VNode): VNode {
  return expectNode(root, (node) => node.type === 'input' && node.props.type === 'password', 'key input')
}

function click(node: VNode): void {
  if (node.props.disabled === true) throw new Error('cannot click a disabled element')
  const handler = node.props.onClick
  if (typeof handler !== 'function') throw new Error('element has no click handler')
  const invoke = handler as () => void
  invoke()
}

/** Every `title` attribute in the tree, for tooltip assertions. */
function titlesOf(root: VNode): string[] {
  const found: string[] = []
  const pending: unknown[] = [root]
  while (pending.length > 0) {
    const node = pending.pop()
    if (Array.isArray(node)) {
      pending.push(...node)
      continue
    }
    if (!isVNode(node)) continue
    if (typeof node.props.title === 'string') found.push(node.props.title)
    pending.push(...node.children)
  }
  return found
}

/** Every node carrying one CSS class, in document order. */
function nodesByClass(root: VNode, className: string): VNode[] {
  const found: VNode[] = []
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    if (!isVNode(node)) return
    if (typeof node.props.className === 'string' && node.props.className.split(' ').includes(className)) {
      found.push(node)
    }
    for (const child of node.children) visit(child)
  }
  visit(root)
  return found
}

/** The health badge of every rendered row. */
function statusBadges(root: VNode): VNode[] {
  return nodesByClass(root, 'axl-status')
}

/** The health badge of the only (or first) rendered row. */
function statusBadge(root: VNode): VNode {
  const badges = statusBadges(root)
  if (badges.length === 0) throw new Error('missing status badge')
  return badges[0] as VNode
}

/** Open the (last collapsed) row so its diagnostics and probe button render. */
async function expandRow(driver: PageDriver): Promise<void> {
  let toggle: VNode
  try {
    toggle = buttonByLabel(driver.tree(), '编辑')
  } catch {
    return
  }
  click(toggle)
  await driver.settle()
}

function change(node: VNode, patch: { value?: string; checked?: boolean }): void {
  const handler = node.props.onChange
  if (typeof handler !== 'function') throw new Error('element has no change handler')
  const invoke = handler as (event: { target: { value?: string; checked?: boolean } }) => void
  invoke({ target: patch })
}

/* ------------------------------------------------------------------------- */
/* Fake same-origin server                                                    */
/* ------------------------------------------------------------------------- */

interface FakePoolState {
  revision: number
  strategy: PoolStrategy
  endpoints: PoolEndpoint[]
  configured: Set<string>
  /** A document exists but only overrides the strategy. */
  strategyOnly: boolean
  /** Runtime status the view reports; undefined mimics a host without one. */
  status?: PoolEndpointStatus[]
  /** Telemetry the route serves; undefined mimics a host without telemetry. */
  telemetry?: TelemetrySnapshot
  /** Endpoint entities a probe snapshot reports. */
  probeEndpoints?: Array<Record<string, unknown>>
  /** Probe outcomes a probe snapshot reports; undefined means "recovered". */
  probeResults?: Array<Record<string, unknown>>
  /** When set, the probe route fails with this status/body. */
  probeError?: { status: number; body: unknown }
}

interface FetchCall {
  url: string
  method: string
  body: unknown
}

interface FakeResponse {
  ok: boolean
  status: number
  json(): Promise<unknown>
}

interface FakeServer {
  calls: FetchCall[]
  state: FakePoolState
  fetch(input: string, init?: RequestInit): Promise<FakeResponse>
}

function respond(status: number, body: unknown): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body
    },
  }
}

function poolView(state: FakePoolState, capabilities: readonly string[]): PoolView {
  return {
    version: POOL_DOCUMENT_VERSION,
    revision: state.revision,
    strategy: state.strategy,
    endpoints: state.endpoints.map((endpoint) => ({ ...endpoint })),
    refs: state.endpoints.map((endpoint) => ({
      name: endpoint.apiKeyEnv,
      configured: state.configured.has(endpoint.apiKeyEnv),
    })),
    limits: POOL_LIMITS,
    warnings: [],
    strategyOnly: state.strategyOnly,
    ...(state.status === undefined ? {} : { status: state.status }),
    capabilities,
  }
}

interface FakeServerOptions {
  revision?: number
  endpoints?: PoolEndpoint[]
  strategyOnly?: boolean
  /** Advertised capabilities; defaults to a current host. */
  capabilities?: readonly string[]
  status?: PoolEndpointStatus[]
  telemetry?: TelemetrySnapshot
  probeEndpoints?: Array<Record<string, unknown>>
  probeResults?: Array<Record<string, unknown>>
  probeError?: { status: number; body: unknown }
}

function installFakeServer(options: FakeServerOptions = {}): FakeServer {
  const state: FakePoolState = {
    revision: options.revision ?? 0,
    strategy: 'round-robin',
    endpoints: options.endpoints ?? [],
    configured: new Set<string>(),
    strategyOnly: options.strategyOnly ?? false,
    status: options.status,
    telemetry: options.telemetry,
    probeEndpoints: options.probeEndpoints,
    probeResults: options.probeResults,
    probeError: options.probeError,
  }
  const capabilities = options.capabilities ?? ['probe', 'probeAll', 'status', 'strategyOnly']
  const calls: FetchCall[] = []

  const applyDocument = (body: unknown): FakeResponse => {
    const document = body as { revision?: number; strategy?: PoolStrategy; endpoints?: PoolEndpoint[] }
    if (document.revision !== state.revision) return respond(409, { revision: state.revision })
    state.revision += 1
    state.strategy = document.strategy ?? state.strategy
    state.endpoints = Array.isArray(document.endpoints)
      ? document.endpoints.map((endpoint) => ({ ...endpoint }))
      : []
    // An empty document is the strategy-only override; ordering matters: this
    // mirrors the host's PoolService.resolve().
    state.strategyOnly = state.endpoints.length === 0
    return respond(200, poolView(state, capabilities))
  }

  /** One probe response body, mirroring `{ ok, snapshot: { endpoints, probe } }`. */
  const probeSnapshot = (probe: Array<Record<string, unknown>>): FakeResponse =>
    respond(200, {
      ok: true,
      snapshot: {
        ...(state.probeEndpoints === undefined ? {} : { endpoints: state.probeEndpoints }),
        probe,
      },
    })

  async function fakeFetch(input: string, init?: RequestInit): Promise<FakeResponse> {
    const method = init?.method ?? 'GET'
    const raw = init?.body
    const body: unknown = raw === undefined ? undefined : (JSON.parse(String(raw)) as unknown)
    calls.push({ url: input, method, body })

    if (input === '/api/anysearch-loop/pool') {
      return method === 'POST' ? applyDocument(body) : respond(200, poolView(state, capabilities))
    }
    if (input === '/api/anysearch-loop/telemetry') {
      return state.telemetry === undefined ? respond(404, {}) : respond(200, state.telemetry)
    }
    if (input === '/api/anysearch-loop/key' && method === 'POST') {
      const payload = body as { ref?: string }
      const reference = payload.ref ?? ''
      // Same precondition as the real route: the reference must already belong
      // to a persisted endpoint.
      if (!state.endpoints.some((endpoint) => endpoint.apiKeyEnv === reference)) {
        return respond(400, { fields: [{ path: 'ref', message: 'add the endpoint first' }] })
      }
      state.configured.add(reference)
      return respond(200, poolView(state, capabilities))
    }
    if (input === '/api/anysearch-loop/key/remove' && method === 'POST') {
      const payload = body as { ref?: string }
      state.configured.delete(payload.ref ?? '')
      return respond(200, poolView(state, capabilities))
    }
    if (input === '/api/anysearch-loop/probe' && method === 'POST') {
      if (state.probeError !== undefined) return respond(state.probeError.status, state.probeError.body)
      const payload = body as { endpointId?: string; all?: boolean }
      // Batch mode mirrors the host: one call, targets chosen server-side.
      if (payload.all === true) {
        const targets = state.endpoints.filter(
          (endpoint) => endpoint.enabled !== false && state.configured.has(endpoint.apiKeyEnv),
        )
        if (targets.length === 0) {
          return respond(400, {
            error: 'invalid',
            fields: [{ path: 'all', message: 'no enabled endpoint has a configured API key' }],
          })
        }
        return probeSnapshot(
          state.probeResults ??
            targets.map((endpoint) => ({
              endpointId: endpoint.id,
              recovered: true,
              consumedQuota: true,
              message: 'recovered',
            })),
        )
      }
      const endpoint = state.endpoints.find((candidate) => candidate.id === payload.endpointId)
      if (endpoint === undefined) {
        return respond(400, { error: 'invalid', fields: [{ path: 'endpointId', message: 'is not configured in the pool document' }] })
      }
      return probeSnapshot(
        state.probeResults ?? [{ endpointId: endpoint.id, recovered: true, consumedQuota: true, message: 'recovered' }],
      )
    }
    return respond(404, {})
  }

  return { calls, state, fetch: fakeFetch }
}

/** Telemetry snapshot with one endpoint entry, for badge-precedence tests. */
function telemetrySnapshot(entries: EndpointTelemetry[]): TelemetrySnapshot {
  let calls = 0
  let succeeded = 0
  for (const entry of entries) {
    calls += entry.total
    succeeded += entry.succeeded
  }
  return {
    generatedAt: '2026-11-10T12:00:00.000Z',
    endpoints: entries,
    today: { day: '2026-11-10', calls, succeeded, failed: calls - succeeded },
    totals: { calls, succeeded, failed: calls - succeeded, successRate: calls === 0 ? 1 : succeeded / calls },
  }
}

/* ------------------------------------------------------------------------- */
/* Tests                                                                      */
/* ------------------------------------------------------------------------- */

describe('settings page', () => {
  /** Fake scheduler: mounting the page must never leave a real 60 s timer. */
  const timers: { intervals: Array<{ handler: () => void; ms: number }>; cleared: unknown[] } = {
    intervals: [],
    cleared: [],
  }

  beforeEach(() => {
    timers.intervals = []
    timers.cleared = []
    vi.stubGlobal('setInterval', (handler: () => void, ms?: number) => {
      timers.intervals.push({ handler, ms: ms ?? 0 })
      return 'interval-' + String(timers.intervals.length)
    })
    vi.stubGlobal('clearInterval', (handle: unknown) => {
      timers.cleared.push(handle)
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('renders the v2 ownership fields and posts them in one pool save', async () => {
    const server = installFakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    // One mount, one pool GET, one telemetry GET: the page never polls.
    expect(server.calls.map((call) => call.method + ' ' + call.url)).toEqual([
      'GET /api/anysearch-loop/pool',
      'GET /api/anysearch-loop/telemetry',
    ])

    click(buttonByLabel(driver.tree(), '新增密钥'))
    await driver.settle()

    const tree = driver.tree()
    const fields = [
      { label: '服务地址（高级）', id: 'axl-baseURL-0' },
      { label: '归属账号（共享额度）', id: 'axl-account-0' },
      { label: '轮询优先级', id: 'axl-priority-0' },
      { label: '显示名称', id: 'axl-label-0' },
    ]
    for (const field of fields) {
      const label = labelByText(tree, field.label)
      expect(label.props.htmlFor).toBe(field.id)
      expect(inputById(tree, field.id).props.value).toBe('')
    }

    change(inputById(tree, 'axl-baseURL-0'), { value: 'https://a.example.com' })
    change(inputById(tree, 'axl-account-0'), { value: 'acct-a' })
    change(inputById(tree, 'axl-priority-0'), { value: '7' })
    change(inputById(tree, 'axl-label-0'), { value: '主邮箱' })
    change(inputById(tree, 'axl-dailyQuota-0'), { value: '500' })

    click(buttonByLabel(driver.tree(), '保存修改'))
    await driver.settle()

    const saved = server.calls.find((call) => call.method === 'POST' && call.url === '/api/anysearch-loop/pool')
    expect(saved).toBeDefined()
    const document = saved?.body as {
      version?: number
      revision?: number
      endpoints?: Array<Record<string, unknown>>
    }
    expect(document.version).toBe(2)
    expect(document.revision).toBe(0)
    expect(document.endpoints?.[0]).toMatchObject({
      id: 'key-1',
      apiKeyEnv: 'ANYSEARCH_KEY_1',
      baseURL: 'https://a.example.com',
      account: 'acct-a',
      priority: 7,
      label: '主邮箱',
      dailyQuota: 500,
    })
    expect(server.state.revision).toBe(1)
    expect(server.state.endpoints[0]).toMatchObject({
      baseURL: 'https://a.example.com',
      account: 'acct-a',
      priority: 7,
      label: '主邮箱',
    })
    // A plain save must not write a credential behind the user's back.
    expect(server.calls.some((call) => call.url === '/api/anysearch-loop/key')).toBe(false)
  })

  it('saves the pool before writing a key for a newly added row', async () => {
    const server = installFakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    click(buttonByLabel(driver.tree(), '新增密钥'))
    await driver.settle()

    change(inputById(driver.tree(), 'axl-baseURL-0'), { value: 'https://b.example.com' })
    change(inputById(driver.tree(), 'axl-account-0'), { value: 'acct-b' })
    change(inputById(driver.tree(), 'axl-priority-0'), { value: '3' })
    change(passwordInput(driver.tree()), { value: 'unit-test-key-value' })

    click(buttonByLabel(driver.tree(), '保存修改'))
    await driver.settle()

    const writes = server.calls.filter((call) => call.method === 'POST').map((call) => call.url)
    expect(writes).toEqual(['/api/anysearch-loop/pool', '/api/anysearch-loop/key'])

    const poolWrite = server.calls.find((call) => call.method === 'POST' && call.url === '/api/anysearch-loop/pool')
    expect(poolWrite).toBeDefined()
    const endpoints = (poolWrite?.body as { endpoints?: Array<Record<string, unknown>> } | undefined)?.endpoints
    expect(endpoints?.[0]).toMatchObject({
      id: 'key-1',
      apiKeyEnv: 'ANYSEARCH_KEY_1',
      baseURL: 'https://b.example.com',
      account: 'acct-b',
      priority: 3,
    })

    const keyWrite = server.calls.find((call) => call.method === 'POST' && call.url === '/api/anysearch-loop/key')
    expect(keyWrite?.body).toEqual({ ref: 'ANYSEARCH_KEY_1', value: 'unit-test-key-value' })
    // The fake route only accepts the key because the pool write preceded it.
    expect(server.state.configured.has('ANYSEARCH_KEY_1')).toBe(true)
    // The page clears the input, collapses, and reports success without echoing.
    const afterKey = driver.tree()
    expect(textOf(afterKey)).toContain('已保存')
    expect(textOf(afterKey)).not.toContain('unit-test-key-value')
    expect(afterKey.type).toBeDefined()
  })

  it('blocks the key write while the edited row is invalid', async () => {
    const server = installFakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    click(buttonByLabel(driver.tree(), '新增密钥'))
    await driver.settle()

    change(inputById(driver.tree(), 'axl-priority-0'), { value: '101' })
    const invalid = driver.tree()
    // The real validator message is rendered under the offending cell.
    expect(inputById(invalid, 'axl-priority-0').props['data-bad']).toBe('1')
    expect(textOf(invalid)).toContain('must be between 0 and 100 (got 101)')

    change(passwordInput(invalid), { value: 'unit-test-key-value-2' })
    const tree = driver.tree()

    // The only save is disabled, the bar says why, and nothing is written.
    expect(buttonByLabel(tree, '保存修改').props.disabled).toBe(true)
    expect(() => click(buttonByLabel(tree, '保存修改'))).toThrow('disabled')
    await driver.settle()

    expect(server.calls.filter((call) => call.method === 'POST')).toEqual([])
    expect(textOf(driver.tree())).toContain('配置未通过校验')
  })

  it('shows the winning revision when a save conflicts and reloads on demand', async () => {
    const server = installFakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    // Make the editor dirty (strategy switch), then simulate another window that
    // advanced the revision while this page still held its mount-time revision.
    click(buttonByLabel(driver.tree(), '延迟低的优先'))
    await driver.settle()
    server.state.revision = 5
    click(buttonByLabel(driver.tree(), '保存修改'))
    await driver.settle()

    const conflicted = driver.tree()
    expect(textOf(conflicted)).toContain('当前 revision 5')
    // The banner offers the reload action instead of leaving the user stuck.
    expect(buttonByLabel(conflicted, '重新载入')).toBeDefined()

    click(buttonByLabel(conflicted, '重新载入'))
    await driver.settle()
    expect(textOf(driver.tree())).not.toContain('当前 revision 5')
    // Reload picked up the winning revision from the server.
    const getPool = server.calls.filter((call) => call.method === 'GET' && call.url === '/api/anysearch-loop/pool')
    expect(getPool.length).toBeGreaterThanOrEqual(2)
  })

  it('tells the user a strategy-only document keeps the composition endpoints', async () => {
    const server = installFakeServer({ strategyOnly: true, revision: 2 })
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    const tree = driver.tree()
    // Not the "no keys yet — add your first key" empty state: the composition is
    // serving, and this page's save only switches strategy.
    expect(textOf(tree)).toContain('当前池文档没有端点')
    expect(textOf(tree)).toContain('这里的保存只切换轮询策略')
    expect(textOf(tree)).not.toContain('还没有任何密钥')
  })

  it('probes a persisted endpoint, states the cost and refreshes both views', async () => {
    const server = installFakeServer({
      revision: 3,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    click(buttonByLabel(driver.tree(), '编辑'))
    await driver.settle()
    expect(textOf(driver.tree())).toContain('成功且结果非空会消耗 1 次额度')

    await expandRow(driver)
    click(buttonByLabel(driver.tree(), '探活'))
    await driver.settle()

    const probe = server.calls.find((call) => call.method === 'POST' && call.url === '/api/anysearch-loop/probe')
    expect(probe).toBeDefined()
    expect(probe?.body).toEqual({ endpointId: 'k1' })

    const tree = driver.tree()
    expect(textOf(tree)).toContain('探活成功')
    expect(textOf(tree)).toContain('本次探测消耗了 1 次调用')
    expect(textOf(tree)).toContain('计入今日调用统计')
    // A probe changes counters: the page refreshes the pool and telemetry.
    expect(server.calls.filter((call) => call.method === 'GET' && call.url === '/api/anysearch-loop/pool').length).toBeGreaterThanOrEqual(2)
  })

  it('shows a skipped probe as not executed instead of not recovered', async () => {
    const server = installFakeServer({
      revision: 3,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const baseFetch = server.fetch
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (input === '/api/anysearch-loop/probe') {
        return respond(200, {
          ok: true,
          snapshot: {
            probe: [{ endpointId: 'k1', recovered: false, skipped: true, errorCode: 'rate_limited', message: 'busy', consumedQuota: false }],
          },
        })
      }
      return baseFetch(input, init)
    })
    const driver = createPageDriver()
    await driver.settle()
    await expandRow(driver)
    click(buttonByLabel(driver.tree(), '探活'))
    await driver.settle()
    const text = textOf(driver.tree())
    expect(text).toContain('探活未执行')
    expect(text).toContain('rate_limited')
    expect(text).not.toContain('探活失败')
  })

  it('shows a missing target result as not executed', async () => {
    const server = installFakeServer({
      revision: 3,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const baseFetch = server.fetch
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (input === '/api/anysearch-loop/probe') {
        return respond(200, { ok: true, snapshot: { probe: [] } })
      }
      return baseFetch(input, init)
    })
    const driver = createPageDriver()
    await driver.settle()
    await expandRow(driver)
    click(buttonByLabel(driver.tree(), '探活'))
    await driver.settle()
    expect(textOf(driver.tree())).toContain('探活未执行：宿主没有返回目标端点结果')
  })

  it('reports an old host without the probe route', async () => {
    const server = installFakeServer({
      revision: 3,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const baseFetch = server.fetch
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (input === '/api/anysearch-loop/probe') return respond(404, { error: 'not-found' })
      return baseFetch(input, init)
    })
    const driver = createPageDriver()
    await driver.settle()
    await expandRow(driver)
    click(buttonByLabel(driver.tree(), '探活'))
    await driver.settle()
    expect(textOf(driver.tree())).toContain('当前宿主未加载探活接口')
  })

  it('keeps a typed key when the display name changes before saving', async () => {
    const server = installFakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    click(buttonByLabel(driver.tree(), '新增密钥'))
    await driver.settle()
    change(passwordInput(driver.tree()), { value: 'as_sk_unit_test_value' })
    change(inputById(driver.tree(), 'axl-label-0'), { value: '主邮箱' })

    click(buttonByLabel(driver.tree(), '保存修改'))
    await driver.settle()

    const keyWrite = server.calls.find((call) => call.method === 'POST' && call.url === '/api/anysearch-loop/key')
    expect(keyWrite?.body).toEqual({ ref: 'ANYSEARCH_KEY_1', value: 'as_sk_unit_test_value' })
    expect(server.state.configured.has('ANYSEARCH_KEY_1')).toBe(true)
    expect(textOf(driver.tree())).toContain('已保存')
    expect(textOf(driver.tree())).not.toContain('as_sk_unit_test_value')
  })

  it('collapses saved rows until Edit is used', async () => {
    const server = installFakeServer({
      revision: 2,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1', label: '主邮箱' }],
    })
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    expect(textOf(driver.tree())).not.toContain('显示名称')
    expect(textOf(driver.tree())).toContain('编辑')
    click(buttonByLabel(driver.tree(), '编辑'))
    await driver.settle()
    expect(textOf(driver.tree())).toContain('显示名称')
    expect(labelByText(driver.tree(), '显示名称').props.htmlFor).toBe('axl-label-0')
  })

  it('saves the edited row together with the untouched baseline row', async () => {
    const server = installFakeServer({
      revision: 4,
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1', label: 'first' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2', label: 'second' },
      ],
    })
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    click(buttonByLabel(driver.tree(), '编辑'))
    await driver.settle()
    change(inputById(driver.tree(), 'axl-label-1'), { value: 'renamed-second' })
    click(buttonByLabel(driver.tree(), '保存修改'))
    await driver.settle()

    const poolWrite = server.calls.find((call) => call.method === 'POST' && call.url === '/api/anysearch-loop/pool')
    const endpoints = (poolWrite?.body as { endpoints?: Array<Record<string, unknown>> } | undefined)?.endpoints
    expect(endpoints).toHaveLength(2)
    expect(endpoints?.[0]).toMatchObject({ id: 'k1', label: 'first' })
    expect(endpoints?.[1]).toMatchObject({ id: 'k2', label: 'renamed-second' })
  })

  it('renders probe success with the success tone, never the error tone', async () => {
    const server = installFakeServer({
      revision: 3,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()
    await expandRow(driver)
    click(buttonByLabel(driver.tree(), '探活'))
    await driver.settle()
    const toast = expectNode(
      driver.tree(),
      (node) => node.props['data-tone'] === 'success' || node.props['data-tone'] === 'error',
      'toast',
    )
    expect(toast.props['data-tone']).toBe('success')
  })

  it('does not probe a row that only exists in the editor', async () => {
    const server = installFakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    click(buttonByLabel(driver.tree(), '新增密钥'))
    await driver.settle()

    const probeButton = buttonByLabel(driver.tree(), '探活')
    expect(probeButton.props.disabled).toBe(true)
    expect(server.calls.some((call) => call.url === '/api/anysearch-loop/probe')).toBe(false)
  })

  it('probes every saved key with one batch POST and applies the snapshot', async () => {
    const server = installFakeServer({
      revision: 5,
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2' },
      ],
      probeEndpoints: [
        {
          id: 'k1',
          enabled: true,
          auth: 'credential',
          health: 'exhausted',
          consecutiveFailures: 1,
          lastErrorAt: '2026-11-10T10:00:00.000Z',
          lastErrorKind: 'quota_exhausted',
        },
        {
          id: 'k2',
          enabled: true,
          auth: 'credential',
          health: 'cooldown',
          consecutiveFailures: 0,
          cooldownUntil: '2026-11-10T10:01:00.000Z',
        },
      ],
      probeResults: [
        { endpointId: 'k1', recovered: false, errorCode: 'quota_exhausted', message: '402', consumedQuota: false },
        { endpointId: 'k2', recovered: false, skipped: true, errorCode: 'rate_limited', message: 'busy', consumedQuota: false },
      ],
    })
    server.state.configured.add('ANYSEARCH_KEY_1')
    server.state.configured.add('ANYSEARCH_KEY_2')
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    click(buttonByLabel(driver.tree(), '一键测活'))
    await driver.settle()

    // One POST, batch mode: the page never fans out one request per row.
    const probes = server.calls.filter((call) => call.method === 'POST' && call.url === '/api/anysearch-loop/probe')
    expect(probes).toHaveLength(1)
    expect(probes[0]?.body).toEqual({ all: true })

    const tree = driver.tree()
    // The summary toast counts every outcome instead of hiding skipped rows.
    expect(textOf(tree)).toContain('测活完成：成功 0 · 失败 1 · 跳过 1')
    // The skipped row gets its own chip; the failed one keeps its code.
    expect(textOf(tree)).toContain('探活未执行')
    // Badges follow the probe snapshot: exhausted -> issue, cooldown -> watch.
    const titles = titlesOf(tree)
    expect(titles.some((title) => title.includes('额度已耗尽'))).toBe(true)
    expect(titles.some((title) => title.includes('限流冷却中'))).toBe(true)
    const badges = statusBadges(tree)
    expect(badges).toHaveLength(2)
    expect(badges[0]?.props['data-kind']).toBe('issue')
    expect(badges[1]?.props['data-kind']).toBe('watch')
    // A probe changes counters: the page refreshes the pool and telemetry views.
    expect(
      server.calls.filter((call) => call.method === 'GET' && call.url === '/api/anysearch-loop/pool').length,
    ).toBeGreaterThanOrEqual(2)
    expect(
      server.calls.filter((call) => call.method === 'GET' && call.url === '/api/anysearch-loop/telemetry').length,
    ).toBeGreaterThanOrEqual(2)
  })

  it('keeps the one-click probe disabled when the host lacks the batch mode', async () => {
    const server = installFakeServer({
      revision: 1,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
      capabilities: ['probe', 'strategyOnly'],
    })
    server.state.configured.add('ANYSEARCH_KEY_1')
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    const button = buttonByLabel(driver.tree(), '一键测活')
    expect(button.props.disabled).toBe(true)
    expect(String(button.props.title)).toContain('当前宿主未加载批量测活接口')
    expect(server.calls.some((call) => call.url === '/api/anysearch-loop/probe')).toBe(false)
  })

  it('keeps the one-click probe disabled while no saved key is configured', async () => {
    const server = installFakeServer({
      revision: 1,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    expect(buttonByLabel(driver.tree(), '一键测活').props.disabled).toBe(true)
    expect(server.calls.some((call) => call.url === '/api/anysearch-loop/probe')).toBe(false)
  })

  it('badges follow the core status over call telemetry', async () => {
    const server = installFakeServer({
      revision: 3,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
      // The core latched an exhaustion; process telemetry still remembers the
      // successes before it, and must not outvote the newer evidence.
      status: [
        {
          endpointId: 'k1',
          enabled: true,
          auth: 'credential',
          health: 'exhausted',
          consecutiveFailures: 2,
          lastErrorAt: '2026-11-10T10:00:00.000Z',
          lastErrorKind: 'quota_exhausted',
        },
      ],
      telemetry: telemetrySnapshot([
        {
          endpointId: 'k1',
          total: 10,
          succeeded: 10,
          failed: 0,
          consecutiveFailures: 0,
          lastSuccessAt: '2026-11-10T09:00:00.000Z',
          byCode: {},
          recent: [],
        },
      ]),
    })
    server.state.configured.add('ANYSEARCH_KEY_1')
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    const badge = statusBadge(driver.tree())
    expect(badge.props['data-kind']).toBe('issue')
    expect(textOf(badge)).toContain('异常')
    expect(String(badge.props.title)).toContain('额度已耗尽')
  })

  it('badges follow a healthy core status over failing telemetry', async () => {
    const server = installFakeServer({
      revision: 3,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
      status: [
        {
          endpointId: 'k1',
          enabled: true,
          auth: 'credential',
          health: 'healthy',
          consecutiveFailures: 0,
          lastSuccessAt: '2026-11-10T10:00:00.000Z',
        },
      ],
      telemetry: telemetrySnapshot([
        {
          endpointId: 'k1',
          total: 5,
          succeeded: 1,
          failed: 4,
          consecutiveFailures: 4,
          lastFailureAt: '2026-11-10T11:00:00.000Z',
          lastErrorCode: 'timeout',
          byCode: { timeout: 4 },
          recent: [],
        },
      ]),
    })
    server.state.configured.add('ANYSEARCH_KEY_1')
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    const badge = statusBadge(driver.tree())
    expect(badge.props['data-kind']).toBe('healthy')
    expect(String(badge.props.title)).toContain('上次成功')
  })

  it('applies the probe snapshot status to the probed row', async () => {
    const server = installFakeServer({
      revision: 3,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
      probeEndpoints: [
        {
          id: 'k1',
          enabled: true,
          auth: 'credential',
          health: 'healthy',
          consecutiveFailures: 0,
          lastSuccessAt: '2026-11-10T10:00:00.000Z',
        },
      ],
    })
    server.state.configured.add('ANYSEARCH_KEY_1')
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    // No status feed and no telemetry: nothing is proven yet.
    expect(statusBadge(driver.tree()).props['data-kind']).toBe('idle')

    await expandRow(driver)
    click(buttonByLabel(driver.tree(), '探活'))
    await driver.settle()

    const badge = statusBadge(driver.tree())
    expect(badge.props['data-kind']).toBe('healthy')
    expect(String(badge.props.title)).toContain('上次成功')
  })

  it('reports a rejected batch probe through the shared probe error mapping', async () => {
    const server = installFakeServer({
      revision: 4,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
      probeError: {
        status: 502,
        body: { error: 'probe-failed', code: 'timeout', message: 'the probe round timed out' },
      },
    })
    server.state.configured.add('ANYSEARCH_KEY_1')
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    click(buttonByLabel(driver.tree(), '一键测活'))
    await driver.settle()

    // Same mapping as the single-row probe: `probeFailed · code · detail`.
    const text = textOf(driver.tree())
    expect(text).toContain('探测失败 · timeout · the probe round timed out')
    // A failed round proves nothing about the rows: no chip is attached.
    expect(text).not.toContain('上次探活')
  })

  it('creates exactly one visibility-aware poll and refreshes both views on tick', async () => {
    const server = installFakeServer({
      revision: 2,
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    server.state.configured.add('ANYSEARCH_KEY_1')
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    const getCount = (url: string): number =>
      server.calls.filter((call) => call.method === 'GET' && call.url === url).length

    // Mount fetched once; the poll is the only interval and it is 60 s.
    expect(getCount('/api/anysearch-loop/pool')).toBe(1)
    expect(getCount('/api/anysearch-loop/telemetry')).toBe(1)
    expect(timers.intervals).toHaveLength(1)
    expect(timers.intervals[0]?.ms).toBe(60_000)

    timers.intervals[0]?.handler()
    await driver.settle()
    expect(getCount('/api/anysearch-loop/pool')).toBe(2)
    expect(getCount('/api/anysearch-loop/telemetry')).toBe(2)

    // A hidden document costs nothing, even when the interval still runs.
    vi.stubGlobal('document', { visibilityState: 'hidden' })
    timers.intervals[0]?.handler()
    await driver.settle()
    expect(getCount('/api/anysearch-loop/pool')).toBe(2)
    expect(getCount('/api/anysearch-loop/telemetry')).toBe(2)

    // Unmount clears the poll instead of leaving it behind.
    driver.unmount()
    expect(timers.cleared).toHaveLength(1)
  })

  it('writes the pool once and then every typed key with a single save', async () => {
    const server = installFakeServer({ revision: 1, endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }] })
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    // A clean page shows no save bar at all.
    expect(nodesByClass(driver.tree(), 'axl-savebar')).toHaveLength(0)

    await expandRow(driver)
    change(passwordInput(driver.tree()), { value: 'unit-key-one' })
    click(buttonByLabel(driver.tree(), '新增密钥'))
    await driver.settle()
    change(passwordInput(driver.tree()), { value: 'unit-key-two' })

    const bar = nodesByClass(driver.tree(), 'axl-savebar')[0]
    expect(bar).toBeDefined()
    expect(textOf(bar)).toContain('有 2 处未保存修改')
    expect(textOf(bar)).toContain('含 2 个新密钥')

    click(buttonByLabel(driver.tree(), '保存修改'))
    await driver.settle()

    const writes = server.calls.filter((call) => call.method === 'POST')
    expect(writes.map((call) => call.url)).toEqual([
      '/api/anysearch-loop/pool',
      '/api/anysearch-loop/key',
      '/api/anysearch-loop/key',
    ])
    expect(writes[1]?.body).toEqual({ ref: 'ANYSEARCH_KEY_1', value: 'unit-key-one' })
    expect(writes[2]?.body).toEqual({ ref: 'ANYSEARCH_KEY_2', value: 'unit-key-two' })
    const after = driver.tree()
    expect(textOf(after)).toContain('已保存')
    expect(textOf(after)).not.toContain('unit-key-')
    // Saving a new row must not leave the page looking dirty.
    expect(nodesByClass(after, 'axl-savebar')).toHaveLength(0)
  })

  it('keeps a failed key on its row and reports it instead of claiming success', async () => {
    const server = installFakeServer({
      revision: 1,
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2' },
      ],
    })
    const baseFetch = server.fetch
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as { ref?: string })
      if (input === '/api/anysearch-loop/key' && body?.ref === 'ANYSEARCH_KEY_2') {
        return respond(400, { fields: [{ path: 'value', message: 'key rejected by the store' }] })
      }
      return baseFetch(input, init)
    })
    const driver = createPageDriver()
    await driver.settle()

    // Open both rows in turn and type a key into each.
    await expandRow(driver)
    change(passwordInput(driver.tree()), { value: 'unit-key-b' })
    click(buttonByLabel(driver.tree(), '编辑'))
    await driver.settle()
    change(passwordInput(driver.tree()), { value: 'unit-key-a' })

    click(buttonByLabel(driver.tree(), '保存修改'))
    await driver.settle()

    const text = textOf(driver.tree())
    expect(text).toContain('有密钥未写入')
    expect(text).toContain('key rejected by the store')
    expect(text).not.toContain('已保存')
    expect(server.state.configured.has('ANYSEARCH_KEY_1')).toBe(true)
    expect(server.state.configured.has('ANYSEARCH_KEY_2')).toBe(false)
  })

  it('discards every edit only after a second click', async () => {
    const server = installFakeServer({ revision: 1, endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1', label: 'first' }] })
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    await expandRow(driver)
    change(inputById(driver.tree(), 'axl-label-0'), { value: 'renamed' })
    click(buttonByLabel(driver.tree(), '放弃修改'))
    await driver.settle()
    expect(inputById(driver.tree(), 'axl-label-0').props.value).toBe('renamed')

    click(buttonByLabel(driver.tree(), '再次点击放弃全部修改'))
    await driver.settle()
    expect(nodesByClass(driver.tree(), 'axl-savebar')).toHaveLength(0)
    expect(textOf(driver.tree())).toContain('first')
    expect(server.calls.some((call) => call.method === 'POST')).toBe(false)
  })

  it('removes a stored key only after a second click', async () => {
    const server = installFakeServer({ revision: 1, endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }] })
    server.state.configured.add('ANYSEARCH_KEY_1')
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    await expandRow(driver)
    click(buttonByLabel(driver.tree(), '移除密钥'))
    await driver.settle()
    expect(server.calls.some((call) => call.url === '/api/anysearch-loop/key/remove')).toBe(false)

    click(buttonByLabel(driver.tree(), '再次点击移除密钥'))
    await driver.settle()
    expect(server.calls.some((call) => call.url === '/api/anysearch-loop/key/remove')).toBe(true)
    expect(server.state.configured.has('ANYSEARCH_KEY_1')).toBe(false)
  })

  it('switches the page language and remembers the choice', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    })
    const server = installFakeServer({ revision: 1, endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }] })
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    expect(textOf(driver.tree())).toContain('AnySearch 密钥池')
    const zh = buttonByLabel(driver.tree(), '中文')
    expect(zh.props['aria-pressed']).toBe('true')

    click(buttonByLabel(driver.tree(), 'English'))
    await driver.settle()
    const english = textOf(driver.tree())
    expect(english).toContain('AnySearch key pool')
    expect(english).toContain('Add key')
    expect(buttonByLabel(driver.tree(), 'English').props['aria-pressed']).toBe('true')
    expect(store.get('anysearch-loop.lang')).toBe('en')

    // A fresh mount restores the stored language.
    const second = createPageDriver()
    await second.settle()
    expect(textOf(second.tree())).toContain('AnySearch key pool')
  })

  it('falls back to the shell language when storage throws', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    })
    const server = installFakeServer()
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()
    expect(textOf(driver.tree())).toContain('AnySearch 密钥池')

    click(buttonByLabel(driver.tree(), 'English'))
    await driver.settle()
    expect(textOf(driver.tree())).toContain('AnySearch key pool')
  })

  it('summarizes pool health in one strip', async () => {
    const server = installFakeServer({
      revision: 1,
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2' },
        { id: 'k3', apiKeyEnv: 'ANYSEARCH_KEY_3', enabled: false },
      ],
    })
    server.state.configured.add('ANYSEARCH_KEY_1')
    vi.stubGlobal('fetch', server.fetch)
    const driver = createPageDriver()
    await driver.settle()

    const strip = nodesByClass(driver.tree(), 'axl-health')[0]
    expect(strip).toBeDefined()
    // k1 configured (idle), k2 missing a key, k3 stopped.
    expect(textOf(strip)).toContain('1 / 3 可用')
    const kinds = nodesByClass(driver.tree(), 'axl-health-bar')[0]?.children.map((node) => (node as VNode).props['data-kind'])
    expect(kinds).toEqual(['idle', 'missing', 'stopped'])
  })
})
