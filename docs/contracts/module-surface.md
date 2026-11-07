# TypeScript Module Surface (v1)

These export names are the stable seam between the plugin entry, the providers/tools, and the test harness. Do not rename without updating this file and notifying the Lead.

## §src/index.ts§

~~~ts
export const name = 'web-search-anysearch-loop'
export const inject = ['web', 'credentials', 'systemPrompt', 'tools']
export const Config // Schemastery schema
export function apply(ctx: Context, config: unknown): void

// Additive test/integration seam: register providers/tools/effects with an
// already-constructed Engine (native, fake, or sidecar) without loading .node.
export interface ApplyWithEngineOptions {
  intervalTimer?: boolean
  registerFetchFallback?: boolean
}
export function applyWithEngine(
  ctx: Context,
  resolved: ResolvedConfig,
  engine: Engine,
  options?: ApplyWithEngineOptions,
): void
~~~

§apply§ loads the native engine and delegates to §applyWithEngine§.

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

§toCoreConfig§ returns the exact object in §docs/contracts/core-config-json.md§.

## §src/native.ts§

~~~ts
export const NATIVE_MODULE_PATH: string // resolved path; may not exist before build
export class NativeUnavailableError extends Error {}
export interface NativeCore { ... }     // napi-rs generated class shape
export function loadNativeCore(configJson: string): NativeCore
export interface NativeEngineOptions {
  config: ResolvedConfig
  credentials: Record<string, string> | (() => Promise<Record<string, string | undefined>>)
}
export interface NativeEngine extends Engine {
  /** Number of enabled endpoints; renderer-only hint, not part of Engine. */
  readonly endpointCount: number
}
export function createNativeEngine(options: NativeEngineOptions): NativeEngine
export function loadNativeEngine(
  config: ResolvedConfig | string,
  credentials?: Record<string, string>,
): NativeEngine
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

Tests inspect registered definitions through §ctx.tools.get(name)§ after §applyWithEngine§ or the registrars.

## §src/limits.ts§

~~~ts
export const ANYSEARCH_TOOL_TIMEOUT_MS = 60_000
export const ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS = 20_000
export const DEFAULT_MAX_RENDERED_CONTENT_CHARS = 12_000
export const MAX_BATCH_SEARCH_ITEMS = 5
export const MAX_CAPABILITY_DOMAINS = 5
export const MAX_SEARCH_RESULTS = 20
export const MAX_NATIVE_ERROR_MESSAGE_CHARS = 2_000
export const FORBIDDEN_JSON_KEYS: ReadonlySet<string>
~~~

### Key pool (settings page)

`src/pool-schema.ts` (shared with the browser half), `src/pool-store.ts`,
`src/pool-api.ts` and `src/client/index.ts` (compiled into `client.js`).

~~~ts
export const POOL_STRATEGIES / POOL_LIMITS
export function validatePoolDocument(input: unknown): { ok: true; document } | { ok: false; fields }
export class PoolStore { read(); write(document); fingerprint(); hasEndpoints() }
export function createPoolHandler(deps): (req, res) => Promise<void>
export function rejectionFor(request, connection): number | undefined
export { describeReferences, withPoolSettings, poolSettingsSignature }
~~~

HTTP surface (mounted through `webServer` as a prefix route, guarded by the
same admission fence the kernel applies to `/api`):

| Route | Purpose |
|---|---|
| `GET /api/anysearch-loop/pool` | current document, reference states, limits |
| `POST /api/anysearch-loop/pool` | validate + persist; 400 field errors, 409 stale revision |
| `POST /api/anysearch-loop/key` | write one API key through `ctx.credentials.set`; never echoed back |
| `POST /api/anysearch-loop/key/remove` | `ctx.credentials.unset`; the endpoint falls back to anonymous |
| `GET /api/anysearch-loop/telemetry` | per-endpoint counters, percentiles and the recent call ring |

Credential rules: the page may **write** a key but never read one back. Presence
is answered with `credentials.describe(ref).configured`, which has no value slot,
so the plaintext never enters memory to render a badge.

The browser half (`client.js`, built by `scripts/build-client.mjs`) registers a
`settings.section` with id `anysearch-loop`; it carries no key material and no
polling timers.

`FORBIDDEN_JSON_KEYS` is the single source of truth for reserved parameter
names (`__proto__`, `prototype`, `constructor`): `src/tools/search.ts` and
`src/native-engine.ts` both reject them, and the set must not be duplicated
per module again.

## Ownership

- §ts-plugin§ owns these files.
- §qa-tests§ imports them; any mismatch is a bug in the implementation, not an excuse to fork the contract.
- §rust-core§ must accept §core-config-json.md§ exactly.
- §Lead§ updates this file before a rename.
