/**
 * Unit: provider helpers reuse the shared host utilities.
 *
 * HOST-001 Phase 2 deduplication. `hasSourceURL` and the error-normalization
 * wrapper used to be copied privately into both providers; the tests pin that
 * the shared implementations are the ones in use, without changing behaviour.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AnySearchError, type SearchResult } from '../../src/engine.js'
import { normalizeEngineError } from '../../src/errors.js'
import { mapAnySearchResponse, mapAnySearchResult } from '../../src/provider.js'
import { hasSourceURL } from '../../src/tools/shared.js'

/** Minimal canonical search result for provider mapping. */
function searchResult(results: SearchResult['results']): SearchResult {
  return {
    endpointId: 'key-1',
    results,
    metadata: { totalResults: results.length, searchTimeMs: 1 },
    quota: {
      account: 'key-1',
      limit: 10,
      used: 1,
      estimatedRemaining: 9,
      confidence: 'estimated',
      resetAt: '2026-11-08T00:00:00Z',
    },
  }
}

describe('provider/source helpers are shared, not duplicated', () => {
  it('filters provider sources with the same predicate the tools use', () => {
    const results = [
      { title: 'citeable', url: 'https://example.com/a' },
      { title: 'missing url' },
      { title: 'empty url', url: '' },
      { title: 'second citeable', url: 'https://example.com/b', snippet: ' snippet ' },
    ]
    expect(results.filter(hasSourceURL)).toHaveLength(2)
    expect(mapAnySearchResponse(searchResult(results)).sources).toEqual([
      { url: 'https://example.com/a', title: 'citeable' },
      { url: 'https://example.com/b', title: 'second citeable', snippet: 'snippet' },
    ])
  })

  it('keeps the exported single-result mapper defensive for a missing URL', () => {
    expect(() => mapAnySearchResult({ title: 'no url' })).toThrowError(TypeError)
  })

  it('normalizes at the provider boundary through normalizeEngineError', () => {
    const plain = new Error('native exploded')
    const normalized = normalizeEngineError(plain, 'AnySearch search failed')
    expect(normalized).toBeInstanceOf(AnySearchError)
    expect(normalized.code).toBe('internal')

    const already = new AnySearchError('timeout', { code: 'timeout' })
    expect(normalizeEngineError(already, 'fallback')).toBe(already)
  })

  it('keeps the private copies out of the provider sources', () => {
    for (const file of ['src/provider.ts', 'src/fetch-provider.ts']) {
      const source = readFileSync(join(process.cwd(), file), 'utf8')
      expect(source, `${file} must not re-declare hasSourceURL`).not.toContain('function hasSourceURL')
      expect(source, `${file} must not re-declare normalize()`).not.toContain('function normalize(')
      expect(source, `${file} must import normalizeEngineError`).toContain('normalizeEngineError')
    }
    expect(readFileSync(join(process.cwd(), 'src/provider.ts'), 'utf8')).toContain("from './tools/shared.js'")
  })
})
