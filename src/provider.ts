/**
 * AnySearch implementation of the DSH web search provider seam (`ctx.web`).
 *
 * Mapping and error semantics match the upstream `@anysearch/anysearch-dsh`
 * provider: sources always carry a URL, titles/snippets are trimmed and omitted
 * when empty, `truncated` is false (the seam owns the `maxResults` cap), and
 * failures become `WebError` (`WEB_ABORTED` for cancellation, otherwise
 * `WEB_PROVIDER_ERROR`).
 */

import { randomUUID } from 'node:crypto'
import {
  WebError,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
  type WebSearchSource,
} from '@deepseek-ai/dsh-web'
import {
  AnySearchError,
  type Engine,
  type SearchResult,
  type SearchResultItem,
} from './engine.js'
import { toAnySearchError, toWebError } from './errors.js'

/** Stable provider id selected through `ctx.web`. */
export const ANYSEARCH_PROVIDER_ID = 'anysearch'

/** Search provider backed by the shared AnySearch engine. */
export class AnySearchWebProvider implements WebSearchProvider {
  readonly id: string

  private readonly engine: Engine

  constructor(engine: Engine, id: string = ANYSEARCH_PROVIDER_ID) {
    this.engine = engine
    this.id = id
  }

  /** Cheap local usability check; never performs network calls. */
  available(): boolean {
    return true
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    try {
      const result = await this.engine.search(
        {
          query: request.query,
          ...request.maxResults === undefined ? {} : { maxResults: request.maxResults },
        },
        { requestId: randomUUID(), ...signal === undefined ? {} : { signal } },
      )
      return mapAnySearchResponse(result)
    } catch (error) {
      throw toWebError(normalize(error), 'search')
    }
  }
}

/**
 * Create the AnySearch search provider for `ctx.web.registerSearchProvider`.
 *
 * @param engine - engine implementation (native in production, fake in tests).
 * @param id - provider id; defaults to {@link ANYSEARCH_PROVIDER_ID}.
 * @returns a `WebSearchProvider`.
 */
export function createSearchProvider(engine: Engine, id: string = ANYSEARCH_PROVIDER_ID): WebSearchProvider {
  return new AnySearchWebProvider(engine, id)
}

/** Map a validated AnySearch result into the provider-neutral web source. */
export function mapAnySearchResult(result: SearchResultItem): WebSearchSource {
  if (result.url === undefined) throw new TypeError('AnySearch web source must have a URL')
  const title = result.title.trim()
  const snippet = result.snippet?.trim()
  return {
    url: result.url,
    ...title.length > 0 ? { title } : {},
    ...snippet !== undefined && snippet.length > 0 ? { snippet } : {},
  }
}

/** Map a validated AnySearch response into the provider-neutral result. */
export function mapAnySearchResponse(response: SearchResult): WebSearchResult {
  return {
    sources: response.results.filter(hasSourceURL).map(mapAnySearchResult),
    truncated: false,
  }
}

function hasSourceURL(result: SearchResultItem): result is SearchResultItem & { url: string } {
  return result.url !== undefined && result.url.length > 0
}

function normalize(error: unknown): AnySearchError {
  try {
    return toAnySearchError(error)
  } catch (mappingError) {
    // Defensive: a mapping failure must still surface as a WebError below.
    return new AnySearchError('AnySearch search failed', {
      code: 'internal',
      cause: mappingError instanceof Error ? mappingError : error,
    })
  }
}

// Re-exported so callers can catch the seam error type without importing dsh-web directly.
export { WebError }
