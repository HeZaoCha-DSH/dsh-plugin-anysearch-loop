/**
 * Small helpers shared by the model-facing AnySearch tools.
 */

import type {
  Engine,
  EngineCallContext,
  SearchResult,
  SearchResultItem,
} from '../engine.js'

/** Minimal structural view of a DSH `ToolRunContext` used by the tools. */
export interface ToolExecutionLike {
  readonly callId: unknown
  readonly signal: AbortSignal
}

/** Build the engine call context from one tool execution. */
export function toolEngineContext(exec: ToolExecutionLike): EngineCallContext {
  return {
    requestId: String(exec.callId),
    signal: exec.signal,
  }
}

/**
 * Number of configured endpoints, when the engine exposes the renderer hint.
 *
 * The frozen `Engine` interface does not include it, so fake engines and future
 * bindings default to one endpoint and therefore never render an endpoint line.
 */
export function engineEndpointCount(engine: Engine): number {
  const count = (engine as { endpointCount?: unknown }).endpointCount
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 1
}

/**
 * Renderer line for one result's endpoint id.
 *
 * The tool-surface contract appends `Endpoint: <id>` only when more than one
 * endpoint is configured, so a single-endpoint deployment keeps the upstream
 * render text byte-for-byte.
 */
export function endpointLine(endpointId: string | undefined, endpointCount: number): string | undefined {
  return endpointId !== undefined && endpointCount > 1 ? `Endpoint: ${endpointId}` : undefined
}

/** Whether a canonical result has a citeable web source URL. */
export function hasSourceURL(result: SearchResultItem): result is SearchResultItem & { url: string } {
  return result.url !== undefined && result.url.length > 0
}

/**
 * Host of one source URL, or `undefined` when it is not a parseable absolute URL.
 *
 * Renderers must not throw on an upstream-supplied URL: a malformed value is
 * rendered as a URL-less structured result instead (the native payload validator
 * already drops invalid URLs; this is the final display guard).
 */
export function sourceHost(value: string): string | undefined {
  try {
    return new URL(value).hostname
  } catch {
    return undefined
  }
}

/** Detect content that may be rendered for the model under the current includeContent policy. */
export function hasRenderableContent(results: readonly SearchResultItem[], includeContent: boolean): boolean {
  return results.some(
    (item) =>
      item.content !== undefined &&
      item.content.length > 0 &&
      (includeContent || item.url === undefined || item.url.length === 0),
  )
}

/** Re-exported for tool formatters that accept a full search result envelope. */
export type { SearchResult }
