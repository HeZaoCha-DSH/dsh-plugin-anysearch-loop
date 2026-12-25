/**
 * Unit: the settings page HTTP surface.
 *
 * The routes sit on a prefix that outranks the kernel /api, so these tests pin
 * both directions: an admitted caller gets the pool, and an un-admitted one gets
 * the same rejection the app itself would give.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createPoolHandler,
  rejectionFor,
  REQUEST_ID_PATTERN,
  resolveRequestId,
  statusForProbeErrorCode,
  type PoolApiDeps,
} from '../../src/pool-api.js'
import { UpdateCheckError } from '../../src/update-check.js'
import { AnySearchError, type AnySearchErrorCode, type QuotaSnapshot } from '../../src/engine.js'
import { POOL_DOCUMENT_VERSION, type PoolEndpointStatus, type PoolFieldError } from '../../src/pool-schema.js'
import { PoolService } from '../../src/pool-service.js'
import { PoolStore } from '../../src/pool-store.js'

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

interface Captured {
  status: number
  /** Response headers keyed by lower-case name, as Node would emit them. */
  headers: Record<string, string>
  body: unknown
}

function fakeRequest(options: {
  url: string
  method?: string
  headers?: Record<string, string | string[] | undefined>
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

async function invoke(
  handler: ReturnType<typeof createPoolHandler>,
  request: unknown,
): Promise<Captured> {
  const captured: Captured = { status: 0, headers: {}, body: undefined }
  const recordHeaders = (headers?: Record<string, string | number | string[] | undefined>): void => {
    if (headers === undefined) return
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined) continue
      captured.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value)
    }
  }
  const response = {
    writeHead(status: number, headers?: Record<string, string | number | string[] | undefined>) {
      captured.status = status
      recordHeaders(headers)
    },
    setHeader(name: string, value: string | number | string[]) {
      recordHeaders({ [name]: value })
    },
    end(body?: string) {
      captured.body = body === undefined ? undefined : JSON.parse(body)
    },
  }
  await handler(request as never, response as never)
  return captured
}

async function call(deps: PoolApiDeps, request: unknown): Promise<Captured> {
  return invoke(createPoolHandler(deps), request)
}

function makeDeps(store: PoolStore): PoolApiDeps {
  return {
    service: new PoolService({
      store,
      composition: { strategy: 'round-robin', endpoints: [] },
      // Tests must observe the file immediately, not after the production TTL.
      refreshIntervalMs: 0,
    }),
    describeReferences: async (names) => names.map((name) => ({ name, configured: name !== 'MISSING' })),
    validateWithCore: async () => undefined,
    connection: () => undefined,
  }
}

function store(): PoolStore {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-api-'))
  return new PoolStore(join(workspace, 'pool.json'))
}

const LOCAL = { host: '127.0.0.1:54285', origin: 'http://127.0.0.1:54285' }

/** Shape of a generated correlation id: a lower-case hyphenated UUID. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** Read the response's `x-request-id` and verify it is a safe opaque token. */
function responseRequestId(result: Captured): string {
  const value = result.headers['x-request-id']
  if (value === undefined) throw new Error('response is missing the x-request-id header')
  expect(value).toMatch(REQUEST_ID_PATTERN)
  return value
}

/** Minimal authoritative snapshot the probe route returns. */
function quotaSnapshot(endpointId = 'k1'): QuotaSnapshot {
  return {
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
    probe: [{ endpointId, recovered: true, consumedQuota: true, message: 'recovered' }],
  }
}

/** Minimal snapshot carrying one endpoint row for the `status` mapping. */
function statusSnapshot(
  endpoint: Partial<QuotaSnapshot['endpoints'][number]> = {},
): QuotaSnapshot {
  return {
    generatedAt: '2026-11-07T00:00:00Z',
    day: '2026-11-07',
    resetAt: '2026-11-08T00:00:00Z',
    accounts: [],
    endpoints: [
      {
        id: 'k1',
        host: 'api.anysearch.com',
        account: 'acct-1',
        auth: 'credential',
        enabled: true,
        priority: 0,
        health: 'healthy',
        consecutiveFailures: 0,
        ...endpoint,
      },
    ],
    summary: {
      accounts: 0,
      endpoints: 1,
      totalLimit: 0,
      totalUsed: 0,
      totalEstimatedRemaining: 0,
      exhaustedAccounts: 0,
      healthyEndpoints: 1,
    },
  }
}

describe('pool API', () => {
  it('returns the pool with reference states and limits', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'latency',
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'k2', apiKeyEnv: 'MISSING' },
      ],
    })
    const result = await call(makeDeps(pool), fakeRequest({ url: '/api/anysearch-loop/pool', headers: LOCAL }))
    expect(result.status).toBe(200)
    const view = result.body as {
      strategy: string
      refs: Array<{ name: string; configured: boolean }>
      limits: { maxEndpoints: number }
    }
    expect(view.strategy).toBe('latency')
    expect(view.limits.maxEndpoints).toBe(32)
    const states = new Map(view.refs.map((ref) => [ref.name, ref.configured]))
    expect(states.get('ANYSEARCH_KEY_1')).toBe(true)
    expect(states.get('MISSING')).toBe(false)
    expect((result.body as { strategyOnly: boolean }).strategyOnly).toBe(false)
  })

  it('marks a strategy-only document in the view', async () => {
    const pool = store()
    pool.write({ version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'latency', endpoints: [] })
    const result = await call(makeDeps(pool), fakeRequest({ url: '/api/anysearch-loop/pool', headers: LOCAL }))
    expect(result.status).toBe(200)
    const view = result.body as { strategy: string; endpoints: unknown[]; strategyOnly: boolean; revision: number }
    expect(view.strategyOnly).toBe(true)
    expect(view.strategy).toBe('latency')
    expect(view.revision).toBe(1)
    expect(view.endpoints).toEqual([])
  })

  it('saves a valid document and returns the new revision', async () => {
    const pool = store()
    const body = JSON.stringify({ revision: 0, strategy: 'least-used', endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }] })
    const result = await call(
      makeDeps(pool),
      fakeRequest({ url: '/api/anysearch-loop/pool', method: 'POST', headers: LOCAL, body }),
    )
    expect(result.status).toBe(200)
    expect((result.body as { revision: number }).revision).toBe(1)
    expect(pool.read().endpoints).toHaveLength(1)
  })

  it('rejects an invalid document with field paths and writes nothing', async () => {
    const pool = store()
    const body = JSON.stringify({
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: '', apiKeyEnv: 'bad-ref' }],
    })
    const result = await call(
      makeDeps(pool),
      fakeRequest({ url: '/api/anysearch-loop/pool', method: 'POST', headers: LOCAL, body }),
    )
    expect(result.status).toBe(400)
    const invalidId = responseRequestId(result)
    expect(invalidId).toMatch(UUID_PATTERN)
    expect(result.body).toMatchObject({ error: 'invalid', requestId: invalidId })
    const fields = (result.body as { fields: Array<{ path: string }> }).fields.map((field) => field.path)
    expect(fields).toContain('endpoints[0].id')
    expect(fields).toContain('endpoints[0].apiKeyEnv')
    expect(pool.read().endpoints).toHaveLength(0)
  })

  it('rejects a stale revision with 409', async () => {
    const pool = store()
    pool.write({ version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }] })
    const body = JSON.stringify({ revision: 99, strategy: 'round-robin', endpoints: [] })
    const result = await call(
      makeDeps(pool),
      fakeRequest({ url: '/api/anysearch-loop/pool', method: 'POST', headers: LOCAL, body }),
    )
    expect(result.status).toBe(409)
    const id = responseRequestId(result)
    expect(id).toMatch(UUID_PATTERN)
    expect(result.body).toMatchObject({ error: 'conflict', requestId: id })
  })

  it('surfaces the authoritative core rejection', async () => {
    const pool = store()
    const deps = makeDeps(pool)
    deps.validateWithCore = async () => 'config.endpoints[0].baseURL: must be an absolute HTTP(S) URL'
    const body = JSON.stringify({ revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }] })
    const result = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/pool', method: 'POST', headers: LOCAL, body }),
    )
    expect(result.status).toBe(400)
    expect(JSON.stringify(result.body)).toContain('baseURL')
    expect(pool.read().endpoints).toHaveLength(0)
  })

  it('refuses a non-loopback host and a cross-site request', () => {
    const url = '/api/anysearch-loop/pool'
    expect(rejectionFor(fakeRequest({ url, headers: { host: 'evil.example:80' } }) as never, undefined)).toBe(403)
    expect(
      rejectionFor(
        fakeRequest({ url, headers: { host: '127.0.0.1:1', origin: 'https://evil.example' } }) as never,
        undefined,
      ),
    ).toBe(403)
    expect(
      rejectionFor(
        fakeRequest({ url, headers: { host: '127.0.0.1:1', 'sec-fetch-site': 'cross-site' } }) as never,
        undefined,
      ),
    ).toBe(403)
    expect(
      rejectionFor(
        fakeRequest({ url, headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:9999' } }) as never,
        undefined,
      ),
    ).toBe(403)
    expect(
      rejectionFor(
        fakeRequest({
          url,
          headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-site' },
        }) as never,
        undefined,
      ),
    ).toBe(403)
    expect(
      rejectionFor(
        fakeRequest({
          url,
          headers: { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'same-origin' },
        }) as never,
        undefined,
      ),
    ).toBeUndefined()
  })

  it('prefers the composition admission decision when mounted', () => {
    const url = '/api/anysearch-loop/pool'
    const deny = { admit: () => ({ rejection: 401 }) }
    expect(rejectionFor(fakeRequest({ url, headers: LOCAL }) as never, deny)).toBe(401)
    const allow = { admit: () => undefined }
    expect(rejectionFor(fakeRequest({ url, headers: { host: 'evil.example' } }) as never, allow)).toBeUndefined()
    const broken = {
      admit: () => {
        throw new Error('boom')
      },
    }
    expect(rejectionFor(fakeRequest({ url, headers: LOCAL }) as never, broken)).toBe(503)
  })

  it('rejects an oversized body and unparsable JSON', async () => {
    const pool = store()
    const huge = 'x'.repeat(70 * 1024)
    const tooLarge = await call(makeDeps(pool), fakeRequest({ url: '/api/anysearch-loop/pool', method: 'POST', headers: LOCAL, body: huge }))
    expect(tooLarge.status).toBe(413)
    const tooLargeId = responseRequestId(tooLarge)
    expect(tooLarge.body).toMatchObject({ error: 'too-large', requestId: tooLargeId })
    const broken = await call(makeDeps(pool), fakeRequest({ url: '/api/anysearch-loop/pool', method: 'POST', headers: LOCAL, body: '{not json' }))
    expect(broken.status).toBe(400)
    const brokenId = responseRequestId(broken)
    expect(broken.body).toMatchObject({ error: 'invalid', requestId: brokenId })
  })

  it('reports a storage failure without pretending the save worked', async () => {
    const pool = store()
    const deps = makeDeps(pool)
    const warnings: string[] = []
    deps.warn = (message) => warnings.push(message)
    deps.service.save = async () => {
      throw new Error('disk full')
    }
    const body = JSON.stringify({ revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }] })
    const result = await call(deps, fakeRequest({ url: '/api/anysearch-loop/pool', method: 'POST', headers: LOCAL, body }))
    expect(result.status).toBe(500)
    const id = responseRequestId(result)
    expect(id).toMatch(UUID_PATTERN)
    expect(result.body).toMatchObject({ error: 'write-failed', requestId: id })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('pool save failed')
    expect(warnings[0]).toContain(`requestId=${id}`)
  })

  it('stores a key through the write-only credential seam', async () => {
    const pool = store()
    pool.write({ version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }] })
    const writes: Array<[string, string]> = []
    const deps = makeDeps(pool)
    deps.writeSecret = async (reference, value) => {
      writes.push([reference, value])
    }
    const body = JSON.stringify({ ref: 'ANYSEARCH_KEY_1', value: 'unit-test-value' })
    const result = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/key', method: 'POST', headers: LOCAL, body }),
    )
    expect(result.status).toBe(200)
    expect(writes).toEqual([['ANYSEARCH_KEY_1', 'unit-test-value']])
    // The response must describe the pool, never echo the secret back.
    expect(JSON.stringify(result.body)).not.toContain('as_sk_live_value')
  })

  it('rejects a bad reference or a too-short value', async () => {
    const pool = store()
    pool.write({ version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }] })
    const deps = makeDeps(pool)
    deps.writeSecret = async () => undefined
    const badRef = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/key',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ ref: 'has-dash', value: 'as_sk_live_value' }),
      }),
    )
    expect(badRef.status).toBe(400)
    const shortValue = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/key',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ ref: 'ANYSEARCH_KEY_1', value: 'abc' }),
      }),
    )
    expect(shortValue.status).toBe(400)
  })

  it('refuses to write a reference the pool does not use', async () => {
    const pool = store()
    pool.write({ version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'KNOWN_REF' }] })
    const deps = makeDeps(pool)
    const written: string[] = []
    deps.writeSecret = async (reference) => {
      written.push(reference)
    }
    const body = JSON.stringify({ ref: 'FOREIGN_REF', value: 'unit-test-value' })
    const result = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/key', method: 'POST', headers: LOCAL, body }),
    )
    expect(result.status).toBe(400)
    expect(written).toEqual([])
  })

  it('answers 501 when the deployment cannot store credentials', async () => {
    const pool = store()
    pool.write({ version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }] })
    const body = JSON.stringify({ ref: 'ANYSEARCH_KEY_1', value: 'unit-test-value' })
    const result = await call(
      makeDeps(pool),
      fakeRequest({ url: '/api/anysearch-loop/key', method: 'POST', headers: LOCAL, body }),
    )
    expect(result.status).toBe(501)
  })

  it('reports a credential store failure without leaking the value', async () => {
    const pool = store()
    pool.write({ version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }] })
    const deps = makeDeps(pool)
    deps.writeSecret = async () => {
      throw new Error('keychain locked')
    }
    const body = JSON.stringify({ ref: 'ANYSEARCH_KEY_1', value: 'unit-test-value' })
    const result = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/key', method: 'POST', headers: LOCAL, body }),
    )
    expect(result.status).toBe(500)
    const failureId = responseRequestId(result)
    expect(failureId).toMatch(UUID_PATTERN)
    expect(result.body).toMatchObject({ error: 'write-failed', requestId: failureId })
    expect(JSON.stringify(result.body)).not.toContain('as_sk_live_value')
  })

  it('removes a stored key and needs a valid reference', async () => {
    const pool = store()
    pool.write({ version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }] })
    const removed: string[] = []
    const deps = makeDeps(pool)
    deps.removeSecret = async (reference) => {
      removed.push(reference)
    }
    const ok = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/key/remove',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ ref: 'ANYSEARCH_KEY_1' }),
      }),
    )
    expect(ok.status).toBe(200)
    expect(removed).toEqual(['ANYSEARCH_KEY_1'])
    const bad = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/key/remove',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ ref: 'nope-nope' }),
      }),
    )
    expect(bad.status).toBe(400)

    const foreign = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/key/remove',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ ref: 'DEEPSEEK_API_KEY' }),
      }),
    )
    expect(foreign.status).toBe(400)
    expect(removed).toEqual(['ANYSEARCH_KEY_1'])
  })

  it('redacts provider error messages in warn logs on credential write and remove failures', async () => {
    const pool = store()
    pool.write({ version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }] })
    const warnings: string[] = []
    const deps = makeDeps(pool)
    deps.warn = (message) => warnings.push(message)
    deps.writeSecret = async () => {
      throw new Error('rejected secret as_sk_must_never_surface_in_logs')
    }
    deps.removeSecret = async () => {
      throw new Error('failed removing as_sk_must_never_surface_in_logs')
    }
    const writeRes = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/key',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ ref: 'ANYSEARCH_KEY_1', value: 'as_sk_must_never_surface_in_logs' }),
      }),
    )
    expect(writeRes.status).toBe(500)
    const removeRes = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/key/remove',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ ref: 'ANYSEARCH_KEY_1' }),
      }),
    )
    expect(removeRes.status).toBe(500)
    expect(warnings).toHaveLength(2)
    expect(warnings.join('\n')).not.toContain('as_sk_must_never_surface_in_logs')
    const writeId = responseRequestId(writeRes)
    const removeId = responseRequestId(removeRes)
    expect(writeId).toMatch(UUID_PATTERN)
    expect(removeId).toMatch(UUID_PATTERN)
    expect(writeRes.body).toMatchObject({ error: 'write-failed', requestId: writeId })
    expect(removeRes.body).toMatchObject({ error: 'write-failed', requestId: removeId })
    expect(warnings[0]).toContain(`requestId=${writeId}`)
    expect(warnings[1]).toContain(`requestId=${removeId}`)
  })

  it('answers 501 when the deployment cannot remove credentials', async () => {
    const pool = store()
    const result = await call(
      makeDeps(pool),
      fakeRequest({
        url: '/api/anysearch-loop/key/remove',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ ref: 'ANYSEARCH_KEY_1' }),
      }),
    )
    expect(result.status).toBe(501)
  })

  it('answers 404 for an unknown sub-route', async () => {
    const pool = store()
    const result = await call(makeDeps(pool), fakeRequest({ url: '/api/anysearch-loop/other', headers: LOCAL }))
    expect(result.status).toBe(404)
  })

  it('sees an endpoint the CLI added after the page loaded before writing its key', async () => {
    const pool = store()
    const deps = makeDeps(pool)
    const written: string[] = []
    deps.writeSecret = async (reference) => {
      written.push(reference)
    }
    // External CLI write after the service took its startup snapshot.
    writeFileSync(
      pool.file,
      JSON.stringify({
        version: 2,
        revision: 5,
        strategy: 'round-robin',
        endpoints: [{ id: 'cli', apiKeyEnv: 'CLI_KEY' }],
      }),
      'utf8',
    )
    const body = JSON.stringify({ ref: 'CLI_KEY', value: 'unit-test-value' })
    const result = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/key', method: 'POST', headers: LOCAL, body }),
    )
    expect(result.status).toBe(200)
    expect(written).toEqual(['CLI_KEY'])
  })
})

describe('pool API: recovery probe', () => {
  it('answers 501 when the deployment cannot run probes', async () => {
    const pool = store()
    const result = await call(
      makeDeps(pool),
      fakeRequest({ url: '/api/anysearch-loop/probe', method: 'POST', headers: LOCAL, body: '{}' }),
    )
    expect(result.status).toBe(501)
    expect((result.body as { error: string }).error).toBe('unsupported')
  })

  it('probes one endpoint and returns the authoritative snapshot', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const deps = makeDeps(pool)
    const probed: Array<{ endpointId?: string; endpointIds?: string[] }> = []
    deps.probe = async (request) => {
      probed.push(request)
      return quotaSnapshot(request.endpointId ?? 'k1')
    }
    const result = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ endpointId: 'k1' }),
      }),
    )
    expect(result.status).toBe(200)
    const okId = responseRequestId(result)
    expect(okId).toMatch(UUID_PATTERN)
    expect(result.body).not.toHaveProperty('requestId')
    expect(probed).toEqual([{ endpointId: 'k1' }])
    const payload = result.body as { ok: boolean; snapshot: QuotaSnapshot }
    expect(payload.ok).toBe(true)
    expect(payload.snapshot.probe?.[0]).toMatchObject({ endpointId: 'k1', recovered: true, consumedQuota: true })
    // The response never carries key material or a reference value.
    expect(JSON.stringify(result.body)).not.toContain('as_sk_')
  })

  it('probes globally when the body is empty or omits endpointId', async () => {
    const pool = store()
    const deps = makeDeps(pool)
    const probed: Array<{ endpointId?: string; endpointIds?: string[] }> = []
    deps.probe = async (request) => {
      probed.push(request)
      return quotaSnapshot()
    }
    const emptyBody = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/probe', method: 'POST', headers: LOCAL }),
    )
    expect(emptyBody.status).toBe(200)
    const noField = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/probe', method: 'POST', headers: LOCAL, body: '{}' }),
    )
    expect(noField.status).toBe(200)
    // Neither form names a concrete target: the core picks the endpoints itself.
    expect(probed).toEqual([{ endpointId: undefined }, { endpointId: undefined }])
  })

  it('refuses a targeted probe when the key reference is not configured', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'MISSING' }],
    })
    const deps = makeDeps(pool)
    let called = false
    deps.probe = async () => {
      called = true
      return quotaSnapshot()
    }
    const result = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ endpointId: 'k1' }),
      }),
    )
    expect(result.status).toBe(409)
    const missingId = responseRequestId(result)
    expect(missingId).toMatch(UUID_PATTERN)
    expect(result.body).toMatchObject({ error: 'credential-missing', requestId: missingId })
    expect(called).toBe(false)
  })

  it('answers 409 when the probe result does not contain the requested endpoint', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const deps = makeDeps(pool)
    const warnings: string[] = []
    deps.warn = (message) => warnings.push(message)
    deps.probe = async () => quotaSnapshot('other')
    const result = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ endpointId: 'k1' }),
      }),
    )
    expect(result.status).toBe(409)
    const id = responseRequestId(result)
    expect(id).toMatch(UUID_PATTERN)
    expect(result.body).toMatchObject({ error: 'probe-skipped', code: 'probe_skipped', requestId: id })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('reason=no-result')
    expect(warnings[0]).toContain(`requestId=${id}`)
  })

  it('advertises probe, batch probe, status and strategy-only capabilities in the pool view', async () => {
    const pool = store()
    const result = await call(makeDeps(pool), fakeRequest({ url: '/api/anysearch-loop/pool', method: 'GET', headers: LOCAL }))
    expect((result.body as { capabilities?: string[] }).capabilities).toEqual([
      'probe',
      'probeAll',
      'status',
      'strategyOnly',
    ])
  })

  it('rejects a console key id prefixed key_ before storing it', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const deps = makeDeps(pool)
    let writes = 0
    deps.writeSecret = async () => {
      writes += 1
    }
    const result = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/key',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ ref: 'ANYSEARCH_KEY_1', value: 'key_0123456789abcdef' }),
      }),
    )
    expect(result.status).toBe(400)
    expect(writes).toBe(0)
  })

  it('rejects an endpoint id outside the pool document or with invalid syntax', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const deps = makeDeps(pool)
    let called = 0
    deps.probe = async () => {
      called += 1
      return quotaSnapshot()
    }
    const unknown = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ endpointId: 'not-in-pool' }),
      }),
    )
    expect(unknown.status).toBe(400)
    expect(JSON.stringify(unknown.body)).toContain('endpointId')
    const invalid = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ endpointId: 'bad id' }),
      }),
    )
    expect(invalid.status).toBe(400)
    expect(called).toBe(0)
  })

  it('rejects a malformed or non-object body', async () => {
    const pool = store()
    const deps = makeDeps(pool)
    deps.probe = async () => quotaSnapshot()
    const broken = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/probe', method: 'POST', headers: LOCAL, body: '{not json' }),
    )
    expect(broken.status).toBe(400)
    const array = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/probe', method: 'POST', headers: LOCAL, body: '[]' }),
    )
    expect(array.status).toBe(400)
  })

  it('maps a structured quota_exhausted probe failure to 429 with a bounded code/message', async () => {
    const pool = store()
    const deps = makeDeps(pool)
    const warnings: string[] = []
    deps.warn = (message) => warnings.push(message)
    deps.probe = async () => {
      throw new AnySearchError('upstream said 402\u0000body', { code: 'quota_exhausted', endpointId: 'k1' })
    }
    const result = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/probe', method: 'POST', headers: LOCAL, body: '{}' }),
    )
    expect(result.status).toBe(429)
    const id = responseRequestId(result)
    expect(id).toMatch(UUID_PATTERN)
    const payload = result.body as { error: string; code: string; message: string; requestId: string }
    expect(payload.error).toBe('probe-failed')
    expect(payload.code).toBe('quota_exhausted')
    expect(payload.requestId).toBe(id)
    expect(payload.message).not.toContain('\u0000')
    expect(warnings.some((warning) => warning.includes('quota_exhausted'))).toBe(true)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(`requestId=${id}`)
  })

  it('maps an unexpected probe failure to a 500 without echoing internals', async () => {
    const pool = store()
    const deps = makeDeps(pool)
    deps.probe = async () => {
      throw new Error('native core leaked a path: C:\\secret\\key')
    }
    const result = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/probe', method: 'POST', headers: LOCAL, body: '{}' }),
    )
    expect(result.status).toBe(500)
    const id = responseRequestId(result)
    expect(id).toMatch(UUID_PATTERN)
    expect(result.body).toMatchObject({ error: 'probe-failed', code: 'internal', requestId: id })
    expect(JSON.stringify(result.body)).not.toContain('C:\\\\secret')
  })

  it('applies the admission fence before probing', async () => {
    const pool = store()
    const deps = makeDeps(pool)
    let called = 0
    deps.probe = async () => {
      called += 1
      return quotaSnapshot()
    }
    const result = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: { host: 'evil.example:80' },
        body: '{}',
      }),
    )
    expect(result.status).toBe(403)
    const id = responseRequestId(result)
    expect(id).toMatch(UUID_PATTERN)
    expect(result.body).toMatchObject({ error: 'forbidden', requestId: id })
    expect(called).toBe(0)
  })
})

describe('pool API: runtime status from the core snapshot', () => {
  it('maps the snapshot onto status rows (identity, health and outcome fields only)', async () => {
    const pool = store()
    const deps = makeDeps(pool)
    deps.runtimeStatus = async () =>
      statusSnapshot({
        id: 'k1',
        enabled: false,
        auth: 'anonymous',
        health: 'cooldown',
        consecutiveFailures: 2,
        lastSuccessAt: '2026-11-07T00:00:00Z',
        lastErrorAt: '2026-11-07T00:05:00Z',
        lastErrorKind: 'rate_limited',
        cooldownUntil: '2026-11-07T00:06:00Z',
        latencyEwmaMs: 123.5,
      })
    const result = await call(deps, fakeRequest({ url: '/api/anysearch-loop/pool', headers: LOCAL }))
    expect(result.status).toBe(200)
    const status = (result.body as { status?: PoolEndpointStatus[] }).status
    expect(status).toEqual([
      {
        endpointId: 'k1',
        enabled: false,
        auth: 'anonymous',
        health: 'cooldown',
        consecutiveFailures: 2,
        lastSuccessAt: '2026-11-07T00:00:00Z',
        lastErrorAt: '2026-11-07T00:05:00Z',
        lastErrorKind: 'rate_limited',
        cooldownUntil: '2026-11-07T00:06:00Z',
        latencyEwmaMs: 123.5,
      },
    ])
    // The host must not leak endpoint payloads the page cannot use (host,
    // account, priority, rate-limit headers) through this projection.
    const keys = Object.keys(status?.[0] ?? {})
    expect(keys).not.toContain('host')
    expect(keys).not.toContain('account')
    expect(keys).not.toContain('priority')
    expect(keys).not.toContain('rateLimit')
  })

  it('omits absent endpoint fields instead of inventing values', async () => {
    const pool = store()
    const deps = makeDeps(pool)
    deps.runtimeStatus = async () => statusSnapshot()
    const result = await call(deps, fakeRequest({ url: '/api/anysearch-loop/pool', headers: LOCAL }))
    const status = (result.body as { status?: PoolEndpointStatus[] }).status
    expect(status).toEqual([
      {
        endpointId: 'k1',
        enabled: true,
        auth: 'credential',
        health: 'healthy',
        consecutiveFailures: 0,
      },
    ])
    expect(status?.[0]).not.toHaveProperty('lastSuccessAt')
    expect(status?.[0]).not.toHaveProperty('cooldownUntil')
    expect(status?.[0]).not.toHaveProperty('latencyEwmaMs')
  })

  it('omits status when the reader is absent (older host) or not ready', async () => {
    const pool = store()
    const withoutReader = await call(makeDeps(pool), fakeRequest({ url: '/api/anysearch-loop/pool', headers: LOCAL }))
    expect(withoutReader.status).toBe(200)
    expect(withoutReader.body).not.toHaveProperty('status')

    const deps = makeDeps(pool)
    deps.runtimeStatus = async () => undefined
    const notReady = await call(deps, fakeRequest({ url: '/api/anysearch-loop/pool', headers: LOCAL }))
    expect(notReady.status).toBe(200)
    expect(notReady.body).not.toHaveProperty('status')
    expect((notReady.body as { capabilities?: string[] }).capabilities).toContain('status')
  })

  it('keeps GET /pool working and warns exactly once when the snapshot read fails', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const deps = makeDeps(pool)
    const warnings: string[] = []
    deps.warn = (message) => warnings.push(message)
    let reads = 0
    deps.runtimeStatus = async () => {
      reads += 1
      throw new AnySearchError('core state file is locked', { code: 'internal' })
    }
    // One handler == one plugin lifetime: the warn-once latch lives per handler.
    const handler = createPoolHandler(deps)
    const first = await invoke(handler, fakeRequest({ url: '/api/anysearch-loop/pool', headers: LOCAL }))
    const second = await invoke(handler, fakeRequest({ url: '/api/anysearch-loop/pool', headers: LOCAL }))
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    // Diagnostics unavailable must not break the pool view.
    expect(first.body).not.toHaveProperty('status')
    expect(second.body).not.toHaveProperty('status')
    expect((first.body as { endpoints: unknown[] }).endpoints).toHaveLength(1)
    expect(reads).toBe(2)
    // Warn-once: one line for the whole plugin lifetime, and it names the code.
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('internal')
    expect(warnings[0]).not.toContain('locked')
    const firstId = responseRequestId(first)
    const secondId = responseRequestId(second)
    expect(firstId).toMatch(UUID_PATTERN)
    expect(secondId).toMatch(UUID_PATTERN)
    expect(secondId).not.toBe(firstId)
    expect(warnings[0]).toContain(`requestId=${firstId}`)
  })
})

describe('pool API: batch probe ("一键测活")', () => {
  /** Pool with one enabled, one disabled and one unconfigured endpoint. */
  function mixedPool(): PoolStore {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [
        { id: 'enabled-key', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'disabled-key', apiKeyEnv: 'ANYSEARCH_KEY_2', enabled: false },
        { id: 'missing-key', apiKeyEnv: 'MISSING' },
      ],
    })
    return pool
  }

  it('probes every enabled endpoint that has a configured key, in one engine call', async () => {
    const deps = makeDeps(mixedPool())
    const probed: Array<{ endpointId?: string; endpointIds?: string[] }> = []
    deps.probe = async (request) => {
      probed.push(request)
      const snapshot = quotaSnapshot('enabled-key')
      snapshot.probe = [
        { endpointId: 'enabled-key', recovered: true, consumedQuota: true, message: 'recovered' },
      ]
      return snapshot
    }
    const result = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ all: true }),
      }),
    )
    expect(result.status).toBe(200)
    // Disabled and unconfigured endpoints are filtered before the engine call.
    expect(probed).toEqual([{ endpointIds: ['enabled-key'] }])
    expect((result.body as { ok: boolean }).ok).toBe(true)
    expect(JSON.stringify(result.body)).not.toContain('ANYSEARCH_KEY')
  })

  it('answers 400 when no enabled endpoint has a configured API key', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [
        { id: 'disabled-key', apiKeyEnv: 'ANYSEARCH_KEY_2', enabled: false },
        { id: 'missing-key', apiKeyEnv: 'MISSING' },
      ],
    })
    const deps = makeDeps(pool)
    let calls = 0
    deps.probe = async () => {
      calls += 1
      return quotaSnapshot()
    }
    const result = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ all: true }),
      }),
    )
    expect(result.status).toBe(400)
    expect((result.body as { fields: PoolFieldError[] }).fields).toEqual([
      { path: 'all', message: 'no enabled endpoint has a configured API key' },
    ])
    expect(calls).toBe(0)
  })

  it('answers 400 for an empty pool and treats a non-true `all` as a pool-wide probe', async () => {
    const empty = store()
    const emptyDeps = makeDeps(empty)
    emptyDeps.probe = async () => quotaSnapshot()
    const none = await call(
      emptyDeps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ all: true }),
      }),
    )
    expect(none.status).toBe(400)

    // `all: "yes"` is not the documented boolean form: it stays a global probe.
    const pool = store()
    pool.write({ version: POOL_DOCUMENT_VERSION, revision: 0, strategy: 'round-robin', endpoints: [] })
    const deps = makeDeps(pool)
    const requests: Array<{ endpointId?: string; endpointIds?: string[] }> = []
    deps.probe = async (request) => {
      requests.push(request)
      return quotaSnapshot()
    }
    const loose = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ all: 'yes' }),
      }),
    )
    expect(loose.status).toBe(200)
    expect(requests).toEqual([{}])
  })

  it('rejects combining `all` with an explicit endpointId', async () => {
    const deps = makeDeps(mixedPool())
    let calls = 0
    deps.probe = async () => {
      calls += 1
      return quotaSnapshot()
    }
    const result = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ all: true, endpointId: 'enabled-key' }),
      }),
    )
    expect(result.status).toBe(400)
    expect((result.body as { fields: PoolFieldError[] }).fields).toEqual([
      { path: 'all', message: 'must not be combined with endpointId' },
    ])
    expect(calls).toBe(0)
  })

  it('returns 200 with the per-endpoint skipped entries the core reported', async () => {
    const deps = makeDeps(mixedPool())
    deps.probe = async () => {
      const snapshot = quotaSnapshot('enabled-key')
      snapshot.probe = [
        { endpointId: 'enabled-key', recovered: true, consumedQuota: true, message: 'recovered' },
        {
          endpointId: 'disabled-key',
          recovered: false,
          consumedQuota: false,
          skipped: true,
          errorCode: 'no_eligible_endpoint',
          message: 'skipped',
        },
      ]
      return snapshot
    }
    const result = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ all: true }),
      }),
    )
    expect(result.status).toBe(200)
    const snapshot = (result.body as { snapshot: QuotaSnapshot }).snapshot
    expect(snapshot.probe?.map((entry) => entry.endpointId)).toEqual(['enabled-key', 'disabled-key'])
    expect(snapshot.probe?.[1]).toMatchObject({ skipped: true, recovered: false, consumedQuota: false })
  })

  it('answers 409 when the core omits a requested batch endpoint', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2' },
      ],
    })
    const deps = makeDeps(pool)
    const warnings: string[] = []
    deps.warn = (message) => warnings.push(message)
    // An older native artifact ignores `endpointIds` and returns a partial array.
    deps.probe = async () => quotaSnapshot('k1')
    const result = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ all: true }),
      }),
    )
    expect(result.status).toBe(409)
    const id = responseRequestId(result)
    expect(id).toMatch(UUID_PATTERN)
    expect(result.body).toMatchObject({ error: 'probe-skipped', code: 'probe_skipped', requestId: id })
    // The warning names counts only, never endpoint ids or payloads.
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('missing=1')
    expect(warnings[0]).toContain(`requestId=${id}`)
  })
})

describe('pool API: endpoint identity is immutable after save', () => {
  /** Persist two endpoints and return the revision the next save must carry. */
  function savedPool(): { pool: PoolStore; revision: number } {
    const pool = store()
    const saved = pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2' },
      ],
    })
    return { pool, revision: saved.revision }
  }

  /** POST one pool document through the real handler. */
  async function save(deps: PoolApiDeps, document: unknown): Promise<Captured> {
    return call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/pool',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify(document),
      }),
    )
  }

  it('rejects changing the credential reference of a saved endpoint', async () => {
    const { pool, revision } = savedPool()
    const result = await save(makeDeps(pool), {
      revision,
      strategy: 'round-robin',
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_9' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2' },
      ],
    })
    expect(result.status).toBe(400)
    const fields = (result.body as { fields: PoolFieldError[] }).fields
    const field = fields.find((entry) => entry.path === 'endpoints[0].apiKeyEnv')
    expect(field?.message).toMatch(/immutable after save/u)
    expect(field?.message).toContain('add a new endpoint and delete the old one')
    // A rejected identity edit writes nothing and does not bump the revision.
    expect(pool.read().endpoints.map((endpoint) => endpoint.apiKeyEnv)).toEqual([
      'ANYSEARCH_KEY_1',
      'ANYSEARCH_KEY_2',
    ])
    expect(pool.read().revision).toBe(revision)
  })

  it('reports one identity error per row when it steals another endpoint reference', async () => {
    const { pool, revision } = savedPool()
    const result = await save(makeDeps(pool), {
      revision,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_2' }],
    })
    expect(result.status).toBe(400)
    const fields = (result.body as { fields: PoolFieldError[] }).fields
    // The row both changes its reference and points at the reference owned by
    // k2; only the edited field is reported, not a misleading id error too.
    expect(fields.map((field) => field.path)).toEqual(['endpoints[0].apiKeyEnv'])
  })

  it('rejects moving a saved credential reference to a new endpoint id', async () => {
    const { pool, revision } = savedPool()
    const result = await save(makeDeps(pool), {
      revision,
      strategy: 'round-robin',
      endpoints: [
        { id: 'k9', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2' },
      ],
    })
    expect(result.status).toBe(400)
    const fields = (result.body as { fields: PoolFieldError[] }).fields
    const field = fields.find((entry) => entry.path === 'endpoints[0].id')
    expect(field?.message).toMatch(/immutable after save/u)
    expect(pool.read().endpoints.map((endpoint) => endpoint.id)).toEqual(['k1', 'k2'])
    expect(pool.read().revision).toBe(revision)
  })

  it('still saves reordering, additions and deletions', async () => {
    const { pool, revision } = savedPool()
    const deps = makeDeps(pool)

    // Reordering keeps every identity; only positions move.
    const reordered = await save(deps, {
      revision,
      strategy: 'round-robin',
      endpoints: [
        { id: 'k2', apiKeyEnv: 'ANYSEARCH_KEY_2' },
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
      ],
    })
    expect(reordered.status).toBe(200)
    expect(pool.read().endpoints.map((endpoint) => endpoint.id)).toEqual(['k2', 'k1'])

    // Delete k2 and add key-3 in one save: the new row uses its own generated
    // identity instead of reusing the deleted endpoint's credential reference.
    const changed = await save(deps, {
      revision: revision + 1,
      strategy: 'round-robin',
      endpoints: [
        { id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' },
        { id: 'key-3', apiKeyEnv: 'ANYSEARCH_KEY_3' },
      ],
    })
    expect(changed.status).toBe(200)
    expect(pool.read().endpoints.map((endpoint) => endpoint.id)).toEqual(['k1', 'key-3'])
  })

  it('serves GET /update-check when configured, returns 501 when absent, and 502 on registry failure', async () => {
    const pool = store()
    const baseDeps = makeDeps(pool)

    // Omitted -> 501 and capability not advertised.
    const viewWithout = await call(baseDeps, fakeRequest({ url: '/api/anysearch-loop/pool', headers: LOCAL }))
    expect(viewWithout.status).toBe(200)
    expect((viewWithout.body as { capabilities?: string[] }).capabilities).not.toContain('updateCheck')
    const missing = await call(baseDeps, fakeRequest({ url: '/api/anysearch-loop/update-check', headers: LOCAL }))
    expect(missing.status).toBe(501)
    const missingId = responseRequestId(missing)
    expect(missingId).toMatch(UUID_PATTERN)
    expect(missing.body).toMatchObject({ error: 'unsupported', requestId: missingId })

    // Configured -> 200 and capability advertised.
    const deps = makeDeps(pool)
    const warnings: string[] = []
    deps.warn = (message) => warnings.push(message)
    deps.checkUpdate = async () => ({
      currentVersion: '0.8.5',
      latestVersion: '0.9.0',
      hasUpdate: true,
      source: 'npmjs',
      checkedAt: '2026-12-21T10:00:00.000Z',
      releaseUrl: 'https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/releases/tag/v0.9.0',
      upgradeCommand: 'dsh plugin --profile web add dsh-anysearch-loop@0.9.0',
    })
    const viewWith = await call(deps, fakeRequest({ url: '/api/anysearch-loop/pool', headers: LOCAL }))
    expect((viewWith.body as { capabilities?: string[] }).capabilities).toContain('updateCheck')
    const ok = await call(deps, fakeRequest({ url: '/api/anysearch-loop/update-check', headers: LOCAL }))
    expect(ok.status).toBe(200)
    const okId = responseRequestId(ok)
    expect(okId).toMatch(UUID_PATTERN)
    expect(ok.body).not.toHaveProperty('requestId')
    expect((ok.body as { latestVersion: string }).latestVersion).toBe('0.9.0')

    // Registry failure -> 502 with safe code.
    deps.checkUpdate = async () => {
      throw new UpdateCheckError('timeout', 'update check timed out')
    }
    const failed = await call(deps, fakeRequest({ url: '/api/anysearch-loop/update-check', headers: LOCAL }))
    expect(failed.status).toBe(502)
    const failedId = responseRequestId(failed)
    expect(failedId).toMatch(UUID_PATTERN)
    expect(failed.body).toEqual({ error: 'update-check-failed', code: 'timeout', requestId: failedId })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('update check failed')
    expect(warnings[0]).toContain(`requestId=${failedId}`)
  })
})

describe('pool API: request correlation and semantic probe status codes', () => {
  it('maps every documented probe error code to its HTTP status', () => {
    const cases: Array<[string, number]> = [
      ['invalid_request', 400],
      ['invalid_input', 400],
      ['invalid_config', 400],
      ['invalid_url', 400],
      ['auth_failed', 422],
      ['unauthorized', 422],
      ['forbidden', 422],
      ['quota_exhausted', 429],
      ['rate_limited', 429],
      ['cooldown', 429],
      ['probe_skipped', 409],
      ['aborted', 409],
      ['no_eligible_endpoint', 503],
      ['timeout', 504],
      ['internal', 500],
      ['network_error', 502],
      ['upstream_error', 502],
      ['unknown_future_code', 502],
    ]
    for (const [code, expected] of cases) {
      expect(statusForProbeErrorCode(code), code).toBe(expected)
    }
  })

  it('accepts only bounded opaque request ids and replaces everything else', () => {
    for (const valid of ['a', 'req-1', 'A.b_c-9', 'x'.repeat(64)]) {
      expect(REQUEST_ID_PATTERN.test(valid), valid).toBe(true)
      const request = fakeRequest({ url: '/api/anysearch-loop/pool', headers: { ...LOCAL, 'x-request-id': valid } })
      expect(resolveRequestId(request as never), valid).toBe(valid)
    }
    const invalid: Array<string | string[] | undefined> = [
      '',
      'x'.repeat(65),
      'has space',
      'line\r\nbreak',
      'semi;colon',
      'a/b',
      '中文',
      ['req-1', 'req-2'],
      undefined,
    ]
    for (const value of invalid) {
      const headers = value === undefined ? { ...LOCAL } : { ...LOCAL, 'x-request-id': value }
      const id = resolveRequestId(fakeRequest({ url: '/api/anysearch-loop/pool', headers }) as never)
      expect(id, String(value)).toMatch(UUID_PATTERN)
      if (typeof value === 'string') expect(id, value).not.toBe(value)
    }
  })

  it('maps routed probe failures to semantic statuses with a correlated requestId and warning', async () => {
    const cases: Array<[AnySearchErrorCode, number]> = [
      ['invalid_request', 400],
      ['auth_failed', 422],
      ['quota_exhausted', 429],
      ['rate_limited', 429],
      ['aborted', 409],
      ['timeout', 504],
      ['upstream_error', 502],
      ['network_error', 502],
      ['internal', 500],
      ['no_eligible_endpoint', 503],
    ]
    const pool = store()
    for (const [code, expected] of cases) {
      const deps = makeDeps(pool)
      const warnings: string[] = []
      deps.warn = (message) => warnings.push(message)
      deps.probe = async () => {
        throw new AnySearchError(`probe failed with ${code}`, { code })
      }
      const result = await call(
        deps,
        fakeRequest({ url: '/api/anysearch-loop/probe', method: 'POST', headers: LOCAL, body: '{}' }),
      )
      expect(result.status, code).toBe(expected)
      const id = responseRequestId(result)
      expect(id, code).toMatch(UUID_PATTERN)
      expect(result.body, code).toMatchObject({ error: 'probe-failed', code, requestId: id })
      expect(warnings, code).toHaveLength(1)
      expect(warnings[0], code).toContain('recovery probe failed')
      expect(warnings[0], code).toContain(`code=${code},`)
      expect(warnings[0], code).toContain(`requestId=${id}`)
    }
  })

  it('echoes a valid inbound x-request-id on success and error responses without changing success bodies', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const deps = makeDeps(pool)
    const warnings: string[] = []
    deps.warn = (message) => warnings.push(message)
    const inbound = 'req-abc.123_X'
    const ok = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/pool', headers: { ...LOCAL, 'x-request-id': inbound } }),
    )
    expect(ok.status).toBe(200)
    expect(ok.headers['x-request-id']).toBe(inbound)
    expect(ok.body).not.toHaveProperty('requestId')

    deps.probe = async () => {
      throw new AnySearchError('upstream gateway failed', { code: 'upstream_error' })
    }
    const failed = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: { ...LOCAL, 'x-request-id': inbound },
        body: '{}',
      }),
    )
    expect(failed.status).toBe(502)
    expect(failed.headers['x-request-id']).toBe(inbound)
    expect(failed.body).toMatchObject({ error: 'probe-failed', code: 'upstream_error', requestId: inbound })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(`requestId=${inbound}`)

    // A business error echoes the same id in header and body as well.
    const conflict = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/pool',
        method: 'POST',
        headers: { ...LOCAL, 'x-request-id': inbound },
        body: JSON.stringify({ revision: 99, strategy: 'round-robin', endpoints: [] }),
      }),
    )
    expect(conflict.status).toBe(409)
    expect(conflict.headers['x-request-id']).toBe(inbound)
    expect(conflict.body).toMatchObject({ error: 'conflict', requestId: inbound })
  })

  it('regenerates the request id for CRLF, overlong, whitespace and array header attempts', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const injection = 'req-1\r\nx-injected: yes'
    const ok = await call(
      makeDeps(pool),
      fakeRequest({ url: '/api/anysearch-loop/pool', headers: { ...LOCAL, 'x-request-id': injection } }),
    )
    expect(ok.status).toBe(200)
    const okId = responseRequestId(ok)
    expect(okId).toMatch(UUID_PATTERN)
    expect(okId).not.toContain('\r')
    expect(ok.headers).not.toHaveProperty('x-injected')
    expect(ok.body).not.toHaveProperty('requestId')

    const cases: Array<{ label: string; value: string | string[] }> = [
      { label: 'crlf', value: injection },
      { label: 'overlong', value: 'a'.repeat(65) },
      { label: 'whitespace', value: 'req 1' },
      { label: 'semicolon', value: 'req;1' },
      { label: 'array', value: ['req-1', 'req-2'] },
      { label: 'empty', value: '' },
    ]
    for (const entry of cases) {
      const deps = makeDeps(pool)
      const warnings: string[] = []
      deps.warn = (message) => warnings.push(message)
      deps.probe = async () => {
        throw new AnySearchError('gateway failure', { code: 'upstream_error' })
      }
      const result = await call(
        deps,
        fakeRequest({
          url: '/api/anysearch-loop/probe',
          method: 'POST',
          headers: { ...LOCAL, 'x-request-id': entry.value },
          body: '{}',
        }),
      )
      expect(result.status, entry.label).toBe(502)
      const id = responseRequestId(result)
      expect(id, entry.label).toMatch(UUID_PATTERN)
      if (typeof entry.value === 'string') expect(id, entry.label).not.toBe(entry.value)
      expect(result.headers, entry.label).not.toHaveProperty('x-injected')
      expect(result.body, entry.label).toMatchObject({ error: 'probe-failed', code: 'upstream_error', requestId: id })
      expect(JSON.stringify(result.body), entry.label).not.toContain('x-injected')
      expect(warnings, entry.label).toHaveLength(1)
      expect(warnings[0], entry.label).toContain(`requestId=${id}`)
      expect(warnings[0], entry.label).not.toMatch(/[\r\n]/u)
    }
  })

  it('adds requestId to business error bodies and leaves successful bodies untouched', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const deps = makeDeps(pool)
    deps.writeSecret = async () => undefined
    deps.probe = async () => quotaSnapshot()

    const badKey = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/key',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ ref: 'bad-ref', value: 'as_sk_live_value' }),
      }),
    )
    expect(badKey.status).toBe(400)
    const badKeyId = responseRequestId(badKey)
    expect(badKey.body).toMatchObject({ error: 'invalid', requestId: badKeyId })
    expect((badKey.body as { fields: PoolFieldError[] }).fields).toHaveLength(1)

    const conflict = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/pool',
        method: 'POST',
        headers: LOCAL,
        body: JSON.stringify({ revision: 99, strategy: 'round-robin', endpoints: [] }),
      }),
    )
    expect(conflict.status).toBe(409)
    const conflictId = responseRequestId(conflict)
    expect(conflictId).not.toBe(badKeyId)
    expect(conflict.body).toMatchObject({ error: 'conflict', requestId: conflictId })

    const badProbe = await call(
      deps,
      fakeRequest({ url: '/api/anysearch-loop/probe', method: 'POST', headers: LOCAL, body: '[]' }),
    )
    expect(badProbe.status).toBe(400)
    const badProbeId = responseRequestId(badProbe)
    expect(badProbe.body).toMatchObject({ error: 'invalid', requestId: badProbeId })

    const notFound = await call(deps, fakeRequest({ url: '/api/anysearch-loop/unknown', headers: LOCAL }))
    expect(notFound.status).toBe(404)
    const notFoundId = responseRequestId(notFound)
    expect(notFound.body).toEqual({ error: 'not-found', requestId: notFoundId })

    const ok = await call(deps, fakeRequest({ url: '/api/anysearch-loop/pool', headers: LOCAL }))
    expect(ok.status).toBe(200)
    responseRequestId(ok)
    expect(ok.body).not.toHaveProperty('requestId')
    expect((ok.body as { capabilities?: string[] }).capabilities).toContain('probe')
  })

  it('correlates 401, 403 and 503 admission rejections with headers and error bodies', async () => {
    const pool = store()
    const inbound = 'admit-trace-1'
    for (const status of [401, 503] as const) {
      const deps = makeDeps(pool)
      deps.connection = () => ({ admit: () => ({ rejection: status }) })
      const result = await call(
        deps,
        fakeRequest({ url: '/api/anysearch-loop/pool', headers: { ...LOCAL, 'x-request-id': inbound } }),
      )
      expect(result.status).toBe(status)
      expect(result.headers['x-request-id']).toBe(inbound)
      expect(result.body).toEqual({
        error: status === 401 ? 'unauthorized' : 'admission-unavailable',
        requestId: inbound,
      })
    }
    const forbidden = await call(
      makeDeps(pool),
      fakeRequest({ url: '/api/anysearch-loop/pool', headers: { host: 'evil.example:80', 'x-request-id': inbound } }),
    )
    expect(forbidden.status).toBe(403)
    expect(forbidden.headers['x-request-id']).toBe(inbound)
    expect(forbidden.body).toEqual({ error: 'forbidden', requestId: inbound })
  })

  it('logs the request id when the core reports a skipped targeted probe', async () => {
    const pool = store()
    pool.write({
      version: POOL_DOCUMENT_VERSION,
      revision: 0,
      strategy: 'round-robin',
      endpoints: [{ id: 'k1', apiKeyEnv: 'ANYSEARCH_KEY_1' }],
    })
    const deps = makeDeps(pool)
    const warnings: string[] = []
    deps.warn = (message) => warnings.push(message)
    deps.probe = async () => {
      const snapshot = quotaSnapshot('k1')
      snapshot.probe = [
        {
          endpointId: 'k1',
          recovered: false,
          consumedQuota: false,
          skipped: true,
          errorCode: 'no_eligible_endpoint',
          message: 'skipped',
        },
      ]
      return snapshot
    }
    const result = await call(
      deps,
      fakeRequest({
        url: '/api/anysearch-loop/probe',
        method: 'POST',
        headers: { ...LOCAL, 'x-request-id': 'probe-skip-1' },
        body: JSON.stringify({ endpointId: 'k1' }),
      }),
    )
    expect(result.status).toBe(200)
    expect(result.headers['x-request-id']).toBe('probe-skip-1')
    expect(result.body).not.toHaveProperty('requestId')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('code=no_eligible_endpoint')
    expect(warnings[0]).toContain('requestId=probe-skip-1')
  })
})
