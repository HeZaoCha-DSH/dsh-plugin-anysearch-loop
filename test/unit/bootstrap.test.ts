/**
 * Unit: bootstrap composition root (ARCH-3).
 *
 * Exercises the real `apply()` wiring with a stubbed native addon: key pool,
 * engine holder, telemetry persister, HTTP route and lifecycle effects are all
 * assembled the production way, then torn down. This is the coverage bridge for
 * the functions that live inside the composition root; the native addon itself
 * is covered by the integration suites.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../../src/bootstrap.js'
import AnySearchPoolSettings from '../../src/settings.js'
import { createContractHarness, type ContractHarness } from '../support/cordis.js'
import { rawConfigFixture } from '../fixtures/config.js'

/** Lifecycle counters recorded by the stubbed native addon. */
const nativeSpy = vi.hoisted(() => ({ created: 0, flushes: 0, shuts: 0 }))

/** Stub the native loader so the composition root can run in a plain Node test. */
vi.mock('../../src/native.js', () => {
  const makeEngine = (): unknown => {
    nativeSpy.created += 1
    return {
      endpointCount: 1,
      async search() {
        return {
          endpointId: 'stub-endpoint',
          results: [],
          metadata: { totalResults: 0, searchTimeMs: 0 },
          quota: {
            account: 'stub-endpoint',
            limit: 1,
            used: 0,
            estimatedRemaining: 1,
            confidence: 'estimated',
            resetAt: '2026-11-08T00:00:00Z',
          },
        }
      },
      async extract() {
        throw new Error('unused')
      },
      async listDomains() {
        throw new Error('unused')
      },
      async getSubDomains() {
        throw new Error('unused')
      },
      async batchSearch() {
        throw new Error('unused')
      },
      async quotaSnapshot() {
        throw new Error('unused')
      },
      cancel() {},
      async flush() {
        nativeSpy.flushes += 1
      },
      async shutdown() {
        nativeSpy.shuts += 1
      },
    }
  }
  return { createNativeEngine: makeEngine, loadNativeEngine: makeEngine }
})

/** One registration captured by the fake web-server service. */
interface CapturedRoute {
  kind: string
  path: string
  handler: (request: unknown, response: unknown) => unknown
}

/** Minimal `webServer` seam so the pool route registers and can be invoked. */
class FakeWebServer extends Service {
  readonly routes: CapturedRoute[] = []

  constructor(ctx: Context) {
    super(ctx, 'webServer')
  }

  register(route: CapturedRoute): () => void {
    this.routes.push(route)
    return () => {
      const index = this.routes.indexOf(route)
      if (index >= 0) this.routes.splice(index, 1)
    }
  }
}

let harness: ContractHarness | undefined
let workspace: string | undefined

/** DSH 0.3 credential verifier, published as its own nested service. */
class FakeAuthentication extends Service {
  constructor(ctx: Context) {
    super(ctx, 'connection.authentication')
  }

  authenticate(request: { headers: Record<string, string> }): { peer: object } | { rejection: 401 } {
    return request.headers['cookie'] === 'session=ok' ? { peer: {} } : { rejection: 401 }
  }
}

/**
 * DSH 0.3 `connection` shape: `admit()` reaches `connection.authentication`
 * through the caller's context, which Cordis only allows when the caller
 * injected that service too.
 */
class FakeConnection extends Service {
  static inject = ['connection.authentication']
  readonly authentication: FakeAuthentication

  constructor(ctx: Context) {
    super(ctx, 'connection')
    // Same as dsh-client-connection 0.3: the nested service is kept as a field.
    this.authentication = (ctx as unknown as { 'connection.authentication': FakeAuthentication })['connection.authentication']
  }

  admit(request: { headers: Record<string, string> }): { peer: object } | { rejection: 401 } {
    return this.authentication.authenticate(request)
  }
}

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
  vi.clearAllMocks()
})

/** Invoke one captured HTTP route with a fake request/response pair. */
async function callRoute(
  route: CapturedRoute,
  options: { url?: string; method?: string; body?: string; cookie?: string },
): Promise<{ status: number; body: unknown }> {
  const payload = options.body === undefined ? [] : [Buffer.from(options.body, 'utf8')]
  const request = {
    url: options.url ?? route.path + '/pool',
    method: options.method ?? 'GET',
    headers: {
      host: '127.0.0.1:50000',
      origin: 'http://127.0.0.1:50000',
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    },
    async *[Symbol.asyncIterator]() {
      for (const chunk of payload) yield chunk
    },
  }
  const captured: { status: number; body: unknown } = { status: 0, body: undefined }
  const response = {
    writeHead(status: number) {
      captured.status = status
    },
    end(body?: string) {
      captured.body = body === undefined ? undefined : (JSON.parse(body) as unknown)
    },
  }
  await route.handler(request, response)
  return captured
}

describe('bootstrap apply', () => {
  it('admits settings requests through a DSH 0.3 connection with nested authentication', async () => {
    workspace = mkdtempSync(join(tmpdir(), 'anysearch-bootstrap-'))
    harness = await createContractHarness({ registerWebTools: false })
    await harness.ctx.plugin(FakeWebServer)
    await harness.ctx.plugin(FakeAuthentication)
    await harness.ctx.plugin(FakeConnection)
    const webServer = (harness.ctx as unknown as { webServer: FakeWebServer }).webServer

    apply(
      harness.ctx,
      rawConfigFixture({
        state: { file: join(workspace, 'quota-state.json') },
        quota: { persist: false },
        recovery: { mode: 'off' },
      }),
    )
    await vi.waitFor(() => expect(webServer.routes.some((entry) => entry.path === '/api/anysearch-loop')).toBe(true))
    const route = webServer.routes.find((entry) => entry.path === '/api/anysearch-loop')
    expect(route).toBeDefined()
    if (route === undefined) return

    // Before the fix every request failed closed with 503 (admission threw).
    expect((await callRoute(route, { cookie: 'session=ok' })).status).toBe(200)
    // The host's verdict still applies: no session, no pool.
    expect((await callRoute(route, {})).status).toBe(401)
  })
  it('wires the pool, engine, tools, providers and HTTP route, then disposes cleanly', async () => {
    workspace = mkdtempSync(join(tmpdir(), 'anysearch-bootstrap-'))
    harness = await createContractHarness({ registerWebTools: true })
    // The settings entry is mounted before apply to exercise the legacy source.
    await harness.loadPlugin(AnySearchPoolSettings, {
      strategy: 'latency',
      endpoints: [{ id: 'settings-key', apiKeyEnv: 'SETTINGS_KEY' }],
    })
    await harness.ctx.plugin(FakeWebServer)
    const webServer = (harness.ctx as unknown as { webServer: FakeWebServer }).webServer

    const stateFile = join(workspace, 'quota-state.json')
    apply(
      harness.ctx,
      rawConfigFixture({
        state: { file: stateFile },
        quota: { persist: false },
        recovery: { mode: 'off' },
      }),
    )

    // Tools and providers are registered on the real seams.
    expect(harness.toolNames()).toEqual(
      expect.arrayContaining([
        'anysearch_search',
        'anysearch_batch_search',
        'anysearch_capabilities',
        'anysearch_quota',
      ]),
    )
    // The stubbed engine answers through the real provider mapping.
    const search = await harness.web.search({ query: 'bootstrap' })
    expect(search.sources).toEqual([])
    // The pool route is registered on the webServer seam under its prefix.
    const route = webServer.routes.find((entry) => entry.path === '/api/anysearch-loop')
    expect(route).toBeDefined()

    if (route === undefined) return

    const empty = await callRoute(route, {})
    expect(empty.status).toBe(200)
    expect((empty.body as { revision: number }).revision).toBe(0)

    // Saving through the route exercises validateWithCore (throwaway probe) and
    // the real PoolService.save path.
    const saved = await callRoute(route, {
      method: 'POST',
      body: JSON.stringify({
        version: 2,
        revision: 0,
        strategy: 'round-robin',
        endpoints: [{ id: 'key-1', apiKeyEnv: 'ANYSEARCH_KEY_1', priority: 1 }],
      }),
    })
    expect(saved.status).toBe(200)
    expect((saved.body as { endpoints: Array<{ id: string }> }).endpoints[0]?.id).toBe('key-1')

    const engineAddress = nativeSpy.created
    expect(engineAddress).toBeGreaterThanOrEqual(1)

    await harness.dispose()
    harness = undefined
    // The lifecycle effect flushed state (and telemetry) and shut the engine down.
    expect(nativeSpy.flushes).toBeGreaterThan(0)
    expect(nativeSpy.shuts).toBeGreaterThan(0)
  })

  it('fails loud on an invalid configuration before touching the native addon', async () => {
    workspace = mkdtempSync(join(tmpdir(), 'anysearch-bootstrap-'))
    harness = await createContractHarness({ registerWebTools: false })
    const before = nativeSpy.created
    expect(() =>
      apply(harness?.ctx as Context, {
        pool: { requestTimeoutMs: 20_000, operationBudgetMs: 20_000 },
      }),
    ).toThrow(/operationBudgetMs/u)
    expect(nativeSpy.created).toBe(before)
  })
})
