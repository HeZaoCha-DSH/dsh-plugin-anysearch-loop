/**
 * AnySearch implementation of the DSH web fetch provider seam (`ctx.web`).
 *
 * The Extract API returns cleaned page text; it is normalized to a 200 text
 * result exactly like the upstream plugin. Failures map to `WebError`
 * (`WEB_ABORTED` for cancellation, `WEB_FETCH_TIMEOUT` for timeouts, otherwise
 * `WEB_PROVIDER_ERROR`).
 */

import { randomUUID } from 'node:crypto'
import {
  WebError,
  type WebFetchProvider,
  type WebFetchRequest,
  type WebFetchResult,
} from '@deepseek-ai/dsh-web'
import {
  AnySearchError,
  type Engine,
  type ExtractResult,
} from './engine.js'
import { toAnySearchError, toWebError } from './errors.js'

/** Stable fetch-provider id selected through `ctx.web`. */
export const ANYSEARCH_FETCH_PROVIDER_ID = 'anysearch'

/** Fetch provider backed by the shared AnySearch engine. */
export class AnySearchFetchProvider implements WebFetchProvider {
  readonly id: string

  private readonly engine: Engine

  constructor(engine: Engine, id: string = ANYSEARCH_FETCH_PROVIDER_ID) {
    this.engine = engine
    this.id = id
  }

  /** Cheap local usability check; never performs network calls. */
  available(): boolean {
    return true
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    try {
      const result = await this.engine.extract(
        { url: request.url },
        { requestId: randomUUID(), ...signal === undefined ? {} : { signal } },
      )
      return mapAnySearchExtractResponse(result)
    } catch (error) {
      throw toWebError(normalize(error), 'fetch')
    }
  }
}

/**
 * Create the AnySearch fetch provider for `ctx.web.registerFetchProvider`.
 *
 * @param engine - engine implementation (native in production, fake in tests).
 * @param id - provider id; defaults to {@link ANYSEARCH_FETCH_PROVIDER_ID}.
 * @returns a `WebFetchProvider`.
 */
export function createFetchProvider(engine: Engine, id: string = ANYSEARCH_FETCH_PROVIDER_ID): WebFetchProvider {
  return new AnySearchFetchProvider(engine, id)
}

/** Map cleaned Extract output into the provider-neutral fetch result. */
export function mapAnySearchExtractResponse(response: ExtractResult): WebFetchResult {
  return {
    url: response.url,
    statusCode: 200,
    body: { kind: 'text', content: response.content },
    truncated: false,
  }
}

function normalize(error: unknown): AnySearchError {
  try {
    return toAnySearchError(error)
  } catch (mappingError) {
    return new AnySearchError('AnySearch fetch failed', {
      code: 'internal',
      cause: mappingError instanceof Error ? mappingError : error,
    })
  }
}

// Re-exported so callers can catch the seam error type without importing dsh-web directly.
export { WebError }
