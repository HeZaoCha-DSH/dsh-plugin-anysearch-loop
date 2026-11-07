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
const MAX_BYTES = 64_000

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
    for (const call of calls) expect(call).toMatch(/^fetch\('\/api\/anysearch-loop\/(pool|telemetry|key|key\/remove)'/u)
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
