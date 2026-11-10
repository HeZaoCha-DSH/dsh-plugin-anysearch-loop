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
export interface ApplyWithEngineOptions { intervalTimer?: boolean; registerFetchFallback?: boolean; watchdog?: boolean }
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
  /** Bounded drain for in-flight native calls during shutdown; defaults to 2 s. */
  drainTimeoutMs?: number
}
export interface NativeEngine extends Engine {
  /** Number of enabled endpoints; renderer-only hint, not part of Engine. */
  readonly endpointCount: number
  /** Normalized core warnings (bounded/sanitized by the adapter); optional on old artifacts. */
  warnings?(): string[]
  /** Core build version for diagnostics; optional on old artifacts. */
  coreVersion?(): string | undefined
}
export function createNativeEngine(options: NativeEngineOptions): NativeEngine
export function loadNativeEngine(
  config: ResolvedConfig | string,
  credentials?: Record<string, string>,
): NativeEngine
~~~

Tests may use §loadNativeEngine(config, staticCredentials)§; production uses §createNativeEngine§ with a credential resolver. If the native artifact is absent, §loadNativeEngine§ throws §NativeUnavailableError§ with the expected path; integration tests skip on that error.

Native diagnostics (Phase 2, additive): `warnings()` and `coreVersion()` are
**synchronous** and optional so older addons keep loading. `NativeEngineImpl`
sanitizes the list defensively — control characters replaced, one warning bounded
to 200 characters, duplicates removed, at most 32 entries, a throwing/absent
method treated as empty — and bounds `coreVersion()` to 64 characters. The
composition reads them after every engine build, on flush and after a quota
snapshot, logs each distinct warning once through `ctx.logger` and the core
version once.

`QuotaSnapshot.stateMode?: 'file' | 'memory'` is parsed defensively (unknown
values are ignored). `file` is the durable ledger; `memory` means persistence is
disabled, the state-file lock is unavailable or the path is unusable, so the
local daily count is not persisted and can reset — the remaining estimate may be
**overstated** and the quota renderer marks it as degraded.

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
export const ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS = 60_000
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
export interface PoolView { version; revision; strategy; endpoints; refs; limits; warnings; strategyOnly: boolean; status?: PoolEndpointStatus[]; capabilities?: string[] }
export interface PoolEndpointStatus { endpointId; enabled; auth; health; consecutiveFailures; lastSuccessAt?; lastErrorAt?; lastErrorKind?; cooldownUntil?; latencyEwmaMs? }
export function validatePoolDocument(input: unknown): { ok: true; document } | { ok: false; fields }
export function emptyPoolDocument(): PoolDocument

// src/pool-store.ts — durable document [已实现]; sync reads only at startup/inspection
export interface PoolStoreOptions { lock?: PoolLockOptions }   // optional test seams
export class PoolStore {
  readonly file: string
  constructor(file: string, options?: PoolStoreOptions)
  read(): PoolDocument; readAsync(): Promise<PoolDocument>
  inspectAsync(): Promise<PoolInspection> // ok | missing | corrupt + fingerprint
  hasEndpoints(): boolean; hasEndpointsAsync(): Promise<boolean>
  hasDocument(): boolean   // a document file exists (corrupt included); validity = lastReadStatus() === 'ok'
  lastReadStatus(): 'ok' | 'missing' | 'corrupt'
  write(document: PoolDocument): PoolDocument        // sync, test-only (startup uses read())
  writeAsync(document: PoolDocument, expectedRevision?: number): Promise<PoolDocument>
  // CAS/atomic path: holds the cross-process `<pool.json>.lock`; mismatch throws
  // PoolRevisionConflictError, rename contention throws PoolWriteBusyError, and a
  // busy lock throws PoolLockTimeoutError.
  fingerprint(): string; fingerprintAsync(): Promise<string>
  currentWarnings(): string[]; clearWarnings(): void
}
export class PoolRevisionConflictError extends Error { readonly revision: number | undefined }
export class PoolWriteBusyError extends Error
export const MAX_POOL_DOCUMENT_BYTES = 256 * 1024
export function defaultPoolFile(dshHome: string): string

// src/pool-lock.ts — cross-process advisory lock [已实现]
export const POOL_LOCK_TIMEOUT_MS = 2_000
export const POOL_LOCK_STALE_MS = 30_000
export class PoolLockTimeoutError extends Error { readonly lockFile: string }
export interface PoolLockOptions { timeoutMs?; staleMs?; now?; sleep? } // test seams
export function poolLockFile(file: string): string // `${file}.lock`
export function withPoolLock<T>(file: string, task: () => Promise<T>, options?: PoolLockOptions): Promise<T>
// `open(<file>.lock, 'wx')` ownership + `{pid, startedAt}` record; released in
// `finally`; a lock older than POOL_LOCK_STALE_MS is stolen by the next waiter;
// a waiter past POOL_LOCK_TIMEOUT_MS throws PoolLockTimeoutError. Used by
// PoolStore.writeAsync and scripts/anysearch-keys.mjs.

// src/pool-service.ts — effective pool [已实现：ARCH-2/Phase 2 strategy-only]
export class PoolService {
  constructor(options: { store: PoolStore; composition: PoolComposition; readSettings?; now?; refreshIntervalMs?; warn? })
  readonly refreshIntervalMs: number       // default DEFAULT_POOL_REFRESH_MS = 1000
  hasDocument(): boolean                   // a valid pool document exists (zero endpoints included)
  strategyOnly(): boolean                  // document exists but only overrides the strategy
  document(): PoolDocument                 // last good snapshot (detached copy)
  resolve(): PoolResolution                // { source: 'pool'|'settings'|'composition', revision, strategy, endpoints, view }
  view(): PoolSettingsView | undefined     // overlay for withPoolSettings; undefined = keep composition
  signature(): string                      // pure memory read; changes on save/external write
  warnings(): string[]
  refresh(maxAgeMs?: number): Promise<boolean> // async TTL inspection; never throws
  save(document: PoolDocument): Promise<PoolSaveResult> // CAS on document.revision, serialized, lock-held
  onDidChange(listener: (resolution: PoolResolution) => void): () => void
  dispose(): void
}

// src/pool-api.ts
export interface PoolApiDeps {
  service: PoolService
  describeReferences(names: string[]): Promise<PoolReferenceState[]>
  validateWithCore(document: PoolDocument): string | undefined | Promise<string | undefined>
  connection(): ConnectionLike | undefined
  telemetry?: TelemetryStore
  writeSecret?: (reference: string, value: string) => Promise<void>
  removeSecret?: (reference: string) => Promise<void>
  /** One recovery probe through the live engine; a real (chargeable on success) search. */
  probe?: (endpointId?: string) => Promise<QuotaSnapshot>
  warn?: (message: string) => void
}
export function createPoolHandler(deps: PoolApiDeps): (req, res) => Promise<void>
export function rejectionFor(request, connection): number | undefined

// src/index.ts
export { describeReferences, withPoolSettings, poolSettingsSignature }
~~~

Source priority (computed only by `PoolService`, see pool-document.md §4):
`pool.json` with ≥1 endpoint wins both the endpoint rows and the strategy; a
*valid* document with zero endpoints wins only the strategy (the composition
rows are kept); a missing/unreadable file falls back to `ctx.anysearchPool` →
composition `endpoints` → top-level default endpoint (unless a previous valid
snapshot is already serving — a corrupt file then keeps the last good snapshot;
see the corruption bullet below). "Empty" therefore never means "no endpoints".

**Strategy-only override (Phase 2):** a *valid* pool document with zero endpoint
rows is not "empty": it keeps the composition endpoints and only overrides the
selection strategy, and it still wins over the legacy settings service. The
resolution reports `source: 'pool'`, the document revision/strategy and
`endpoints: []`; `PoolService.strategyOnly()` and `PoolView.strategyOnly` expose
the state (the page says "using the composition endpoints; saving only switches
the strategy"), while `PoolStore.hasDocument()` only distinguishes file
presence. A missing/corrupt file never becomes strategy-only.

Concurrency and persistence:

- `POST /pool` carries the current `revision`; a stale revision, a busy
  cross-process lock or rename contention → `409 conflict` with the current
  revision (the page reloads and asks the user to reapply). In-process saves are
  serialized; every write is atomic (unique temp file + rename, lock held) and
  bumps `revision`. Lock/busy failures are mapped to this conflict result, not
  to a `500`.
- Identity is sticky after save: an incoming endpoint with the same `id` but a
  different `apiKeyEnv`, or the same `apiKeyEnv` but a different `id`, is rejected
  with `400` and a field error. Renaming a saved endpoint is intentionally not
  supported because the old credential reference would become unreferenced; add a
  new endpoint and delete the old one instead. Add/delete/reorder remain valid.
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
| `POST /api/anysearch-loop/pool` | validate + persist; 400 field errors, 409 stale revision / busy lock |
| `POST /api/anysearch-loop/key` | write one API key through `ctx.credentials.set`; never echoed back |
| `POST /api/anysearch-loop/key/remove` | `ctx.credentials.unset`; the endpoint falls back to anonymous |
| `GET /api/anysearch-loop/telemetry` | per-endpoint counters, percentiles and the recent call ring |
| `POST /api/anysearch-loop/probe` | recovery probe through the live engine (body optional `{ endpointId? }` or batch `{ all: true }`) |

`POST /probe` semantics (Phase 2, updated v0.3.2 and v0.4.0): the same admission fence runs first; an
omitted/empty body means "let the pool pick". `endpointId` must pass the shared
endpoint id rules and exist in the saved pool document (the handler refreshes
first, so a CLI-added endpoint is probeable immediately). A targeted probe requires
that endpoint's credential reference be configured, otherwise the route answers `409
{ error: 'credential-missing' }` without calling the engine. A targeted probe is a
**force probe**: it executes even for a healthy or `auth_failed` endpoint, bypasses the
60s recovery interval, and returns a `skipped` result for a disabled endpoint or a busy
probe round. Responses: `200 { ok: true, snapshot }` with the target present in
`snapshot.probe`; `501` when the deployment wired no engine probe; `400 { error:
'invalid', fields }` for a bad body/id; `502 { error: 'probe-skipped', code:
'probe_skipped' }` when the target result is absent (for example an old native artifact);
`502 { error: 'probe-failed', code, message }` for a normalized `AnySearchError` (code
plus a bounded message — never key material); other failures answer `500`. A probe is a
**real search call**: a successful non-empty probe consumes one chargeable call,
which the settings page discloses. `skipped: true` means the probe was not executed,
never that upstream returned 402.

**Batch mode (v0.4.0, "一键测活").** The body may instead be `{ all: true }`, which is
mutually exclusive with `endpointId` (both → `400 invalid`). The handler refreshes the
document, keeps every endpoint with `enabled !== false` whose credential reference
`describe`s as configured, and calls the engine **once** with `endpointIds`; the core
probes that list with bounded concurrency (`recovery.maxProbeConcurrency`, default 3,
1–8) inside the same probe round. No qualifying endpoint → `400 { error: 'invalid',
fields: [{ path: 'all', … }] }` (no engine call, no quota spent). Per-endpoint failures
and `skipped` entries are data in `snapshot.probe`, not HTTP errors; a requested id
missing from `snapshot.probe` is the old-artifact diagnostic (`502 probe-skipped`).
Batch entries keep the request order. A batch probe is a forced, manual probe: it
bypasses health and the per-endpoint interval, and a disabled endpoint comes back as
`skipped`.

`GET /pool` also carries `status?: PoolEndpointStatus[]` (v0.4.0) read from the live
core snapshot with no network call: `endpointId`, `enabled`, `auth`, `health`,
`consecutiveFailures`, optional `lastSuccessAt`, `lastErrorAt`, `lastErrorKind`,
`cooldownUntil`, `latencyEwmaMs`. That array is the page's **only** source for the
healthy/abnormal badge, so a badge always matches the last real call (or probe),
including hints restored from the state file after a restart. The field is omitted
when the host has no live engine or the snapshot failed (warned once); the page then
falls back to process call telemetry, which it labels as such. `capabilities` advertises
`['probe', 'probeAll', 'status', 'strategyOnly']`.

**Failure watchdog (v0.4.0).** `apply()` starts a host-side watchdog (inside the
lifecycle effect, so it is stopped before flush/shutdown) when
`recovery.mode !== 'off'` and `recovery.failureRetry !== false`. It reads the core
snapshot every `tickMs` (30 s), selects endpoints whose last real outcome failed
(`lastErrorAt` newer than `lastSuccessAt`, or a non-healthy classification, excluding
`invalid_request`/`aborted`), skips cooling-down and exhausted-before-reset endpoints,
and re-probes at most 3 of those whose last attempt/failure is at least
`recovery.failureRetryMs` (default 300000 = 5 min) old, in one batch call. It never
throws, logs counts and error codes only (never keys/queries/URLs), and its timer is
`unref()`ed so it cannot keep the host alive. Multiple windows share one host watchdog;
several DSH processes each run their own, with the core probe-round mutex as the
backstop.


Credential rules: the page may **write** a key but never read one back. Presence
is answered with `credentials.describe(ref).configured`, which has no value slot,
so the plaintext never enters memory to render a badge.

The browser half (`src/client/index.ts`, `page.ts`, `fields.ts`, `identity.ts`, `notice.ts`, `styles.ts`,
`i18n.ts`, built by `scripts/build-client.mjs` with an explicit module list into
`client.js`) registers a `settings.section` with id `anysearch-loop`; it carries
no key material, renders no full URLs and must stay ≤100,000 bytes. It performs exactly
one GET of the pool and one GET of telemetry on mount, one POST per save/key/probe, and
**one** 60 s `setInterval` status poll that is skipped while the document is hidden and
cleared on unmount; there is no other timer and no event stream. The page renders
collapsed per-key summaries with an edit form for `label`, the key write/replace
actions and the advanced `account`, `baseURL`, `dailyQuota`, `priority`, `note`
fields; `id`/`apiKeyEnv` are generated once and are read-only. Each saved card has
its own save/cancel flow; the page-level save applies strategy/bulk changes. A
row save posts the persisted baseline plus only that row (append if new), so other
unsaved cards are neither written nor replaced. Toast feedback is fixed to the
viewport; success is green and probe results distinguish success / failure /
skipped. The explicit client module list and build budget are enforced by
`scripts/build-client.mjs`.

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
