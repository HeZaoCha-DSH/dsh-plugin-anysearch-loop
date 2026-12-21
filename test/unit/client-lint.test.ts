/**
 * Unit: browser-half budget and shape.
 *
 * The settings page loads on every app start, so its cost is paid eagerly. These
 * assertions keep it small: one visible-only status poll is the only timer the
 * browser half may create, so an accidental polling loop fails here instead of
 * slowing the shell down.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DICT } from '../../src/client/i18n.js'

const BUNDLE = new URL('../../client.js', import.meta.url)
// Roughly a fifth of the reference settings bundle (476 KB for eleven pages):
// this one page carries the key pool, key entry, per-key call history, the
// one-click probe round and the 60 s status poll.
const MAX_BYTES = 100_000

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

  it('ships the same keys in the Chinese and English dictionaries', () => {
    const zh = Object.keys(DICT.zh ?? {}).sort()
    const en = Object.keys(DICT.en ?? {}).sort()
    expect(zh.length).toBeGreaterThan(0)
    expect(en).toEqual(zh)
  })

  it('draws the language flags inline instead of shipping emoji or images', () => {
    const source = bundle()
    expect(source).toContain('anysearch-loop.lang')
    expect(source).not.toMatch(/[\u{1F1E6}-\u{1F1FF}]/u)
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
    expect(source).toContain('服务地址（高级）')
    expect(source).toContain('轮询优先级')
    expect(source).toContain('fieldError(index, key)')
    // A newly added row must be persisted before its key can be written.
    expect(source).toContain('persistDocument')
    expect(source).toContain('/api/anysearch-loop/key')
  })

  it('edits and validates every v2 ownership field', () => {
    const source = bundle()
    // Advanced fields are generated from one labelled control with an error
    // slot; the display name is the primary label.
    expect(source).toContain('显示名称')
    expect(source).toContain('fieldError(index, key)')
    expect(source).toContain("'axl-' + key")
    expect(source).toContain("inputField('account'")
    expect(source).toContain("inputField('priority'")
    expect(source).toContain("inputField('baseURL'")
    expect(source).toContain("inputField('label'")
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

  it('creates exactly one 60 s status poll and no other timer', () => {
    const source = bundle()
    // One interval, cleared on unmount; no timeouts and no event stream.
    expect(source.match(/setInterval\(/gu) ?? []).toHaveLength(1)
    expect(source).toContain('clearInterval(')
    expect(source.match(/setTimeout\(/gu) ?? []).toHaveLength(0)
    expect(source).not.toContain('new EventSource')
    // The poll must stay alive only while the tab is visible.
    expect(source).toContain("visibilityState === 'hidden'")
  })

  it('talks only to its own pool endpoint', () => {
    const source = bundle()
    const calls = source.match(/fetch\('([^']+)'/g) ?? []
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(call).toMatch(/^fetch\('\/api\/anysearch-loop\/(pool|telemetry|key|key\/remove|probe|update-check)'/u)
    }
    expect(source).toContain("fetch('/api/anysearch-loop/probe'")
    expect(source).toContain("fetch('/api/anysearch-loop/update-check'")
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
