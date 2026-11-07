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
import { createPoolHandler, rejectionFor, type PoolApiDeps } from '../../src/pool-api.js'
import { POOL_DOCUMENT_VERSION } from '../../src/pool-schema.js'
import { PoolService } from '../../src/pool-service.js'
import { PoolStore } from '../../src/pool-store.js'

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

interface Captured {
  status: number
  body: unknown
}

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

async function call(deps: PoolApiDeps, request: unknown): Promise<Captured> {
  const handler = createPoolHandler(deps)
  const captured: Captured = { status: 0, body: undefined }
  const response = {
    writeHead(status: number) {
      captured.status = status
    },
    end(body?: string) {
      captured.body = body === undefined ? undefined : JSON.parse(body)
    },
  }
  await handler(request as never, response as never)
  return captured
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
        fakeRequest({ url, headers: { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1' } }) as never,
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
    const broken = await call(makeDeps(pool), fakeRequest({ url: '/api/anysearch-loop/pool', method: 'POST', headers: LOCAL, body: '{not json' }))
    expect(broken.status).toBe(400)
  })

  it('reports a storage failure without pretending the save worked', async () => {
    const pool = store()
    const deps = makeDeps(pool)
    deps.service.save = async () => {
      throw new Error('disk full')
    }
    const body = JSON.stringify({ revision: 0, strategy: 'round-robin', endpoints: [{ id: 'k1', apiKeyEnv: 'K1' }] })
    const result = await call(deps, fakeRequest({ url: '/api/anysearch-loop/pool', method: 'POST', headers: LOCAL, body }))
    expect(result.status).toBe(500)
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
