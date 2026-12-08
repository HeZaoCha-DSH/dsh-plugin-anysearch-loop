/**
 * Unit: configuration validation and normalization.
 *
 * Asserts the documented defaults, every cross-field rule, and the secret-free
 * core projection from docs/contracts/config.md and core-config-json.md.
 */

import { join, resolve as resolvePath } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Config, resolveConfig, toCoreConfig } from '../../src/config.js'
import {
  ANYSEARCH_DEFAULT_BASE_URL,
  DEFAULT_API_KEY_ENV,
  DEFAULT_MAX_RENDERED_CONTENT_CHARS,
} from '../../src/limits.js'

const DSH_HOME = 'dsh-home-for-tests'

// The resolver normalizes a relative DSH_HOME against the process cwd, so the
// expected path has to be derived the same way: a literal Windows path made
// this assertion fail on the POSIX CI runners.
const EXPECTED_STATE_FILE = join(resolvePath(process.cwd(), DSH_HOME), 'storages', 'anysearch-loop', 'quota-state.json')

const env = { DSH_HOME }

/** Resolve with a fixed environment so the default state path is deterministic. */
function resolve(raw: unknown): ReturnType<typeof resolveConfig> {
  return resolveConfig(raw, { env, warn: () => undefined })
}

describe('config defaults', () => {
  it('exports a Schemastery Config schema', () => {
    // Schemastery schemas are callable instances with a Standard Schema face.
    expect(Config).toBeDefined()
    expect(typeof Config).toBe('function')
    const standard = (Config as unknown as { '~standard'?: { validate?: unknown } })['~standard']
    expect(standard).toBeDefined()
    expect(typeof standard?.validate).toBe('function')
  })

  it('applies every documented default', () => {
    const config = resolve({})
    expect(config.providerId).toBe('anysearch')
    expect(config.fetchProviderId).toBe('anysearch')
    expect(config.maxRenderedContentChars).toBe(DEFAULT_MAX_RENDERED_CONTENT_CHARS)
    expect(config.endpoints).toHaveLength(1)

    const endpoint = config.endpoints[0]
    expect(endpoint).toBeDefined()
    if (endpoint === undefined) return
    expect(endpoint.id).toBe('endpoint-1')
    expect(endpoint.baseURL).toBe(ANYSEARCH_DEFAULT_BASE_URL)
    expect(endpoint.apiKeyEnv).toBe(DEFAULT_API_KEY_ENV)
    expect(endpoint.account).toBe('endpoint-1')
    expect(endpoint.dailyQuota).toBe(1000)
    expect(endpoint.priority).toBe(0)
    expect(endpoint.weight).toBe(1)
    expect(endpoint.requestsPerSecond).toBe(10)
    expect(endpoint.enabled).toBe(true)

    expect(config.pool).toEqual({
      strategy: 'round-robin',
      maxAttempts: 3,
      maxConcurrentPerEndpoint: 4,
      maxConcurrent: 32,
      requestTimeoutMs: 20_000,
      searchRequestTimeoutMs: 20_000,
      extractRequestTimeoutMs: 45_000,
      operationBudgetMs: 55_000,
      retryBaseDelayMs: 200,
      retryMaxDelayMs: 2_000,
      respectRetryAfter: true,
    })
    expect(config.recovery).toEqual({
      mode: 'on-demand',
      intervalMs: 900_000,
      minProbeIntervalMs: 60_000,
      probeQuery: 'anysearch quota probe',
      probeMaxResults: 1,
      maxProbesPerRound: 1,
      maxProbeConcurrency: 3,
      failureRetry: true,
      failureRetryMs: 300_000,
    })
    expect(config.quota).toEqual({ defaultDailyLimit: 1000, anonymousDailyLimit: 1000, persist: true })
    expect(config.state.file).toBe(EXPECTED_STATE_FILE)
    expect(config.state.flushIntervalMs).toBe(1000)
    expect(config.http).toEqual({
      proxyUrl: null,
      noProxy: null,
      extraCaFile: null,
      connectTimeoutMs: 10_000,
      maxResponseBytes: 4_194_304,
      maxExtractContentChars: 1_000_000,
    })
  })

  it('defaults fetchProviderId to providerId', () => {
    const config = resolve({ providerId: 'anysearch-loop' })
    expect(config.providerId).toBe('anysearch-loop')
    expect(config.fetchProviderId).toBe('anysearch-loop')
  })

  it('accepts an explicit null config as defaults', () => {
    expect(resolve(null).providerId).toBe('anysearch')
    expect(resolve(undefined).endpoints).toHaveLength(1)
  })
})

describe('config validation', () => {
  it('rejects unknown top-level fields', () => {
    expect(() => resolve({ nope: true })).toThrow(/unknown configuration field "nope"/u)
  })

  it('rejects a relative baseURL', () => {
    expect(() => resolve({ baseURL: '/v1' })).toThrow(/baseURL/u)
  })

  it('rejects baseURL credentials', () => {
    expect(() => resolve({ baseURL: 'https://user:pass@api.example.com' })).toThrow(/baseURL/u)
  })

  it('rejects baseURL query and fragments', () => {
    expect(() => resolve({ baseURL: 'https://api.example.com?x=1' })).toThrow(/baseURL/u)
    expect(() => resolve({ baseURL: 'https://api.example.com#frag' })).toThrow(/baseURL/u)
  })

  it('rejects a non-HTTP(S) baseURL', () => {
    expect(() => resolve({ baseURL: 'ftp://api.example.com' })).toThrow(/baseURL/u)
  })

  it('rejects an invalid credential reference', () => {
    expect(() => resolve({ apiKeyEnv: 'not a ref' })).toThrow(/apiKeyEnv/u)
  })

  it('rejects provider ids outside the documented pattern', () => {
    expect(() => resolve({ providerId: 'Any_Search' })).toThrow(/providerId/u)
    expect(() => resolve({ fetchProviderId: '1bad' })).toThrow(/fetchProviderId/u)
  })

  it('treats an empty endpoint list as the top-level defaults', () => {
    // The DSH loader runs the Schemastery schema before apply(), and an omitted
    // array field is materialized as []. That must resolve to the default
    // endpoint instead of failing plugin activation.
    const resolved = resolve({ endpoints: [] })
    expect(resolved.endpoints).toHaveLength(1)
    expect(resolved.endpoints[0]?.id).toBe('endpoint-1')

    const materialized = (Config as unknown as (value: unknown) => unknown)({ apiKeyEnv: 'ANYSEARCH_API_KEY' })
    expect(resolve(materialized).endpoints).toHaveLength(1)
  })

  it('rejects duplicate endpoint ids', () => {
    expect(() => resolve({ endpoints: [{ id: 'a' }, { id: 'a' }] })).toThrow(/duplicate endpoint id/u)
  })

  it('rejects more than 32 endpoints', () => {
    const endpoints = Array.from({ length: 33 }, (_value, index) => ({ id: 'endpoint-' + String(index) }))
    expect(() => resolve({ endpoints })).toThrow(/at most 32/u)
  })

  it('rejects out-of-range endpoint fields', () => {
    expect(() => resolve({ endpoints: [{ id: 'a', dailyQuota: 0 }] })).toThrow(/dailyQuota/u)
    expect(() => resolve({ endpoints: [{ id: 'a', priority: 101 }] })).toThrow(/priority/u)
    expect(() => resolve({ endpoints: [{ id: 'a', weight: 0 }] })).toThrow(/weight/u)
    expect(() => resolve({ endpoints: [{ id: 'a', requestsPerSecond: 101 }] })).toThrow(/requestsPerSecond/u)
  })

  it('rejects endpoint ids containing whitespace', () => {
    expect(() => resolve({ endpoints: [{ id: 'bad id' }] })).toThrow(/whitespace/u)
  })

  it('requires operationBudgetMs greater than requestTimeoutMs', () => {
    expect(() => resolve({ pool: { requestTimeoutMs: 20_000, operationBudgetMs: 20_000 } })).toThrow(
      /operationBudgetMs/u,
    )
  })

  it('requires retryMaxDelayMs to be at least retryBaseDelayMs', () => {
    expect(() => resolve({ pool: { retryBaseDelayMs: 500, retryMaxDelayMs: 400 } })).toThrow(/retryMaxDelayMs/u)
  })

  it('rejects an unknown pool strategy', () => {
    expect(() => resolve({ pool: { strategy: 'random' } })).toThrow(/pool.strategy/u)
  })

  it('rejects unknown nested fields', () => {
    expect(() => resolve({ pool: { nope: 1 } })).toThrow(/unknown configuration field "pool.nope"/u)
    expect(() => resolve({ endpoints: [{ id: 'a', nope: 1 }] })).toThrow(/unknown configuration field/u)
  })

  it('rejects an out-of-range recovery interval', () => {
    expect(() => resolve({ recovery: { intervalMs: 1000 } })).toThrow(/recovery.intervalMs/u)
  })

  it('bounds the batch-probe concurrency and the host failure-retry policy', () => {
    const configured = resolve({
      recovery: { maxProbeConcurrency: 8, failureRetry: false, failureRetryMs: 60_000 },
    })
    expect(configured.recovery.maxProbeConcurrency).toBe(8)
    expect(configured.recovery.failureRetry).toBe(false)
    expect(configured.recovery.failureRetryMs).toBe(60_000)

    expect(() => resolve({ recovery: { maxProbeConcurrency: 0 } })).toThrow(/recovery.maxProbeConcurrency/u)
    expect(() => resolve({ recovery: { maxProbeConcurrency: 9 } })).toThrow(/recovery.maxProbeConcurrency/u)
    expect(() => resolve({ recovery: { maxProbeConcurrency: 2.5 } })).toThrow(/recovery.maxProbeConcurrency/u)
    expect(() => resolve({ recovery: { maxProbeConcurrency: '3' } })).toThrow(/recovery.maxProbeConcurrency/u)

    expect(() => resolve({ recovery: { failureRetryMs: 59_999 } })).toThrow(/recovery.failureRetryMs/u)
    expect(() => resolve({ recovery: { failureRetryMs: 3_600_001 } })).toThrow(/recovery.failureRetryMs/u)
    expect(() => resolve({ recovery: { failureRetryMs: 60_000.5 } })).toThrow(/recovery.failureRetryMs/u)

    expect(() => resolve({ recovery: { failureRetry: 'yes' } })).toThrow(/recovery.failureRetry must be a boolean/u)
    expect(() => resolve({ recovery: { failureRetry: 1 } })).toThrow(/recovery.failureRetry/u)
  })

  it('rejects unknown watchdog keys inside recovery', () => {
    expect(() => resolve({ recovery: { watchdog: true } })).toThrow(
      /unknown configuration field "recovery.watchdog"/u,
    )
    expect(() => resolve({ recovery: { failureRetryIntervalMs: 1_000 } })).toThrow(
      /unknown configuration field "recovery.failureRetryIntervalMs"/u,
    )
  })

  it('rejects an out-of-range response bound', () => {
    expect(() => resolve({ http: { maxResponseBytes: 1024 } })).toThrow(/http.maxResponseBytes/u)
  })

  it('rejects a relative state file path', () => {
    expect(() => resolve({ state: { file: 'relative/state.json' } })).toThrow(/state.file/u)
  })

  it('requires an absolute HTTP(S) proxy URL', () => {
    expect(() => resolve({ http: { proxyUrl: 'proxy.example.com:8080' } })).toThrow(/http.proxyUrl/u)
    expect(() => resolve({ http: { proxyUrl: 'socks5://proxy.example.com:1080' } })).toThrow(/http.proxyUrl/u)
    // Proxy credentials are legitimate proxy auth, so they stay accepted.
    expect(resolve({ http: { proxyUrl: 'http://user:pass@proxy.example.com:8080' } }).http.proxyUrl).toBe(
      'http://user:pass@proxy.example.com:8080',
    )
  })

  it('accepts null HTTP path/proxy settings and rejects malformed values', () => {
    expect(resolve({ http: { proxyUrl: null, noProxy: null, extraCaFile: null } }).http).toMatchObject({
      proxyUrl: null,
      noProxy: null,
      extraCaFile: null,
    })

    expect(() => resolve({ http: { noProxy: 1 } })).toThrow(/http.noProxy/u)
    expect(() => resolve({ http: { noProxy: '' } })).toThrow(/http.noProxy/u)
    expect(() => resolve({ http: { noProxy: 'x'.repeat(5000) } })).toThrow(/http.noProxy/u)
    expect(() => resolve({ http: { noProxy: 'localhost\n127.0.0.1' } })).toThrow(/http.noProxy/u)

    expect(() => resolve({ http: { extraCaFile: 1 } })).toThrow(/http.extraCaFile/u)
    expect(() => resolve({ http: { extraCaFile: 'relative/ca.pem' } })).toThrow(/http.extraCaFile/u)
    expect(() => resolve({ http: { extraCaFile: 'C:\\ca\u0000.pem' } })).toThrow(/http.extraCaFile/u)
  })

  it('accepts null state.file and rejects malformed state paths', () => {
    expect(resolve({ state: { file: null } }).state.file.length).toBeGreaterThan(0)
    expect(() => resolve({ state: { file: 1 } })).toThrow(/state.file/u)
    expect(() => resolve({ state: { file: 'relative/state.json' } })).toThrow(/state.file/u)
    expect(() => resolve({ state: { file: 'C:\\state\u0000.json' } })).toThrow(/state.file/u)
  })
})

describe('endpoint rules reuse the shared module', () => {
  it('normalizes a per-endpoint base URL and rejects unsafe ones', () => {
    const resolved = resolve({ endpoints: [{ id: 'a', baseURL: 'https://api.example.com/v1/' }] })
    expect(resolved.endpoints[0]?.baseURL).toBe('https://api.example.com/v1')
    expect(() => resolve({ endpoints: [{ id: 'a', baseURL: 'https://user:pass@api.example.com' }] })).toThrow(
      /endpoints\[0\]\.baseURL must not contain credentials/u,
    )
    expect(() => resolve({ endpoints: [{ id: 'a', baseURL: 'https://api.example.com?x=1' }] })).toThrow(
      /endpoints\[0\]\.baseURL must not contain a query string/u,
    )
    expect(() => resolve({ endpoints: [{ id: 'a', baseURL: 'https://api.example.com#f' }] })).toThrow(
      /endpoints\[0\]\.baseURL must not contain a fragment/u,
    )
    expect(() => resolve({ endpoints: [{ id: 'a', baseURL: '/v1' }] })).toThrow(/endpoints\[0\]\.baseURL/u)
  })

  it('caps base URLs at the documented shared length', () => {
    const tooLong = 'https://api.example.com/' + 'x'.repeat(2_048)
    expect(() => resolve({ baseURL: tooLong })).toThrow(/baseURL must be at most 2048 characters/u)
    expect(() => resolve({ endpoints: [{ id: 'a', baseURL: tooLong }] })).toThrow(/endpoints\[0\]\.baseURL/u)
  })

  it('keeps the documented error messages for endpoint fields', () => {
    expect(() => resolve({ endpoints: [{ id: 'a', priority: 101 }] })).toThrow(
      /endpoints\[0\]\.priority must be between 0 and 100 \(got 101\)/u,
    )
    expect(() => resolve({ endpoints: [{ id: 'a', priority: 1.5 }] })).toThrow(/endpoints\[0\]\.priority must be an integer/u)
    expect(() => resolve({ endpoints: [{ id: 'a', dailyQuota: 0 }] })).toThrow(
      /endpoints\[0\]\.dailyQuota must be between 1 and 1000000/u,
    )
    expect(() => resolve({ endpoints: [{ id: 'bad id' }] })).toThrow(
      /endpoints\[0\]\.id must not contain whitespace or control characters/u,
    )
    expect(() => resolve({ endpoints: [{ id: 'a', apiKeyEnv: 'has-dash' }] })).toThrow(
      /endpoints\[0\]\.apiKeyEnv must be a POSIX-style environment variable name/u,
    )
  })

  it('does not accept ownership fields the composition config does not define', () => {
    // label/note belong to the pool document and the settings surface; the
    // composition entry rejects them loudly instead of ignoring a typo.
    expect(() => resolve({ endpoints: [{ id: 'a', label: 'primary' }] })).toThrow(/unknown configuration field/u)
  })
})

describe('same-account daily quota', () => {
  it('normalizes a mismatch to the minimum and warns once', () => {
    const warnings: string[] = []
    const config = resolveConfig(
      {
        endpoints: [
          { id: 'a1', account: 'shared', dailyQuota: 500 },
          { id: 'a2', account: 'shared', dailyQuota: 900 },
          { id: 'b1', account: 'solo', dailyQuota: 100 },
        ],
      },
      { env, warn: (message) => warnings.push(message) },
    )
    expect(config.endpoints.map((endpoint) => endpoint.dailyQuota)).toEqual([500, 500, 100])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('shared')
  })

  it('does not warn when same-account limits agree', () => {
    const warnings: string[] = []
    resolveConfig(
      {
        endpoints: [
          { id: 'a1', account: 'shared', dailyQuota: 500 },
          { id: 'a2', account: 'shared', dailyQuota: 500 },
        ],
      },
      { env, warn: (message) => warnings.push(message) },
    )
    expect(warnings).toEqual([])
  })
})

describe('toCoreConfig', () => {
  it('never contains credential references or secrets', () => {
    const config = resolve({ apiKeyEnv: 'ANYSEARCH_API_KEY', endpoints: [{ id: 'a', apiKeyEnv: 'MY_KEY' }] })
    const core = toCoreConfig(config)
    const serialized = JSON.stringify(core)
    expect(serialized).not.toContain('MY_KEY')
    expect(serialized).not.toContain('ANYSEARCH_API_KEY')
    expect(serialized).not.toContain('apiKeyEnv')
  })

  it('is lossless JSON and carries the endpoint identity fields', () => {
    const config = resolve({
      endpoints: [
        { id: 'a', baseURL: 'https://a.example.com', account: 'acc-a', dailyQuota: 10 },
        { id: 'b', baseURL: 'https://b.example.com', account: 'acc-b' },
      ],
    })
    const core = toCoreConfig(config)
    const roundTripped = JSON.parse(JSON.stringify(core)) as Record<string, unknown>
    expect(roundTripped).toEqual(core)
    const endpoints = core['endpoints'] as Array<Record<string, unknown>>
    expect(endpoints).toHaveLength(2)
    expect(endpoints[0]).toMatchObject({ id: 'a', baseURL: 'https://a.example.com', account: 'acc-a', dailyQuota: 10 })
    expect(endpoints[1]).toMatchObject({ id: 'b', account: 'acc-b' })
    expect(core['pool']).toBeDefined()
    expect(core['http']).toBeDefined()
  })

  it('forwards only the core recovery fields (the watchdog policy is host-only)', () => {
    const config = resolve({
      recovery: { failureRetry: false, failureRetryMs: 60_000, maxProbeConcurrency: 5 },
    })
    // The resolved config keeps the host policy...
    expect(config.recovery.failureRetry).toBe(false)
    expect(config.recovery.failureRetryMs).toBe(60_000)

    // ...but the core config does not: the core rejects unknown fields, and the
    // watchdog is driven by the host, so both keys must stay out of the DTO.
    expect(config.recovery.maxProbeConcurrency).toBe(5)
    expect(toCoreConfig(config)['recovery']).toEqual({
      mode: 'on-demand',
      intervalMs: 900_000,
      minProbeIntervalMs: 60_000,
      probeQuery: 'anysearch quota probe',
      probeMaxResults: 1,
      maxProbesPerRound: 1,
      maxProbeConcurrency: 5,
    })
    expect(JSON.stringify(toCoreConfig(config))).not.toContain('failureRetry')
  })

  it('projects the documented top-level sections without host-only keys', () => {
    const core = toCoreConfig(resolve({}))
    expect(Object.keys(core).sort()).toEqual(['endpoints', 'http', 'pool', 'quota', 'recovery', 'state'])
    // Credential references live in the host only.
    expect(JSON.stringify(core)).not.toContain('ANYSEARCH_API_KEY')
    expect(core['endpoints']).toEqual([
      {
        id: 'endpoint-1',
        baseURL: ANYSEARCH_DEFAULT_BASE_URL,
        account: 'endpoint-1',
        dailyQuota: 1000,
        priority: 0,
        weight: 1,
        requestsPerSecond: 10,
        enabled: true,
      },
    ])
  })

  it('supports searchRequestTimeoutMs / extractRequestTimeoutMs with legacy requestTimeoutMs fallback', () => {
    const defaults = resolve({})
    expect(defaults.pool.requestTimeoutMs).toBe(20_000)
    expect(defaults.pool.searchRequestTimeoutMs).toBe(20_000)
    expect(defaults.pool.extractRequestTimeoutMs).toBe(45_000)

    const legacy = resolve({ pool: { requestTimeoutMs: 12_000 } })
    expect(legacy.pool.searchRequestTimeoutMs).toBe(12_000)
    expect(legacy.pool.extractRequestTimeoutMs).toBe(12_000)

    const split = resolve({
      pool: { requestTimeoutMs: 12_000, searchRequestTimeoutMs: 15_000, extractRequestTimeoutMs: 50_000 },
    })
    expect(split.pool.searchRequestTimeoutMs).toBe(15_000)
    expect(split.pool.extractRequestTimeoutMs).toBe(50_000)
    expect(() => resolve({ pool: { extractRequestTimeoutMs: 55_000, operationBudgetMs: 55_000 } })).toThrow(
      /pool\.operationBudgetMs/u,
    )
  })
})
