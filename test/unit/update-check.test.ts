/**
 * Unit: on-demand plugin update checker.
 */

import { describe, expect, it } from 'vitest'
import {
  MAX_UPDATE_RESPONSE_BYTES,
  UpdateCheckError,
  compareSemver,
  createUpdateChecker,
  parseSemver,
  type UpdateFetch,
} from '../../src/update-check.js'

function jsonResponse(body: string, status = 200, extraHeaders: Record<string, string> = {}): Awaited<ReturnType<UpdateFetch>> {
  const bytes = new TextEncoder().encode(body)
  const headers = new Map<string, string>(
    Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v]),
  )
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    text: async () => body,
  }
}

describe('parseSemver / compareSemver', () => {
  it('compares release and prerelease versions per SemVer 2.0.0', () => {
    expect(compareSemver('0.9.0', '0.8.5')).toBeGreaterThan(0)
    expect(compareSemver('0.9.0', '0.9.0')).toBe(0)
    expect(compareSemver('0.8.5', '0.9.0')).toBeLessThan(0)
    expect(compareSemver('0.9.0', '0.9.0-rc.1')).toBeGreaterThan(0)
    expect(compareSemver('0.9.0-rc.2', '0.9.0-rc.1')).toBeGreaterThan(0)
    expect(compareSemver('0.9.0-rc.10', '0.9.0-rc.2')).toBeGreaterThan(0)
  })

  it('rejects malformed versions', () => {
    expect(parseSemver('v0.9.0')).toBeUndefined()
    expect(parseSemver('0.9')).toBeUndefined()
    expect(parseSemver('0.9.0; rm -rf /')).toBeUndefined()
    expect(compareSemver('bad', '0.9.0')).toBeUndefined()
  })
})

describe('createUpdateChecker', () => {
  it('detects a newer version from npmjs and enforces redirect=error', async () => {
    const calls: Array<{ url: string; redirect?: string }> = []
    const check = createUpdateChecker({
      currentVersion: '0.8.5',
      now: () => 1_700_000_000_000,
      fetch: async (url, init) => {
        calls.push({ url, redirect: init?.redirect })
        return jsonResponse(JSON.stringify({ version: '0.9.0', homepage: 'https://evil.example' }))
      },
    })
    const result = await check()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toContain('registry.npmjs.org')
    expect(calls[0]?.redirect).toBe('error')
    expect(result.hasUpdate).toBe(true)
    expect(result.source).toBe('npmjs')
    expect(result.latestVersion).toBe('0.9.0')
    expect(result.releaseUrl).toBe('https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/releases/tag/v0.9.0')
    expect(result.upgradeCommand).toBe('dsh plugin --profile web add dsh-anysearch-loop@0.9.0')
  })

  it('falls back to CNB mirror when npmjs fails', async () => {
    let attempt = 0
    const check = createUpdateChecker({
      currentVersion: '0.9.0',
      fetch: async () => {
        attempt += 1
        if (attempt === 1) throw new Error('ECONNRESET')
        return jsonResponse(JSON.stringify({ version: '0.9.0' }))
      },
    })
    const result = await check()
    expect(attempt).toBe(2)
    expect(result.source).toBe('cnb')
    expect(result.hasUpdate).toBe(false)
  })

  it('rejects oversized responses before parsing JSON', async () => {
    const oversized = 'x'.repeat(MAX_UPDATE_RESPONSE_BYTES + 16)
    const check = createUpdateChecker({
      currentVersion: '0.9.0',
      sources: [{ name: 'npmjs', url: 'https://registry.npmjs.org/dsh-anysearch-loop/latest' }],
      fetch: async () => jsonResponse(oversized),
    })
    await expect(check()).rejects.toMatchObject({ name: 'UpdateCheckError', code: 'invalid_response' })
  })

  it('caches successful results within TTL and coalesces concurrent calls', async () => {
    let clock = 10_000
    let fetches = 0
    const check = createUpdateChecker({
      currentVersion: '0.9.0',
      cacheTtlMs: 60_000,
      now: () => clock,
      fetch: async () => {
        fetches += 1
        await new Promise((resolve) => setTimeout(resolve, 15))
        return jsonResponse(JSON.stringify({ version: '0.9.1' }))
      },
    })
    const [first, second] = await Promise.all([check(), check()])
    expect(fetches).toBe(1)
    expect(first.latestVersion).toBe('0.9.1')
    expect(second.latestVersion).toBe('0.9.1')

    // Within TTL -> cache hit.
    clock += 30_000
    await check()
    expect(fetches).toBe(1)

    // After TTL -> fresh fetch.
    clock += 40_000
    await check()
    expect(fetches).toBe(2)
  })

  it('maps timeout errors to UpdateCheckError(timeout)', async () => {
    const check = createUpdateChecker({
      currentVersion: '0.9.0',
      sources: [{ name: 'npmjs', url: 'https://registry.npmjs.org/dsh-anysearch-loop/latest' }],
      fetch: async () => {
        const err = new Error('timed out')
        err.name = 'TimeoutError'
        throw err
      },
    })
    const caught = await check().catch((error: unknown) => error)
    expect(caught).toBeInstanceOf(UpdateCheckError)
    expect((caught as UpdateCheckError).code).toBe('timeout')
  })
})
