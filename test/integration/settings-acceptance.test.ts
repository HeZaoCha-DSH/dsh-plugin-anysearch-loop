/**
 * Integration: settings-page acceptance (QUALITY-001 / Phase 1).
 *
 * Drives the real settings pipeline without a DOM or a DSH host process:
 *
 *   `HTTP handler → PoolService → PoolStore (pool.json) → withPoolSettings →
 *    SwappableEngine rebuild`
 *
 * The suite pins the Phase-1 acceptance criteria that the settings page must
 * satisfy: the six attribution fields round-trip, `pool.json` v2 (and v1
 * compatibility) is used, a save applies on the next search without a restart,
 * a stale save is a conflict, key-before-save is refused, keys are write-only,
 * and a corrupt/future document never replaces the last good snapshot.
 *
 * It never loads the native addon and never contacts a real endpoint.
 */

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Engine, QuotaSnapshot, SearchResult } from '../../src/engine.js'
import { SwappableEngine } from '../../src/engine-holder.js'
import { withPoolSettings } from '../../src/index.js'
import { createPoolHandler, type PoolApiDeps } from '../../src/pool-api.js'
import type { PoolDocument, PoolEndpoint } from '../../src/pool-schema.js'
import { PoolService, type PoolComposition } from '../../src/pool-service.js'
import { PoolStore } from '../../src/pool-store.js'
import { resolvedConfigFixture } from '../fixtures/config.js'

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

/** Composition fallback: one endpoint inherited by an empty pool. */
const COMPOSITION: PoolComposition = {
  strategy: 'round-robin',
  endpoints: [
    {
      id: 'composition',
      apiKeyEnv: 'COMPOSITION_KEY',
      baseURL: 'https://api.anysearch.com',
      account: 'composition',
      dailyQuota: 100,
      priority: 0,
      enabled: true,
    },
  ],
}

/** One fully attributed pool row (the six acceptance fields). */
const FULL_ROW: PoolEndpoint = {
  id: 'key-a',
  apiKeyEnv: 'ANYSEARCH_KEY_A',
  account: 'acct-a',
  baseURL: 'https://a.example.com',
  dailyQuota: 500,
  priority: 10,
  label: '主邮箱',
  // `enabled: true` is the default and is normalized away; only `false` persists.
}

/** A second row used for ordering/enabled round-trips. */
const SECOND_ROW: PoolEndpoint = {
  id: 'key-b',
  apiKeyEnv: 'ANYSEARCH_KEY_B',
  account: 'acct-b',
  priority: 20,
}

interface AcceptDeps extends PoolApiDeps {
  writes: Array<[string, string]>
  removes: string[]
  warnings: string[]
  configured: Set<string>
}

interface Harness {
  file: string
  service: PoolService
  deps: AcceptDeps
}

/** Create a temp workspace, optionally seed the pool file, then build the service. */
function makeHarness(options: { seed?: (file: string) => void; now?: () => number } = {}): Harness {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-settings-acceptance-'))
  const file = join(workspace, 'pool.json')
  options.seed?.(file)
  const service = new PoolService({
    store: new PoolStore(file),
    composition: COMPOSITION,
    now: options.now,
    // Keep the default TTL: this suite drives refresh explicitly where needed.
  })
  const writes: Array<[string, string]> = []
  const removes: string[] = []
  const warnings: string[] = []
  const configured = new Set<string>()
  const deps: AcceptDeps = {
    service,
    describeReferences: async (names) =>
      names.map((name) => ({ name, configured: configured.has(name) })),
    validateWithCore: () => undefined,
    connection: () => undefined,
    writeSecret: async (reference, value) => {
      configured.add(reference)
      writes.push([reference, value])
    },
    removeSecret: async (reference) => {
      configured.delete(reference)
      removes.push(reference)
    },
    warn: (message) => warnings.push(message),
    writes,
    removes,
    warnings,
    configured,
  }
  return { file, service, deps }
}

/** Captured HTTP response for the fake request helper. */
interface Captured {
  status: number
  body: unknown
}

const LOCAL = { host: '127.0.0.1:54321', origin: 'http://127.0.0.1:54321' }

/** Minimal IncomingMessage stand-in (async-iterable body). */
function fakeRequest(options: {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
}): unknown {
  const payload = options.body === undefined ? [] : [Buffer.from(options.body, 'utf8')]
  return {
    url: options.url,
    method: options.method ?? 'GET',
    headers: options.headers ?? {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of payload) yield chunk
    },
  }
}

/** Invoke the real handler with a minimal ServerResponse stand-in. */
async function call(deps: PoolApiDeps, request: unknown): Promise<Captured> {
  const handler = createPoolHandler(deps)
  const captured: Captured = { status: 0, body: undefined }
  const response = {
    writeHead(status: number) {
      captured.status = status
    },
    end(body?: string) {
      captured.body = body === undefined ? undefined : (JSON.parse(body) as unknown)
    },
  }
  await handler(request as never, response as never)
  return captured
}

const POOL_URL = '/api/anysearch-loop/pool'
const KEY_URL = '/api/anysearch-loop/key'
const KEY_REMOVE_URL = '/api/anysearch-loop/key/remove'

/** GET the pool view. */
function getPool(): unknown {
  return fakeRequest({ url: POOL_URL, headers: LOCAL })
}

/** POST a pool document. */
function postPool(document: unknown): unknown {
  return fakeRequest({ url: POOL_URL, method: 'POST', headers: LOCAL, body: JSON.stringify(document) })
}

/** POST one credential write. */
function postKey(reference: string, value: string): unknown {
  return fakeRequest({
    url: KEY_URL,
    method: 'POST',
    headers: LOCAL,
    body: JSON.stringify({ ref: reference, value }),
  })
}

/** POST one credential removal. */
function postKeyRemove(reference: string): unknown {
  return fakeRequest({
    url: KEY_REMOVE_URL,
    method: 'POST',
    headers: LOCAL,
    body: JSON.stringify({ ref: reference }),
  })
}

/** Read the on-disk document as parsed JSON. */
function onDisk(file: string): PoolDocument {
  return JSON.parse(readFileSync(file, 'utf8')) as PoolDocument
}

/** Document body sent by the page (revision comes from the last GET). */
function documentBody(revision: number, endpoints: PoolEndpoint[], strategy: PoolDocument['strategy'] = 'least-used'): unknown {
  return { version: 2, revision, strategy, endpoints }
}

/** Search result shape used by the fake engines. */
function fakeEngine(endpointId: string): Engine {
  const result: SearchResult = {
    endpointId,
    results: [],
    metadata: { totalResults: 0, searchTimeMs: 0 },
    quota: {
      account: endpointId,
      limit: 1,
      used: 0,
      estimatedRemaining: 1,
      confidence: 'estimated',
      resetAt: '2026-11-08T00:00:00Z',
    },
  }
  return {
    async search() {
      return result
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
    async flush() {},
    async shutdown() {},
  } as unknown as Engine
}

describe('settings acceptance: pool document round-trip', () => {
  it('starts from an empty v2 view over the composition fallback', async () => {
    const h = makeHarness()
    const result = await call(h.deps, getPool())
    expect(result.status).toBe(200)
    const view = result.body as { version: number; revision: number; endpoints: unknown[]; limits: { maxEndpoints: number } }
    expect(view.version).toBe(2)
    expect(view.revision).toBe(0)
    expect(view.endpoints).toEqual([])
    expect(view.limits.maxEndpoints).toBe(32)
    // No file is created merely by reading.
    expect(existsSync(h.file)).toBe(false)
  })

  it('persists the six attribution fields as a v2 document and returns them', async () => {
    const h = makeHarness()
    const saved = await call(h.deps, postPool(documentBody(0, [FULL_ROW])))
    expect(saved.status).toBe(200)
    const view = saved.body as { version: number; revision: number; strategy: string; endpoints: PoolEndpoint[] }
    expect(view.version).toBe(2)
    expect(view.revision).toBe(1)
    expect(view.strategy).toBe('least-used')
    expect(view.endpoints[0]).toMatchObject(FULL_ROW)
    // The default is enabled; only `false` is persisted.
    expect(view.endpoints[0]?.enabled ?? true).toBe(true)

    const disk = onDisk(h.file)
    expect(disk.version).toBe(2)
    expect(disk.revision).toBe(1)
    expect(disk.endpoints[0]).toMatchObject(FULL_ROW)

    const reread = await call(h.deps, getPool())
    expect((reread.body as { endpoints: PoolEndpoint[] }).endpoints[0]).toMatchObject(FULL_ROW)
  })

  it('rejects an unsafe baseURL with a field path and writes nothing', async () => {
    const h = makeHarness()
    const result = await call(
      h.deps,
      postPool(documentBody(0, [{ ...FULL_ROW, baseURL: 'http://user:pass@a.example.com' }])),
    )
    expect(result.status).toBe(400)
    const fields = (result.body as { fields: Array<{ path: string }> }).fields
    expect(fields.map((field) => field.path)).toContain('endpoints[0].baseURL')
    expect(existsSync(h.file)).toBe(false)
  })

  it('rejects an out-of-range priority and a whitespace account with field paths', async () => {
    const h = makeHarness()
    const result = await call(
      h.deps,
      postPool(
        documentBody(0, [
          { ...FULL_ROW, priority: 101 },
          { ...SECOND_ROW, account: 'bad account' },
        ]),
      ),
    )
    expect(result.status).toBe(400)
    const paths = (result.body as { fields: Array<{ path: string }> }).fields.map((field) => field.path)
    expect(paths).toContain('endpoints[0].priority')
    expect(paths).toContain('endpoints[1].account')
    expect(existsSync(h.file)).toBe(false)
  })

  it('keeps disabled endpoints configured but out of the effective selection', async () => {
    const h = makeHarness()
    await call(h.deps, postPool(documentBody(0, [{ ...FULL_ROW, enabled: false }, SECOND_ROW])))
    const view = (await call(h.deps, getPool())).body as { endpoints: PoolEndpoint[] }
    expect(view.endpoints[0]?.enabled).toBe(false)

    const resolved = resolvedConfigFixture()
    const effective = withPoolSettings(h.service.view(), resolved)
    const byId = new Map(effective.endpoints.map((endpoint) => [endpoint.id, endpoint]))
    expect(byId.get('key-a')?.enabled).toBe(false)
    expect(byId.get('key-b')?.enabled).toBe(true)
  })
})

describe('settings acceptance: credential lifecycle', () => {
  it('refuses to store a key before its endpoint is saved', async () => {
    const h = makeHarness()
    const rejected = await call(h.deps, postKey('ANYSEARCH_KEY_A', 'unit-test-key-value'))
    expect(rejected.status).toBe(400)
    const fields = (rejected.body as { fields: Array<{ path: string; message: string }> }).fields
    expect(fields.map((field) => field.path)).toContain('ref')
    expect(fields.some((field) => field.message.includes('add the endpoint first'))).toBe(true)
    expect(h.deps.writes).toEqual([])
    expect(existsSync(h.file)).toBe(false)
  })

  it('stores a key write-only and never echoes it back', async () => {
    const h = makeHarness()
    await call(h.deps, postPool(documentBody(0, [FULL_ROW])))
    const value = 'unit-test-key-value'
    const saved = await call(h.deps, postKey('ANYSEARCH_KEY_A', value))
    expect(saved.status).toBe(200)
    expect(h.deps.writes).toEqual([['ANYSEARCH_KEY_A', value]])
    // The response carries the pool view, never the stored value.
    expect(JSON.stringify(saved.body)).not.toContain(value)
    // The pool document carries references only.
    expect(readFileSync(h.file, 'utf8')).not.toContain(value)

    const view = (await call(h.deps, getPool())).body as { refs: Array<{ name: string; configured: boolean }> }
    const ref = view.refs.find((entry) => entry.name === 'ANYSEARCH_KEY_A')
    expect(ref?.configured).toBe(true)
    // No key material anywhere in the response.
    expect(JSON.stringify(view)).not.toContain(value)
  })

  it('removes a stored key and reports the reference as unconfigured', async () => {
    const h = makeHarness()
    await call(h.deps, postPool(documentBody(0, [FULL_ROW])))
    await call(h.deps, postKey('ANYSEARCH_KEY_A', 'unit-test-key-value'))
    const removed = await call(h.deps, postKeyRemove('ANYSEARCH_KEY_A'))
    expect(removed.status).toBe(200)
    expect(h.deps.removes).toEqual(['ANYSEARCH_KEY_A'])
    const view = (await call(h.deps, getPool())).body as { refs: Array<{ name: string; configured: boolean }> }
    expect(view.refs.find((entry) => entry.name === 'ANYSEARCH_KEY_A')?.configured).toBe(false)
  })
})

describe('settings acceptance: concurrency and compatibility', () => {
  it('rejects a stale revision with 409 and keeps the winning document', async () => {
    const h = makeHarness()
    const first = await call(h.deps, postPool(documentBody(0, [FULL_ROW])))
    expect(first.status).toBe(200)
    expect((first.body as { revision: number }).revision).toBe(1)

    const stale = await call(h.deps, postPool(documentBody(0, [SECOND_ROW])))
    expect(stale.status).toBe(409)
    expect((stale.body as { revision: number }).revision).toBe(1)
    expect(onDisk(h.file).endpoints[0]?.id).toBe('key-a')
  })

  it('reads a legacy v1 document, normalizes it to v2 and upgrades it on save', async () => {
    const legacy = {
      revision: 3,
      strategy: 'latency',
      endpoints: [{ id: 'legacy', apiKeyEnv: 'LEGACY_KEY' }],
    }
    const h = makeHarness({ seed: (file) => writeFileSync(file, JSON.stringify(legacy), 'utf8') })
    const view = (await call(h.deps, getPool())).body as { version: number; revision: number; endpoints: PoolEndpoint[] }
    expect(view.version).toBe(2)
    expect(view.revision).toBe(3)
    expect(view.endpoints[0]?.id).toBe('legacy')

    const saved = await call(h.deps, postPool(documentBody(3, [FULL_ROW])))
    expect(saved.status).toBe(200)
    expect(onDisk(h.file).version).toBe(2)
    expect(onDisk(h.file).revision).toBe(4)
  })

  it('keeps the last good snapshot when an external write is corrupt or future-versioned', async () => {
    const h = makeHarness()
    await call(h.deps, postPool(documentBody(0, [FULL_ROW])))
    const good = onDisk(h.file)

    writeFileSync(h.file, JSON.stringify({ version: 3, revision: 9, strategy: 'round-robin', endpoints: [] }), 'utf8')
    await h.service.refresh(0)
    const view = (await call(h.deps, getPool())).body as {
      endpoints: PoolEndpoint[]
      warnings: string[]
    }
    expect(view.endpoints[0]).toMatchObject(FULL_ROW)
    expect(view.warnings.some((warning) => warning.includes('last good snapshot'))).toBe(true)
    expect(h.service.document()).toMatchObject({ revision: good.revision })

    writeFileSync(h.file, '{not json', 'utf8')
    await h.service.refresh(0)
    expect((await call(h.deps, getPool())).body as { endpoints: PoolEndpoint[] }).toMatchObject({
      endpoints: [FULL_ROW],
    })
  })

  it('serves the saved document to a fresh service instance after a restart', async () => {
    const h = makeHarness()
    await call(h.deps, postPool(documentBody(0, [FULL_ROW])))

    const restarted = new PoolService({ store: new PoolStore(h.file), composition: COMPOSITION })
    const resolution = restarted.resolve()
    expect(resolution.source).toBe('pool')
    expect(resolution.revision).toBe(1)
    expect(resolution.endpoints[0]).toMatchObject(FULL_ROW)
  })
})

describe('settings acceptance: effective configuration', () => {
  it('projects baseURL, priority, account, quota and enabled into the resolved config', async () => {
    const h = makeHarness()
    await call(h.deps, postPool(documentBody(0, [FULL_ROW])))
    const resolved = resolvedConfigFixture()
    const effective = withPoolSettings(h.service.view(), resolved)

    const endpoint = effective.endpoints[0]
    expect(endpoint).toMatchObject({
      id: 'key-a',
      apiKeyEnv: 'ANYSEARCH_KEY_A',
      account: 'acct-a',
      baseURL: 'https://a.example.com',
      dailyQuota: 500,
      priority: 10,
      enabled: true,
    })
    // Composition-owned budgets must survive the overlay.
    expect(effective.pool.strategy).toBe('least-used')
    expect(effective.pool.maxAttempts).toBe(resolved.pool.maxAttempts)
    expect(effective.http).toEqual(resolved.http)
  })

  it('applies a save on the next search through a single engine rebuild', async () => {
    const h = makeHarness()
    let builds = 0
    const holder = new SwappableEngine({
      initial: fakeEngine('composition'),
      refresh: () => h.service.refresh(),
      signature: () => h.service.signature(),
      build: async () => {
        builds += 1
        return fakeEngine('pool')
      },
    })
    const op = (): Promise<SearchResult> =>
      holder.search({ query: 'acceptance' }, { requestId: 'req-1', signal: new AbortController().signal })

    expect((await op()).endpointId).toBe('composition')
    expect(builds).toBe(0)

    const saved = await call(h.deps, postPool(documentBody(0, [FULL_ROW])))
    expect(saved.status).toBe(200)

    expect((await op()).endpointId).toBe('pool')
    expect(builds).toBe(1)
    // No rebuild per request: the new signature is stable.
    expect((await op()).endpointId).toBe('pool')
    expect(builds).toBe(1)
    await holder.shutdown()
  })
})

describe('settings acceptance: strategy-only documents (S2)', () => {
  it('keeps the composition endpoints and overrides only the strategy', async () => {
    const h = makeHarness()
    const before = (await call(h.deps, getPool())).body as { strategyOnly: boolean }
    expect(before.strategyOnly).toBe(false)

    const saved = await call(h.deps, postPool(documentBody(0, [], 'latency')))
    expect(saved.status).toBe(200)
    const view = saved.body as { strategyOnly: boolean; strategy: string; endpoints: unknown[]; revision: number }
    expect(view.strategyOnly).toBe(true)
    expect(view.strategy).toBe('latency')
    expect(view.endpoints).toEqual([])
    expect(view.revision).toBe(1)

    // The effective configuration keeps the composition rows but takes the strategy.
    const resolved = resolvedConfigFixture()
    const effective = withPoolSettings(h.service.view(), resolved)
    expect(effective.pool.strategy).toBe('latency')
    // Strategy-only: the composition rows are untouched, only the strategy moves.
    expect(effective.endpoints.map((endpoint) => endpoint.id)).toEqual(
      resolved.endpoints.map((endpoint) => endpoint.id),
    )

    // Restart: the strategy-only document is still the winning source.
    const restarted = new PoolService({ store: new PoolStore(h.file), composition: COMPOSITION })
    const resolution = restarted.resolve()
    expect(resolution.source).toBe('pool')
    expect(resolution.strategy).toBe('latency')
    expect(resolution.endpoints).toEqual(COMPOSITION.endpoints)
    expect(restarted.view()).toEqual({ strategy: 'latency', endpoints: [] })
    expect(restarted.strategyOnly()).toBe(true)
  })

  it('returns to the composition fallback when the document file disappears', async () => {
    const h = makeHarness()
    await call(h.deps, postPool(documentBody(0, [], 'least-used')))
    expect(h.service.strategyOnly()).toBe(true)

    rmSync(h.file)
    await h.service.refresh(0)
    expect(h.service.resolve().source).toBe('composition')
    expect(h.service.strategyOnly()).toBe(false)
  })
})

describe('settings acceptance: cross-process lock (S1)', () => {
  it('lets exactly one of two concurrent same-revision saves win', async () => {
    const h = makeHarness()
    // A second service/store pair over the same file: the equivalent of a CLI
    // writer racing the page (both read revision 0 before saving).
    const secondStore = new PoolStore(h.file)
    const secondService = new PoolService({ store: secondStore, composition: COMPOSITION })
    const secondDeps: PoolApiDeps = {
      ...h.deps,
      service: secondService,
      describeReferences: async (names) => names.map((name) => ({ name, configured: false })),
    }

    const [first, second] = await Promise.all([
      call(h.deps, postPool(documentBody(0, [FULL_ROW]))),
      call(secondDeps, postPool(documentBody(0, [SECOND_ROW]))),
    ])
    const statuses = [first.status, second.status].sort((left, right) => left - right)
    expect(statuses).toEqual([200, 409])
    const conflict = first.status === 409 ? first.body : second.body
    expect((conflict as { revision: number }).revision).toBe(1)
    // The document on disk is one coherent winner, not a mix.
    const disk = onDisk(h.file)
    expect(disk.revision).toBe(1)
    expect(disk.endpoints).toHaveLength(1)
    expect(['key-a', 'key-b']).toContain(disk.endpoints[0]?.id)
    expect(existsSync(`${h.file}.lock`)).toBe(false)
  })
})

describe('settings acceptance: recovery probe route (S4)', () => {
  it('probes the requested endpoint through the injected callback', async () => {
    const h = makeHarness()
    await call(h.deps, postPool(documentBody(0, [FULL_ROW])))
    // The probe route refuses to test an endpoint without a configured key.
    h.deps.describeReferences = async (names) => names.map((name) => ({ name, configured: true }))
    const probed: Array<string | undefined> = []
    h.deps.probe = async (request) => {
      probed.push(request.endpointId)
      const snapshot: QuotaSnapshot = {
        generatedAt: '2026-11-07T00:00:00Z',
        day: '2026-11-07',
        resetAt: '2026-11-08T00:00:00Z',
        accounts: [],
        endpoints: [],
        summary: {
          accounts: 0,
          endpoints: 0,
          totalLimit: 0,
          totalUsed: 0,
          totalEstimatedRemaining: 0,
          exhaustedAccounts: 0,
          healthyEndpoints: 0,
        },
        probe: [{ endpointId: request.endpointId ?? 'key-a', recovered: true, consumedQuota: true, message: 'recovered' }],
      }
      return snapshot
    }
    const result = await call(
      h.deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ endpointId: 'key-a' }),
      }),
    )
    expect(result.status).toBe(200)
    expect(probed).toEqual(['key-a'])
    expect((result.body as { ok: boolean }).ok).toBe(true)
  })

  it('answers 501 when no live engine probe is wired', async () => {
    const h = makeHarness()
    const result = await call(
      h.deps,
      fakeRequest({ url: '/api/anysearch-loop/probe', method: 'POST', headers: LOCAL, body: '{}' }),
    )
    expect(result.status).toBe(501)
  })
})
