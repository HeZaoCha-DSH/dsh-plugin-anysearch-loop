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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { DICT } from '../../src/client/i18n.js'
import { createSettingsPage, type ClientContext, type ReactLike } from '../../src/client/page.js'
import {
  POOL_DOCUMENT_VERSION,
  POOL_LIMITS,
  type PoolEndpoint,
  type PoolStrategy,
  type PoolView,
} from '../../src/pool-schema.js'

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

  return { settle, tree }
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

function poolView(state: FakePoolState): PoolView {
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
  }
}

function installFakeServer(): FakeServer {
  const state: FakePoolState = {
    revision: 0,
    strategy: 'round-robin',
    endpoints: [],
    configured: new Set<string>(),
  }
  const calls: FetchCall[] = []

  const applyDocument = (body: unknown): FakeResponse => {
    const document = body as { revision?: number; strategy?: PoolStrategy; endpoints?: PoolEndpoint[] }
    if (document.revision !== state.revision) return respond(409, { revision: state.revision })
    state.revision += 1
    state.strategy = document.strategy ?? state.strategy
    state.endpoints = Array.isArray(document.endpoints)
      ? document.endpoints.map((endpoint) => ({ ...endpoint }))
      : []
    return respond(200, poolView(state))
  }

  async function fakeFetch(input: string, init?: RequestInit): Promise<FakeResponse> {
    const method = init?.method ?? 'GET'
    const raw = init?.body
    const body: unknown = raw === undefined ? undefined : (JSON.parse(String(raw)) as unknown)
    calls.push({ url: input, method, body })

    if (input === '/api/anysearch-loop/pool') {
      return method === 'POST' ? applyDocument(body) : respond(200, poolView(state))
    }
    if (input === '/api/anysearch-loop/telemetry') return respond(404, {})
    if (input === '/api/anysearch-loop/key' && method === 'POST') {
      const payload = body as { ref?: string }
      const reference = payload.ref ?? ''
      // Same precondition as the real route: the reference must already belong
      // to a persisted endpoint.
      if (!state.endpoints.some((endpoint) => endpoint.apiKeyEnv === reference)) {
        return respond(400, { fields: [{ path: 'ref', message: 'add the endpoint first' }] })
      }
      state.configured.add(reference)
      return respond(200, poolView(state))
    }
    if (input === '/api/anysearch-loop/key/remove' && method === 'POST') {
      const payload = body as { ref?: string }
      state.configured.delete(payload.ref ?? '')
      return respond(200, poolView(state))
    }
    return respond(404, {})
  }

  return { calls, state, fetch: fakeFetch }
}

/* ------------------------------------------------------------------------- */
/* Tests                                                                      */
/* ------------------------------------------------------------------------- */

describe('settings page', () => {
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
      { label: '归属服务地址', id: 'axl-base-0' },
      { label: '归属账号（共享额度）', id: 'axl-account-0' },
      { label: '轮询优先级', id: 'axl-priority-0' },
      { label: '来源标注', id: 'axl-label-0' },
    ]
    for (const field of fields) {
      const label = labelByText(tree, field.label)
      expect(label.props.htmlFor).toBe(field.id)
      expect(inputById(tree, field.id).props.value).toBe('')
    }

    change(inputById(tree, 'axl-base-0'), { value: 'https://a.example.com' })
    change(inputById(tree, 'axl-account-0'), { value: 'acct-a' })
    change(inputById(tree, 'axl-priority-0'), { value: '7' })
    change(inputById(tree, 'axl-label-0'), { value: '主邮箱' })
    change(inputById(tree, 'axl-quota-0'), { value: '500' })

    click(buttonByLabel(driver.tree(), '保存变更'))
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

    change(inputById(driver.tree(), 'axl-base-0'), { value: 'https://b.example.com' })
    change(inputById(driver.tree(), 'axl-account-0'), { value: 'acct-b' })
    change(inputById(driver.tree(), 'axl-priority-0'), { value: '3' })
    change(passwordInput(driver.tree()), { value: 'unit-test-key-value' })

    click(buttonByLabel(driver.tree(), '保存密钥'))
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
    // The page clears the input and reports success, never echoing the value.
    const afterKey = driver.tree()
    expect(textOf(afterKey)).toContain('密钥已保存')
    expect(textOf(afterKey)).not.toContain('unit-test-key-value')
    expect(passwordInput(afterKey).props.value).toBe('')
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

    // The normal save is disabled and the key flow stops before any write.
    expect(buttonByLabel(tree, '保存变更').props.disabled).toBe(true)
    click(buttonByLabel(tree, '保存密钥'))
    await driver.settle()

    expect(server.calls.filter((call) => call.method === 'POST')).toEqual([])
    expect(textOf(driver.tree())).toContain('配置未通过校验')
  })
})
