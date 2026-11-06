# TypeScript Module Surface (v1)

These export names are the stable seam between the plugin entry, the providers/tools, and the test harness. Do not rename without updating this file and notifying the Lead.

## §src/index.ts§

~~~ts
export const name = 'web-search-anysearch-loop'
export const inject = ['web', 'credentials', 'systemPrompt', 'tools']
export const Config // Schemastery schema
export function apply(ctx: Context, config: unknown): void
~~~

## §src/config.ts§

~~~ts
export const Config // Schemastery schema
export interface ResolvedEndpoint {
  id: string
  baseURL: string
  apiKeyEnv: string
  account: string
  dailyQuota: number
  priority: number
  weight: number
  requestsPerSecond: number
  enabled: boolean
}
export interface ResolvedConfig {
  providerId: string
  fetchProviderId: string
  maxRenderedContentChars: number
  endpoints: ResolvedEndpoint[]
  pool: { ... }
  recovery: { ... }
  quota: { ... }
  state: { ... }
  http: { ... }
}
export function resolveConfig(config: unknown): ResolvedConfig
export function toCoreConfig(config: ResolvedConfig): Record<string, unknown>
~~~

§toCoreConfig§ returns the secret-free JSON object passed to §AnySearchCore§.

## §src/native.ts§

~~~ts
export const NATIVE_MODULE_PATH: string // resolved path; may not exist before build
export interface NativeCore { ... }     // napi-rs generated class shape
export function loadNativeCore(configJson: string): NativeCore
export interface NativeEngineOptions {
  config: ResolvedConfig
  credentials: Record<string, string> | (() => Promise<Record<string, string | undefined>>)
}
export function createNativeEngine(options: NativeEngineOptions): Engine
export function loadNativeEngine(
  config: ResolvedConfig | string,
  credentials?: Record<string, string>,
): Engine
~~~

Tests may use §loadNativeEngine(config, staticCredentials)§; production uses §createNativeEngine§ with a credential resolver. If the native artifact is absent, §loadNativeEngine§ throws §NativeUnavailableError§ with the expected path; integration tests skip on that error.

## §src/errors.ts§

~~~ts
export function toAnySearchError(error: unknown): AnySearchError
export function mapNativeError(error: unknown): AnySearchError // alias
export function toWebError(error: AnySearchError, operation: 'search' | 'fetch'): WebError
~~~

## §src/provider.ts§

~~~ts
export const ANYSEARCH_PROVIDER_ID = 'anysearch'
export class AnySearchWebProvider implements WebSearchProvider {
  constructor(engine: Engine, id?: string)
}
export function createSearchProvider(engine: Engine, id?: string): WebSearchProvider
~~~

## §src/fetch-provider.ts§

~~~ts
export const ANYSEARCH_FETCH_PROVIDER_ID = 'anysearch'
export class AnySearchFetchProvider implements WebFetchProvider {
  constructor(engine: Engine, id?: string)
}
export function createFetchProvider(engine: Engine, id?: string): WebFetchProvider
~~~

## §src/tools/*.ts§

~~~ts
export const ANYSEARCH_SEARCH_TOOL_NAME = 'anysearch_search'
export const ANYSEARCH_BATCH_SEARCH_TOOL_NAME = 'anysearch_batch_search'
export const ANYSEARCH_CAPABILITIES_TOOL_NAME = 'anysearch_capabilities'
export const ANYSEARCH_QUOTA_TOOL_NAME = 'anysearch_quota'

export function registerAdvancedSearchTool(ctx: Context, engine: Engine, maxRenderedContentChars: number): void
export function registerBatchSearchTool(ctx: Context, engine: Engine, maxRenderedContentChars: number): void
export function registerCapabilitiesTool(ctx: Context, engine: Engine): void
export function registerQuotaTool(ctx: Context, engine: Engine): void
~~~

Tests inspect registered definitions through §ctx.tools.get(name)§ after §apply§ or the registrars.

## §src/limits.ts§

~~~ts
export const ANYSEARCH_TOOL_TIMEOUT_MS = 60_000
export const ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS = 20_000
export const DEFAULT_MAX_RENDERED_CONTENT_CHARS = 12_000
export const MAX_BATCH_SEARCH_ITEMS = 5
export const MAX_CAPABILITY_DOMAINS = 5
~~~

## Ownership

- §ts-plugin§ owns these files.
- §qa-tests§ imports them; any mismatch is a bug in the implementation, not an excuse to fork the contract.
- §Lead§ updates this file before a rename.
