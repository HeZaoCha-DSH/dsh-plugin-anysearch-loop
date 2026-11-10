/**
 * Unit: browser-half budget and shape.
 *
 * The settings page loads on every app start, so its cost is paid eagerly. These
 * assertions keep it small and timer-free: a bundle that grows a polling loop
 * fails here instead of slowing the shell down.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const BUNDLE = new URL('../../client.js', import.meta.url)
// Roughly a seventh of the reference settings bundle (476 KB for eleven pages),
// while this one page carries the key pool, key entry and per-key call history.
const MAX_BYTES = 68_000

function bundle(): string {
  return readFileSync(BUNDLE, 'utf8')
}

describe('client.js bundle', () => {
  it('is shipped next to the package', () => {
    expect(existsSync(BUNDLE)).toBe(true)
  })

  it('stays inside the size budget', () => {
    expect(statSync(BUNDLE).size).toBeLessThanOrEqual(MAX_BYTES)
  })

  it('loads through the DSH module loader', () => {
    const source = bundle()
    expect(source).toContain('__ModuleLoader__.load(')
    expect(source).toContain('factory:')
    expect(source).toContain("require('react')")
  })

  it('registers the settings section the shell renders', () => {
    const source = bundle()
    expect(source).toContain("'settings.section'")
    expect(source).toContain("'anysearch-loop'")
    expect(source).toContain('order: 36')
  })

  it('exposes the per-API ownership fields', () => {
    const source = bundle()
    // The acceptance criterion: each polling API carries an account (quota
    // ownership), a service base URL and a rotation priority.
    expect(source).toContain('归属账号（共享额度）')
    expect(source).toContain('归属服务地址')
    expect(source).toContain('轮询优先级')
    expect(source).toContain("fieldError(index, 'baseURL')")
    expect(source).toContain("fieldError(index, 'priority')")
    // A newly added row must be persisted before its key can be written.
    expect(source).toContain('persistDocument')
    expect(source).toContain('/api/anysearch-loop/key')
  })

  it('edits and validates every v2 ownership field', () => {
    const source = bundle()
    // Each field is an editable cell with its own error slot, not a read-only
    // badge: the acceptance list requires per-API account/baseURL/priority.
    expect(source).toContain('来源标注')
    expect(source).toContain("fieldError(index, 'account')")
    expect(source).toContain("fieldError(index, 'label')")
    expect(source).toContain('axl-base-')
    expect(source).toContain('axl-account-')
    expect(source).toContain('axl-priority-')
    expect(source).toContain('axl-label-')
  })

  it('persists the pool before it writes a credential', () => {
    const source = bundle()
    // Static order in saveKey: the pool POST awaits inside persistDocument
    // before the key route is called. The behavioural proof is in
    // test/unit/client-page.test.ts; this guard keeps the bundle from drifting
    // back to the key-first flow that the server rejects.
    const persist = source.indexOf('await persistDocument(')
    const keyWrite = source.indexOf("fetch('/api/anysearch-loop/key'")
    expect(persist).toBeGreaterThanOrEqual(0)
    expect(keyWrite).toBeGreaterThan(persist)
  })

  it('has no recurring timers or event streams', () => {
    const source = bundle()
    expect(source).not.toMatch(/setInterval\s*\(/)
    expect(source).not.toMatch(/setTimeout\s*\(/)
    expect(source).not.toContain('new EventSource')
  })

  it('talks only to its own pool endpoint', () => {
    const source = bundle()
    const calls = source.match(/fetch\('([^']+)'/g) ?? []
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(call).toMatch(/^fetch\('\/api\/anysearch-loop\/(pool|telemetry|key|key\/remove|probe)'/u)
    }
    expect(source).toContain("fetch('/api/anysearch-loop/probe'")
  })

  it('carries the strategy-only hint and the probe cost notice', () => {
    const source = bundle()
    // The page must explain a strategy-only document instead of showing an
    // empty pool, and must state that a successful non-empty probe costs a call.
    expect(source).toContain('当前使用组合配置中的端点')
    expect(source).toContain('探测是真实搜索调用')
  })

  it('parses as a script and never injects markup', () => {
    const source = bundle()
    expect(() => new Function(source)).not.toThrow()
    expect(source).not.toContain('dangerouslySetInnerHTML')
    expect(source).not.toContain('innerHTML')
    expect(source).not.toContain('eval(')
  })

  it('never carries key material or inline imagery', () => {
    const source = bundle()
    // The hint text may mention the prefix; an actual key value may not ship.
    expect(source).not.toMatch(/as_sk_[A-Za-z0-9]{8,}/u)
    expect(source).not.toContain('data:image/')
  })
})
