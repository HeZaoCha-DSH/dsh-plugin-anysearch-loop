/**
 * Integration: real Rust core addon (native/<platform>-<arch>) against the
 * local mock AnySearch server.
 *
 * Covers the success wire path for search/extract/domains/sub-domains: request
 * shape, credential header handling, canonical projection of URL-less and
 * invalid-URL results, metadata, and the per-response quota hint.
 *
 * Skips with an explicit message until the addon is built.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMockServer, type MockServer } from '../../../tools/mock-anysearch/server.mjs'
import { loadNativeEngine } from '../../../src/native.js'
import type { NativeEngine } from '../../../src/native.js'
import { resolvedConfigFixture, type ConfigFixtureOptions } from '../../fixtures/config.js'
import { nativeArtifactStatus } from '../../support/native.js'

const nativeStatus = nativeArtifactStatus()

describe.skipIf(!nativeStatus.available)('native engine + mock AnySearch server', () => {
  let server: MockServer

  beforeAll(async () => {
    server = await createMockServer()
  })

  afterAll(async () => {
    await server.close()
  })

  /** Build an engine pointed at one mock endpoint. */
  function createEngine(options: ConfigFixtureOptions = {}, credentials?: Record<string, string>): NativeEngine {
    return loadNativeEngine(resolvedConfigFixture({ baseURL: server.url, ...options }), credentials)
  }

  it('runs a canonical search and records the expected wire request', async () => {
    server.clear()
    server.setScenario('success')
    const engine = createEngine()
    const result = await engine.search({ query: 'alpha' }, { requestId: 'req_it_search_1' })

    expect(result.endpointId).toBe('endpoint-1')
    expect(result.results).toHaveLength(3)
    expect(result.metadata.totalResults).toBe(3)
    expect(typeof result.metadata.searchTimeMs).toBe('number')

    const [record] = server.requests()
    expect(record, 'mock server must have received one request').toBeDefined()
    if (record === undefined) return
    expect(record.method).toBe('POST')
    expect(record.path).toBe('/v1/search')
    expect(record.headers['content-type']).toBe('application/json')
    expect(record.authorization.scheme).toBe('none')
    expect(record.body).toMatchObject({ query: 'alpha' })
  })

  it('sends maxResults as max_results and vertical fields unchanged', async () => {
    server.clear()
    server.setScenario('success-multi')
    const engine = createEngine()
    const result = await engine.search(
      { query: 'beta', maxResults: 3, tag: 'web.general', params: { freshness: 'day' }, zone: 'intl', language: 'en' },
      { requestId: 'req_it_search_2' },
    )
    expect(result.results.length).toBeGreaterThan(0)

    const [record] = server.requests()
    expect(record?.body).toMatchObject({
      query: 'beta',
      max_results: 3,
      tag: 'web.general',
      params: { freshness: 'day' },
      zone: 'intl',
      language: 'en',
    })
  })

  it('sends a bearer token when a credential is configured and never echoes it', async () => {
    server.clear()
    server.setScenario('success')
    const engine = createEngine({}, { 'endpoint-1': 'mock-secret-api-key' })
    const result = await engine.search({ query: 'gamma' }, { requestId: 'req_it_search_3' })

    const [record] = server.requests()
    expect(record?.authorization.scheme).toBe('bearer')
    expect(JSON.stringify(result)).not.toContain('mock-secret-api-key')
  })

  it('returns an empty canonical result for empty results and keeps the quota hint', async () => {
    server.clear()
    server.setScenario('success-empty')
    const engine = createEngine()
    const result = await engine.search({ query: 'nothing' }, { requestId: 'req_it_empty' })
    expect(result.results).toEqual([])
    expect(result.metadata.totalResults).toBe(0)
    expect(result.quota.confidence).toBe('estimated')
    expect(result.quota.account).toBe('endpoint-1')
  })

  it('keeps URL-less structured results and counts them', async () => {
    server.clear()
    server.setScenario('success-url-less')
    const engine = createEngine()
    const result = await engine.search({ query: 'structured' }, { requestId: 'req_it_urlless' })
    expect(result.results).toHaveLength(3)
    expect(result.results.filter((item) => item.url === undefined)).toHaveLength(2)
    expect(result.metadata.urlLessResults).toBe(2)
  })

  it('drops results whose URL is not absolute HTTP(S) and reports the count', async () => {
    server.clear()
    server.setScenario('success-invalid-url')
    const engine = createEngine()
    const result = await engine.search({ query: 'invalid' }, { requestId: 'req_it_invalid' })
    expect(result.results).toHaveLength(1)
    expect(result.metadata.droppedInvalidUrlResults).toBe(2)
    for (const item of result.results) {
      if (item.url !== undefined) expect(item.url.startsWith('https://')).toBe(true)
    }
  })

  it('extracts one URL with title and cleaned content', async () => {
    server.clear()
    server.setScenario('success')
    const engine = createEngine()
    const result = await engine.extract({ url: 'https://example.com/alpha' }, { requestId: 'req_it_extract' })
    expect(result.url).toBe('https://example.com/alpha')
    expect(result.title).toBe('Alpha article')
    expect(result.content.length).toBeGreaterThan(0)

    const [record] = server.requests()
    expect(record?.path).toBe('/v1/extract')
    expect(record?.body).toEqual({ url: 'https://example.com/alpha' })
  })

  it('lists domains without charging quota', async () => {
    server.clear()
    server.setScenario('success')
    const engine = createEngine()
    const result = await engine.listDomains({ requestId: 'req_it_domains' })
    expect(result.domains.map((domain) => domain.domain)).toEqual(['web', 'news'])
    const [record] = server.requests()
    expect(record?.method).toBe('GET')
    expect(record?.path).toBe('/v1/domains')
  })

  it('reads sub-domain capabilities with repeated domain query parameters', async () => {
    server.clear()
    server.setScenario('success')
    const engine = createEngine()
    const result = await engine.getSubDomains(['web', 'news'], { requestId: 'req_it_subdomains' })
    expect(result.domains).toHaveLength(2)
    const web = result.domains[0]
    expect(web?.subDomains[0]?.params['freshness']?.required).toBe(true)

    const requests = server.requests()
    expect(requests).toHaveLength(1)
    const [record] = requests
    expect(record?.path).toBe('/v1/sub-domains')
    expect(record?.query['domain']).toBe('news')
  })

  it('keeps descriptions and ordering for capability output', async () => {
    server.clear()
    server.setScenario('success')
    const engine = createEngine()
    const result = await engine.getSubDomains(['web'], { requestId: 'req_it_subdomains_2' })
    const domain = result.domains[0]
    expect(domain?.description).toBe('General web search')
    const subDomains = domain?.subDomains ?? []
    expect(subDomains.map((subDomain) => subDomain.subDomain)).toEqual(['web.general', 'web.images'])
  })
})
