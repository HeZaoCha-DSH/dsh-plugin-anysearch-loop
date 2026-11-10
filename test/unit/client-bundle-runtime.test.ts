/**
 * Regression: execute the built browser bundle with a stateful hook runtime.
 *
 * The source-level page tests import TypeScript modules directly and therefore
 * cannot see errors introduced by the browser-half concatenator. A runtime
 * `ReferenceError` is also invisible to the static bundle lint. This test loads
 * the actual `client.js`, registers the plugin, renders the settings page with
 * real pool data, and lets the hook state settle -- so an unresolved import
 * alias (the 0.3.0 blank-page regression) fails here.
 */

import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import type { ReactLike } from '../../src/client/page.js'

interface VNode {
  type: unknown
  props: Record<string, unknown>
  children: unknown[]
}

interface HookSlot {
  kind: 'state' | 'memo' | 'effect'
  value?: unknown
  deps?: readonly unknown[]
  effect?: () => void | (() => void)
  cleanup?: (() => void) | undefined
}

function isVNode(value: unknown): value is VNode {
  return typeof value === 'object' && value !== null && Array.isArray((value as VNode).children)
}

function textOf(node: unknown): string {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!isVNode(node)) return ''
  return node.children.map(textOf).join('')
}

function hasClass(node: unknown, className: string): boolean {
  if (Array.isArray(node)) return node.some((child) => hasClass(child, className))
  if (!isVNode(node)) return false
  if (node.props.className === className) return true
  return node.children.some((child) => hasClass(child, className))
}

function loadBundle(): {
  load(React: ReactLike): { apply: (ctx: unknown) => void }
} {
  const source = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')
  let factory:
    | ((require: (name: string) => unknown) => Record<string, unknown>)
    | undefined
  ;(globalThis as { window?: unknown }).window = {
    __ModuleLoader__: {
      load(entry: { factory: (require: (name: string) => unknown) => Record<string, unknown> }) {
        factory = entry.factory
      },
    },
  }
  ;(globalThis as { document?: unknown }).document = {
    createElement() {
      return { setAttribute() {}, set textContent(_value: string) {}, remove() {} }
    },
    head: { appendChild() {} },
  }
  new Function(source)() // eslint-disable-line no-new-func
  if (factory === undefined) throw new Error('client bundle did not call __ModuleLoader__.load')
  const resolvedFactory = factory
  return {
    load(React) {
      const exports = resolvedFactory((name) => {
        if (name === 'react') return React
        throw new Error('unexpected require ' + name)
      })
      return exports as unknown as { apply: (ctx: unknown) => void }
    },
  }
}

function createPageDriver(): {
  React: ReactLike
  render(component: (props: Record<string, unknown>) => unknown, props: Record<string, unknown>): Promise<VNode>
} {
  const hooks: HookSlot[] = []
  let hookIndex = 0
  let pendingEffects: number[] = []
  let dirty = true
  let current: VNode | undefined

  const useState = <T>(initial: T | (() => T)): [T, (next: T | ((value: T) => T)) => void] => {
    const index = hookIndex++
    if (hooks[index] === undefined) {
      hooks[index] = { kind: 'state', value: typeof initial === 'function' ? (initial as () => T)() : initial }
    }
    const slot = hooks[index]
    if (slot === undefined || slot.kind !== 'state') throw new Error('state slot corrupted')
    const set = (next: T | ((value: T) => T)): void => {
      const value = typeof next === 'function' ? (next as (value: T) => T)(slot.value as T) : next
      if (Object.is(value, slot.value)) return
      slot.value = value
      dirty = true
    }
    return [slot.value as T, set]
  }

  const useMemo = <T>(factory: () => T, deps: readonly unknown[]): T => {
    const index = hookIndex++
    const existing = hooks[index]
    const same = existing !== undefined && existing.kind === 'memo' && existing.deps !== undefined &&
      existing.deps.length === deps.length && existing.deps.every((value, position) => Object.is(value, deps[position]))
    if (same) return existing.value as T
    const value = factory()
    hooks[index] = { kind: 'memo', deps, value }
    return value
  }

  const useEffect = (effect: () => void | (() => void), deps?: readonly unknown[]): void => {
    const index = hookIndex++
    const existing = hooks[index]
    if (existing !== undefined && existing.kind === 'effect' && existing.deps !== undefined && deps !== undefined &&
      existing.deps.length === deps.length && existing.deps.every((value, position) => Object.is(value, deps[position]))) {
      return
    }
    hooks[index] = { kind: 'effect', deps, effect, cleanup: undefined }
    pendingEffects.push(index)
  }

  const React = { createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children }), useState, useEffect, useMemo } as unknown as ReactLike

  return {
    React,
    async render(component, props) {
      for (let guard = 0; guard < 50; guard += 1) {
        if (!dirty) break
        dirty = false
        hookIndex = 0
        pendingEffects = []
        const output = component(props)
        if (!isVNode(output)) throw new Error('settings page did not return an element')
        current = output
        for (const index of pendingEffects) {
          const slot = hooks[index]
          if (slot !== undefined && slot.kind === 'effect' && slot.effect !== undefined) {
            slot.cleanup?.()
            const cleanup = slot.effect()
            slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
          }
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
      if (current === undefined) throw new Error('settings page never rendered')
      return current
    },
  }
}

describe('client bundle runtime', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window
    delete (globalThis as { document?: unknown }).document
  })

  it('renders the settings page with pool data without unresolved imports', async () => {
    const pool = {
      version: 2,
      revision: 1,
      strategy: 'round-robin',
      strategyOnly: false,
      endpoints: [{ id: 'key-1', apiKeyEnv: 'KEY_1', account: 'acct-a', dailyQuota: 100, priority: 0, label: 'owner', enabled: true }],
      refs: [{ name: 'KEY_1', configured: true }],
      limits: {},
      warnings: [],
    }
    const telemetry = {
      generatedAt: new Date().toISOString(),
      endpoints: [],
      today: { day: '2026-11-10', calls: 1, succeeded: 1, failed: 0 },
      totals: { calls: 1, succeeded: 1, failed: 0, successRate: 1 },
    }
    const previousFetch = globalThis.fetch
    // The page owns exactly one 60 s status poll; capture it instead of leaving
    // a real timer behind after the test file finishes.
    const previousSetInterval = globalThis.setInterval
    const previousClearInterval = globalThis.clearInterval
    const intervals: unknown[] = []
    globalThis.setInterval = ((handler: () => void, ms?: number) => {
      intervals.push({ handler, ms })
      return 1
    }) as unknown as typeof setInterval
    globalThis.clearInterval = (() => undefined) as unknown as typeof clearInterval
    globalThis.fetch = (async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (String(url).includes('/telemetry') ? telemetry : pool),
    })) as unknown as typeof fetch
    try {
      const bundle = loadBundle()
      const driver = createPageDriver()
      let component: ((props: Record<string, unknown>) => unknown) | undefined
      const ctx = {
        slots: {
          inject: (_name: string, callback: () => unknown) => callback(),
          register: (_meta: Record<string, unknown>, registered: (props: Record<string, unknown>) => unknown) => {
            component = registered
            return () => {}
          },
        },
        locale: { bind: () => (key: string) => key, register: () => () => {} },
        effect: (callback: () => unknown) => { callback(); return () => {} },
      }
      bundle.load(driver.React).apply(ctx)
      if (component === undefined) throw new Error('client bundle did not register a settings component')
      const wrapper = component({ ctx })
      if (!isVNode(wrapper) || typeof wrapper.type !== 'function') {
        throw new Error('settings page component missing')
      }
      const settled = await driver.render(
        wrapper.type as (props: Record<string, unknown>) => unknown,
        wrapper.props,
      )
      expect(textOf(settled)).toContain('title')
      expect(hasClass(settled, 'axl-pool')).toBe(true)
      expect(hasClass(settled, 'axl-empty')).toBe(false)
    } finally {
      globalThis.fetch = previousFetch
      globalThis.setInterval = previousSetInterval
      globalThis.clearInterval = previousClearInterval
    }
  })
})
