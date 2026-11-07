# TypeScript Module Surface (v1)

These export names are the stable seam between the plugin entry, the providers/tools, and the test harness. Do not rename without updating this file and notifying the Lead.

## §src/index.ts§

Frozen public surface. ARCH-3 landed: the file is a 32-line re-export entry; the
assembly lives in §src/bootstrap.ts§.

~~~ts
// values re-exported from ./bootstrap.js
export const name = 'web-search-anysearch-loop'
export const inject = ['web', 'credentials', 'systemPrompt', 'tools']
export function apply(ctx: Context, config: unknown): void
export function applyWithEngine(ctx: Context, resolved: ResolvedConfig, engine: Engine, options?: ApplyWithEngineOptions): void
export function describeReferences(ctx: Context, names: readonly string[]): Promise<PoolReferenceState[]>
export function poolSettingsSignature(settings: PoolSettingsView | undefined): string | undefined
export function readDailyCounters(file: string): DailyCounters | undefined
export function removeCredential(service: unknown, reference: string): Promise<void>
export function withPoolSettings(settings: PoolSettingsView | undefined, resolved: ResolvedConfig): ResolvedConfig
export function writeCredential(service: unknown, reference: string, value: string): Promise<void>
// types re-exported from ./bootstrap.js
export interface ApplyWithEngineOptions { intervalTimer?: boolean; registerFetchFallback?: boolean }
export interface CredentialWriteService

// re-exported from ./config.js
export const Config // Schemastery schema
export function resolveConfig(config: unknown): ResolvedConfig
export function toCoreConfig(config: ResolvedConfig): Record<string, unknown>
export interface ResolvedConfig / ResolvedEndpoint

// re-exported from ./engine.js
export class AnySearchError
export interface Engine
~~~

§apply§ resolves configuration, builds the effective pool/engine and delegates
registration to §applyWithEngine§. The export list above is the real
`lib/index.*` surface and is asserted by `scripts/test-dsh-contract.mjs`.

### §src/bootstrap.ts§ **[已实现]**

Composition root (ARCH-3): configuration, key pool (`PoolService`), engine
holder (`SwappableEngine`), telemetry decorator (`ObservableEngine` +
`TelemetryPersister`), HTTP route (`createPoolHandler`) and the lifecycle
effect. It exports the frozen surface re-exported by `src/index.ts` and keeps
tests injectable through the `applyWithEngine` seam; it performs no synchronous
filesystem I/O (the one load-time counter read lives in `src/telemetry-file.ts`).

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

## §src/endpoint-rules.ts§ **[已实现]**

Single source of truth for endpoint rules; dependency-free (imported by the
browser half through `src/pool-schema.ts`, so no Node builtins, no Cordis).

~~~ts
export const ENDPOINT_LIMITS = {
  maxEndpoints: 32, maxIdChars: 64, maxAccountChars: 128,
  maxBaseURLChars: 2048, maxLabelChars: 64, maxNoteChars: 200,
  maxDailyQuota: 1_000_000,
}
export const ENDPOINT_PRIORITY_RANGE = { min: 0, max: 100 }
export const ENDPOINT_DAILY_QUOTA_RANGE = { min: 1, max: 1_000_000 }
export const CREDENTIAL_REFERENCE_PATTERN // POSIX env-name regex
export interface EndpointRow { id: string; apiKeyEnv: string; account?: string; baseURL?: string; dailyQuota?: number; priority?: number; label?: string; note?: string; enabled?: boolean }
export function hasControlCharacter(value: string): boolean
export function hasWhitespaceOrControlCharacter(value: string): boolean
export function containsKeyMaterial(value: string): boolean
export function validateEndpointId(value: unknown): RuleResult<string>
export function validateCredentialReference(value: unknown): RuleResult<string>
export function validateAccount(value: unknown): RuleResult<string>
export function normalizeBaseURL(value: unknown): RuleResult<string>
export function validatePriority(value: unknown): RuleResult<number>
export function validateDailyQuota(value: unknown): RuleResult<number>
export function validateLabel(value: unknown): RuleResult<string>
export function validateNote(value: unknown): RuleResult<string>
export function validateEnabled(value: unknown): RuleResult<boolean>
export function parseEndpointRow(input: unknown): EndpointRowResult
~~~

`parseEndpointRow` returns every field-level issue (or the normalized row) so the
pool document can report per-cell errors and the settings surface can drop
unusable rows. Callers keep only their own orchestration: `config.ts` throws for
composition config, `pool-schema.ts` maps issues to `fields[]`, `settings.ts`
drops rows. Do not re-declare a bound/regex/URL rule outside this module.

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

## §src/engine-holder.ts§ **[已实现]**

~~~ts
export interface SwappableEngineOptions {
  initial: Engine
  signature: () => string | undefined   // undefined = no settings surface, no rebuilds
  build: () => Promise<Engine>
  rebuildPrevious?: () => Promise<Engine>
  onSwapError?: (error: unknown) => void
}
export class SwappableEngine implements Engine {
  constructor(options: SwappableEngineOptions)
  readonly endpointCount: number
  // Engine methods delegate to the current engine after `ready()`
}
~~~

§ready()§ awaits the pool service's async `refresh()` (ARCH-2), compares the
cached signature and serializes one rebuild at a time. A failed rebuild falls
back to the previous configuration; `shutdown()` marks the holder disposed so a
late settings change cannot rebuild after unload.

## §src/observable-engine.ts§ **[已实现]**

~~~ts
export interface ObservableEngineFailure {
  event: 'flush' | 'record'
  code: string        // AnySearchError code or 'internal'
  message: string     // bounded, control-character-free
}
export interface ObservableEngineOptions {
  inner: Engine
  telemetry: TelemetryStore
  now?: () => number
  onFlush?: () => void | Promise<void>   // awaited by flush()/shutdown()
  onRecord?: () => void                  // fire-and-forget nudge (never throws through)
  onFailure?: (failure: ObservableEngineFailure) => void
}
export class ObservableEngine implements Engine
~~~

`quotaSnapshot` is deliberately not recorded (a diagnostic/probe read must not
appear as traffic). Failures are rethrown unchanged; only safe routing facts are
recorded. `onFlush` returning a Promise is awaited before `flush()`/`shutdown()`
settles.

## §src/telemetry.ts§ / §src/telemetry-persister.ts§ / §src/telemetry-file.ts§ **[已实现]**

~~~ts
export class TelemetryStore {
  constructor(daily?: DailyCounters)
  record(entry: CallRecord): void
  snapshot(endpointId?: string): TelemetrySnapshot
  dailyCounters(): DailyCounters
  reset(endpointId: string): void
}
export const RECORDS_PER_ENDPOINT = 30
export const MAX_TRACKED_ENDPOINTS = 64
export const UNATTRIBUTED = 'unattributed'

export class TelemetryPersister {
  constructor(file: string, snapshot: () => DailyCounters, options?: { warn?: (m: string) => void; write?: TelemetryWrite })
  schedule(): void            // request path: no I/O, coalesces
  flush(): Promise<void>      // shutdown path: awaits the latest write
  pending(): boolean
}

// src/telemetry-file.ts: the only load-time synchronous read (startup counter
// restore, once before the fiber serves a request). Request-path modules must
// not import it directly; bootstrap wires it.
export function readDailyCounters(file: string): DailyCounters | undefined
~~~

Bounds: 30 records/endpoint and 64 endpoints; ids/request ids are trimmed to 64
printable characters. Records carry routing facts only (operation, endpoint id,
latency, attempts, error code, HTTP status, upstream request id, result count) —
never query text, URLs, response bodies or key material. Persistence is atomic
(unique temp file + rename) and failure is reported once per drain via `warn`,
never failing a request or shutdown.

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

Contract: §docs/contracts/pool-document.md§. `src/pool-schema.ts` (shared with
the browser half), `src/pool-store.ts`, `src/pool-service.ts`,
`src/pool-api.ts` and `src/client/**` (compiled into `client.js`).

~~~ts
// src/pool-schema.ts — v2 [已实现]
export const POOL_STRATEGIES / POOL_LIMITS // POOL_LIMITS derives from ENDPOINT_LIMITS (single source)
export const POOL_DOCUMENT_VERSION = 2
export interface PoolEndpoint { id; apiKeyEnv; account?; baseURL?; dailyQuota?; priority?; label?; note?; enabled? }
export interface PoolDocument { version: number; revision: number; strategy: PoolStrategy; endpoints: PoolEndpoint[] }
export interface PoolView { version; revision; strategy; endpoints; refs; limits; warnings }
export function validatePoolDocument(input: unknown): { ok: true; document } | { ok: false; fields }
export function emptyPoolDocument(): PoolDocument

// src/pool-store.ts — durable document [已实现]; sync reads only at startup/inspection
export class PoolStore {
  readonly file: string
  read(): PoolDocument; readAsync(): Promise<PoolDocument>
  inspectAsync(): Promise<PoolInspection> // ok | missing | corrupt + fingerprint
  hasEndpoints(): boolean; hasEndpointsAsync(): Promise<boolean>
  write(document: PoolDocument): PoolDocument        // sync, startup/test only
  writeAsync(document: PoolDocument): Promise<PoolDocument> // settings save path
  fingerprint(): string; fingerprintAsync(): Promise<string>
  currentWarnings(): string[]
}
export const MAX_POOL_DOCUMENT_BYTES = 256 * 1024
export function defaultPoolFile(dshHome: string): string

// src/pool-service.ts — effective pool [已实现：ARCH-2]
export class PoolService {
  constructor(options: { store: PoolStore; composition: PoolComposition; readSettings?; now?; refreshIntervalMs?; warn? })
  readonly refreshIntervalMs: number       // default DEFAULT_POOL_REFRESH_MS = 1000
  document(): PoolDocument                 // last good snapshot (detached copy)
  resolve(): PoolResolution                // { source: 'pool'|'settings'|'composition', revision, strategy, endpoints, view }
  view(): PoolSettingsView | undefined     // overlay for withPoolSettings; undefined = keep composition
  signature(): string                      // pure memory read; changes on save/external write
  warnings(): string[]
  refresh(maxAgeMs?: number): Promise<boolean> // async TTL inspection; never throws
  save(document: PoolDocument): Promise<PoolSaveResult> // CAS on document.revision, serialized
  onDidChange(listener: (resolution: PoolResolution) => void): () => void
  dispose(): void
}

// src/pool-api.ts
export function createPoolHandler(deps): (req, res) => Promise<void>
export function rejectionFor(request, connection): number | undefined

// src/index.ts
export { describeReferences, withPoolSettings, poolSettingsSignature }
~~~

Source priority (computed only by `PoolService`, see pool-document.md §4):
`pool.json` with ≥1 endpoint → `ctx.anysearchPool` → composition `endpoints` →
top-level default endpoint. An empty/missing pool file falls back; it never
means "no endpoints".

Concurrency and persistence:

- `POST /pool` carries the current `revision`; mismatch → `409 conflict` with
  the current revision. In-process saves are serialized; every write is atomic
  (unique temp file + rename) and bumps `revision`.
- The request path never calls synchronous FS. `SwappableEngine.ready()` awaits
  `PoolService.refresh()` (TTL ≈1s) before comparing the signature, so a save
  applies on the next operation and an external CLI write is observed after the
  TTL.
- A corrupt/invalid/`version > 2` document keeps the previous good snapshot and
  surfaces `warnings[]`; it is never silently trusted or overwritten.
- The file holds credential references and operator metadata only. Key values
  travel only through `ctx.credentials.set`; presence is reported as a boolean.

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

The browser half (`src/client/index.ts`, `page.ts`, `fields.ts`, `styles.ts`,
`i18n.ts`, built by `scripts/build-client.mjs` with an explicit module list into
`client.js`) registers a `settings.section` with id `anysearch-loop`; it carries
no key material, no polling timers and must stay ≤64,000 bytes. The page renders
the attribution fields `account`, `baseURL`, `label`, `dailyQuota`, `priority`,
`enabled` plus the key write/remove actions; `baseURL`/`priority` are
**[待实现核对]** until the ARCH-5 field work lands.

`FORBIDDEN_JSON_KEYS` is the single source of truth for reserved parameter
names (`__proto__`, `prototype`, `constructor`): `src/tools/search.ts` and
`src/native-engine.ts` both reject them, and the set must not be duplicated
per module again.

## Ownership

- §ts-plugin§ owns these files.
- §qa-tests§ imports them; any mismatch is a bug in the implementation, not an excuse to fork the contract.
- §rust-core§ must accept §core-config-json.md§ exactly.
- §team-quality§ owns §test/**§, §tools/**§, non-client §scripts/**§ and the
  quality/acceptance/test-plan docs; §arch-quality§ owns this file's pool
  sections and §docs/contracts/pool-document.md§ for ARCH-7.
- §Lead§ updates this file before a rename.
