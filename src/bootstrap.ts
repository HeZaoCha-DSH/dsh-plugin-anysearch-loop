/**
 * Plugin bootstrap: configuration, key pool, engine, HTTP surface and lifecycle.
 *
 * `src/index.ts` only re-exports the public surface from here. Keeping the
 * assembly in one module makes the ownership explicit:
 *
 * - {@link PoolService} is the single source of truth for the effective pool
 *   (`pool.json` > settings service > composition config) and is shared with the
 *   settings HTTP handler.
 * - {@link SwappableEngine} refreshes the pool asynchronously before comparing
 *   signatures, so a settings save is picked up on the next operation without a
 *   synchronous stat on the request path.
 * - {@link ObservableEngine} records call telemetry; its flush hook awaits
 *   {@link TelemetryPersister} so shutdown cannot lose the final counters.
 *
 * Conflict detection: `@anysearch/anysearch-dsh` registers the same provider id
 * and tool names. Loading both is rejected with an actionable error naming the
 * migration patch instead of silently shadowing one registration.
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  applyWebFetchTool,
  DEFAULT_FETCH_MAX_OUTPUT_CHARS,
  DEFAULT_WEB_TOOL_TIMEOUT_MS,
  inject as webToolInject,
} from '@deepseek-ai/dsh-tool-web'
import { WebError } from '@deepseek-ai/dsh-web'
import type { ResolvedConfig, ResolvedEndpoint } from './config.js'
import { resolveConfig } from './config.js'
import { createCredentialResolver } from './credentials.js'
import { AnySearchError, type Engine, type QuotaSnapshot } from './engine.js'
import { SwappableEngine } from './engine-holder.js'
import { createFetchProvider } from './fetch-provider.js'
import { ANYSEARCH_DEFAULT_BASE_URL } from './limits.js'
import { createNativeEngine, type NativeEngine } from './native.js'
import { createObservabilityLog } from './observability/log.js'
import { ObservableEngine, type ObservableEngineFailure } from './observable-engine.js'
import type { PoolApiDeps } from './pool-api.js'
import { createPoolHandler, type ConnectionLike } from './pool-api.js'
import { ProbeWatchdog } from './probe-watchdog.js'
import type { PoolDocument, PoolEndpoint, PoolReferenceState } from './pool-schema.js'
import { PoolService } from './pool-service.js'
import { PoolStore } from './pool-store.js'
import type { PoolSettingsView } from './settings.js'
import { readDailyCounters } from './telemetry-file.js'
import { TelemetryPersister } from './telemetry-persister.js'
import { TelemetryStore } from './telemetry.js'
import { registerBatchSearchTool } from './tools/batch.js'
import { registerCapabilitiesTool } from './tools/capabilities.js'
import { registerQuotaTool } from './tools/quota.js'
import { registerAdvancedSearchTool } from './tools/search.js'
import { createSearchProvider } from './provider.js'
import { createUpdateChecker } from './update-check.js'

const PACKAGE_VERSION: string = (() => {
  try {
    const pkg = createRequire(import.meta.url)('../package.json') as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version.trim().length > 0 ? pkg.version.trim() : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

/** Cordis plugin name used in loader diagnostics and logs. */
export const name = 'web-search-anysearch-loop'

/** Capability seams required by the providers, tools, and web_fetch fallback. */
export const inject = ['web', 'credentials', 'systemPrompt', 'tools']

/** Tool names owned by this plugin; a duplicate means the upstream plugin is still loaded. */
const OWNED_TOOL_NAMES = [
  'anysearch_search',
  'anysearch_batch_search',
  'anysearch_capabilities',
  'anysearch_quota',
] as const

/** Persist the "today" counters every N calls, not only at shutdown. */
const TELEMETRY_PERSIST_EVERY = 10

/** Upper bound for distinct core warnings logged in one plugin lifetime. */
const MAX_CORE_WARNING_LOGS = 32

/** Upper bound for the D6 drain wait, derived from the operation budget. */
const MAX_DRAIN_TIMEOUT_MS = 5_000

/** Pool-API deps plus the (task-18) recovery-probe seam, late-bound to the engine. */
type PoolApiDepsWithProbe = PoolApiDeps & {
  probe?: (request: { endpointId?: string; endpointIds?: string[] }) => Promise<QuotaSnapshot>
}

/** Additive options for the test/integration registration seam. */
export interface ApplyWithEngineOptions {
  /** Register the interval recovery timer when `recovery.mode = interval` (default true). */
  intervalTimer?: boolean
  /** Register the `web_fetch` fallback when the host has no `web_fetch` tool (default true). */
  registerFetchFallback?: boolean
  /**
   * Register the failure watchdog that re-probes endpoints whose last real call
   * failed (default true; additionally gated by `recovery.mode`/`failureRetry`).
   */
  watchdog?: boolean
}

/**
 * Load the native engine and apply the plugin.
 *
 * @param ctx - Cordis context with `tools`, `web`, `credentials`, and `systemPrompt`.
 * @param config - validated plugin configuration (`Config`).
 * @throws when configuration is invalid, the native addon is unavailable, or a
 *   conflicting AnySearch plugin is already registered.
 */
export function apply(ctx: Context, config: unknown): void {
  const logger = ctx.logger(name)
  const resolved = resolveConfig(config, { warn: (message) => logger.warn(message) })
  // Structured, field-whitelisted, throttled host logging (task-17 helper).
  const hostLog = createObservabilityLog({
    info: (message) => logger.info(message),
    warn: (message) => logger.warn(message),
    debug: (message) => logger.debug(message),
  })
  // D6 residual: the drain budget must fit inside the operation budget.
  const drainTimeoutMs = Math.min(MAX_DRAIN_TIMEOUT_MS, resolved.pool.operationBudgetMs)

  // Bounded native diagnostics (`warnings()` / `coreVersion()`), logged once per
  // distinct message so a degraded core cannot flood the host log.
  const reportCoreDiagnostics = createCoreDiagnosticsReporter({
    info: (message) => logger.info(message),
    warn: (message) => logger.warn(message),
  })
  let latestNative: NativeEngine | undefined

  // Key-pool document written by the settings page and possibly by the CLI. It
  // has priority over the settings service and over the composition entry.
  const poolStore = new PoolStore(join(dirname(resolved.state.file), 'pool.json'))
  const poolService = new PoolService({
    store: poolStore,
    composition: {
      strategy: resolved.pool.strategy,
      endpoints: compositionEndpoints(resolved),
    },
    readSettings: createPoolSettingsReader(ctx),
    warn: (message) => logger.warn(message),
  })

  /**
   * Late-bound admission service: the composition may publish it after load.
   *
   * DSH 0.3's `connection.admit()` reads `connection.authentication` through the
   * caller's context, so Cordis refuses it unless that service is injected too
   * (every settings route then failed closed with 503). Prefer the scope that
   * injects both; older hosts without the authentication service keep the
   * plain `connection` binding.
   */
  let plainConnection: ConnectionLike | undefined
  let authConnection: ConnectionLike | undefined
  ctx.inject(['connection'], (child) => {
    plainConnection = (child as unknown as { connection: ConnectionLike }).connection
    child.effect(() => () => {
      plainConnection = undefined
    })
  })
  ctx.inject(['connection', 'connection.authentication'], (child) => {
    authConnection = (child as unknown as { connection: ConnectionLike }).connection
    child.effect(() => () => {
      authConnection = undefined
    })
  })

  // Build the native core from the composition configuration plus whatever the
  // effective pool currently holds. A settings change is applied on the next
  // operation by rebuilding this engine (see SwappableEngine).
  // Remember the view the live engine was built from, so a failed swap can fall
  // back to a configuration that is known to start.
  let lastGoodView: PoolSettingsView | undefined
  const buildFrom = (view: PoolSettingsView | undefined): Engine => {
    const effective = withPoolSettings(view, resolved)
    const built = createNativeEngine({
      config: effective,
      credentials: createCredentialResolver(ctx.credentials, effective.endpoints),
      drainTimeoutMs,
    })
    lastGoodView = view
    latestNative = built
    // Construction is one of the three diagnostic points (build/flush/snapshot):
    // a degraded state file warns before the first request is served.
    reportCoreDiagnostics(built)
    return built
  }
  const buildEngine = (): Engine => buildFrom(poolService.view())

  // Saves validate through a throwaway native core. Constructing one is not
  // cheap (config parse + state probing), so the probes are serialized and their
  // shutdown is awaited: two concurrent saves must not race two native cores.
  let validateQueue: Promise<unknown> = Promise.resolve()
  const validateWithCore = (document: PoolDocument): Promise<string | undefined> => {
    const run = validateQueue.then(
      () => probeCore(document),
      () => probeCore(document),
    )
    validateQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
  const probeCore = async (document: PoolDocument): Promise<string | undefined> => {
    let probe: Engine
    try {
      const view: PoolSettingsView = { strategy: document.strategy, endpoints: document.endpoints }
      const effective = withPoolSettings(view, resolved)
      // Validate against a throwaway, non-persistent core: the live engine owns the
      // real state file and its lock.
      probe = createNativeEngine({
        config: {
          ...effective,
          quota: { ...effective.quota, persist: false },
          state: { ...effective.state, file: join(tmpdir(), 'anysearch-validate-' + String(process.pid) + '.json') },
        },
        credentials: createCredentialResolver(ctx.credentials, effective.endpoints),
      })
    } catch (error) {
      return boundedErrorMessage(error)
    }
    try {
      await probe.shutdown()
    } catch {
      // The probe was disposable; a shutdown failure must not reject a valid document.
    }
    return undefined
  }

  // Call telemetry is recorded above the swappable engine so a key change keeps
  // its history: the wrapper sees endpoint ids, never queries or keys.
  const telemetryFile = join(dirname(resolved.state.file), 'telemetry.json')
  const telemetry = new TelemetryStore(readDailyCounters(telemetryFile))
  const persister = new TelemetryPersister(telemetryFile, () => telemetry.dailyCounters(), {
    warn: (message) => logger.warn(message),
  })

  // Late-bound engine for the settings-page recovery probe (task-18): the HTTP
  // route can be registered before the engine exists, so the callback resolves
  // the engine per call instead of capturing an undefined value.
  let exposedEngine: Engine | undefined

  ctx.inject(['webServer'], (scoped) => {
    const server = (scoped as unknown as { webServer: WebServerLike }).webServer
    const deps: PoolApiDepsWithProbe = {
      service: poolService,
      describeReferences: (names) => describeReferences(ctx, names),
      validateWithCore,
      connection: () => authConnection ?? plainConnection,
      telemetry,
      writeSecret: (reference, value) => writeCredential(ctx.credentials, reference, value),
      removeSecret: (reference) => removeCredential(ctx.credentials, reference),
      // One recovery probe = one real search call; the engine owns the network
      // budget/cancellation. Structured errors are not swallowed: pool-api maps
      // them to its `probe-failed` response.
      probe: (request) => {
        const current = exposedEngine
        if (current === undefined) {
          return Promise.reject(
            new AnySearchError('AnySearch engine is not ready for a recovery probe', { code: 'internal' }),
          )
        }
        const dto: { probe: true; force: true; endpointId?: string; endpointIds?: string[] } = {
          probe: true,
          force: true,
        }
        if (request.endpointId !== undefined) dto.endpointId = request.endpointId
        if (request.endpointIds !== undefined) dto.endpointIds = request.endpointIds
        return current.quotaSnapshot(dto, { requestId: randomUUID() })
      },
      // Local read only (no network): the page's badge must reflect the last
      // real call recorded by the core, so it is read per view instead of cached.
      runtimeStatus: () => {
        const current = exposedEngine
        if (current === undefined) return Promise.resolve(undefined)
        return current.quotaSnapshot({}, { requestId: randomUUID() })
      },
      checkUpdate: createUpdateChecker({ currentVersion: PACKAGE_VERSION }),
      warn: (message) => logger.warn(message),
    }
    const handler = createPoolHandler(deps)
    scoped.effect(
      () => {
        const dispose = server.register({ kind: 'prefix', path: '/api/anysearch-loop', handler })
        return typeof dispose === 'function' ? (dispose as () => void) : () => undefined
      },
      'anysearch: pool api',
    )
  })

  const initial = buildEngine()
  const swappable = new SwappableEngine({
    initial,
    // The initial engine was built from exactly this pool state; recording the
    // baseline keeps the first request honest without a constructor-time probe.
    initialSignature: poolService.signature(),
    // D6 residual: bound the drain by the operation budget (both ≤5 s here).
    drainTimeoutMs,
    // Structured, throttled engine events (swap timeout/failure, degraded, …).
    log: hostLog,
    rebuildPrevious: async () => buildFrom(lastGoodView),
    // A failed pool refresh is a warning, never a failed search. The resolved
    // boolean (changed/unchanged) is intentionally ignored by the holder.
    refresh: () => poolService.refresh(),
    // Structured, throttled events: the holder already emits the same event
    // names through `hostLog`; the duplicate emission is collapsed by the
    // `code`-keyed throttle, so one failure produces one log line.
    onRefreshError: (error) => {
      hostLog.emit({ event: 'engine_refresh_failed', code: errorCodeOf(error) })
    },
    onSwapError: (error) => {
      hostLog.emit({ event: 'engine_swap_failed', code: errorCodeOf(error) })
    },
    signature: () => poolService.signature(),
    build: async () => buildEngine(),
  })
  const engine = new ObservableEngine({
    inner: swappable,
    telemetry,
    onFlush: async () => {
      try {
        await persister.flush()
      } finally {
        // Flush is the second diagnostic point: state-lock/degradation warnings
        // are logged even if the counter persistence itself failed.
        reportCoreDiagnostics(latestNative)
      }
    },
    onRecord: () => {
      if (telemetry.dailyCounters().calls % TELEMETRY_PERSIST_EVERY === 0) persister.schedule()
    },
    // Quota snapshots (tool + settings probe) are the third diagnostic point.
    onQuotaSnapshot: () => reportCoreDiagnostics(latestNative),
    onFailure: (failure: ObservableEngineFailure) => {
      // Structured fields only; the helper throttles by endpoint/code and never
      // logs query text, URLs or key material.
      hostLog.emit({
        event: failure.event === 'flush' ? 'telemetry_flush_failed' : 'telemetry_record_failed',
        code: failure.code,
      })
    },
  })
  exposedEngine = engine

  // `applyWithEngine` owns failure cleanup: its lifecycle disposer flushes and
  // shuts the engine down exactly once, so this layer must not shut it down again.
  applyWithEngine(ctx, resolved, engine)
  ctx.effect(() => () => {
    poolService.dispose()
  }, 'anysearch: pool service')
}

/**
 * Read the legacy settings service without requiring it in `inject`.
 *
 * `ctx.get` lets the very first engine build use a settings entry that was
 * mounted before this plugin; the late-bound `ctx.inject` covers the opposite
 * composition order. Either way a malformed settings document is a warning with
 * no effect on the request pipeline.
 */
function createPoolSettingsReader(ctx: Context): () => PoolSettingsView | undefined {
  const mounted = (): PoolSettingsView | undefined => {
    const service = ctx.get('anysearchPool')
    return service?.current()
  }
  let lateBound: (() => PoolSettingsView | undefined) | undefined
  ctx.inject(['anysearchPool'], (child) => {
    const service = child.anysearchPool
    lateBound = (): PoolSettingsView | undefined => service.current()
    child.effect(() => () => {
      lateBound = undefined
    })
  })
  return (): PoolSettingsView | undefined => {
    try {
      return lateBound?.() ?? mounted()
    } catch {
      // A malformed settings document must not break the request pipeline.
      return undefined
    }
  }
}

/** Composition endpoints in the pool document's row shape. */
function compositionEndpoints(resolved: ResolvedConfig): PoolEndpoint[] {
  return resolved.endpoints.map((endpoint) => ({
    id: endpoint.id,
    apiKeyEnv: endpoint.apiKeyEnv,
    baseURL: endpoint.baseURL,
    account: endpoint.account,
    dailyQuota: endpoint.dailyQuota,
    priority: endpoint.priority,
    enabled: endpoint.enabled,
  }))
}

/** Minimal native diagnostic surface read by {@link createCoreDiagnosticsReporter}. */
export interface NativeDiagnosticsSource {
  warnings?(): string[]
  coreVersion?(): string | undefined
}

/** Minimal logger sink for core diagnostics (the Cordis logger fits). */
export interface CoreDiagnosticsSink {
  info(message: string): void
  warn(message: string): void
}

/**
 * Build the bounded reporter for native diagnostics.
 *
 * - `coreVersion()` is logged once per reporter (plugin lifetime).
 * - Each distinct `warnings()` entry is logged once, at most
 *   {@link MAX_CORE_WARNING_LOGS} distinct entries in total.
 * - A throwing or absent diagnostic method is ignored: diagnostics must never
 *   fail a request or startup.
 *
 * @param sink - destination logger (`ctx.logger(name)`).
 * @returns a function that reads one native source; safe to call repeatedly.
 */
export function createCoreDiagnosticsReporter(
  sink: CoreDiagnosticsSink,
): (target: NativeDiagnosticsSource | undefined) => void {
  const reported = new Set<string>()
  let versionLogged = false
  return (target: NativeDiagnosticsSource | undefined): void => {
    if (target === undefined) return
    if (!versionLogged) {
      try {
        const version = target.coreVersion?.()
        if (version !== undefined && version.length > 0) {
          versionLogged = true
          sink.info(`anysearch core version: ${version}`)
        }
      } catch {
        // Diagnostics are best effort.
      }
    }
    if (reported.size >= MAX_CORE_WARNING_LOGS) return
    let warnings: string[]
    try {
      warnings = target.warnings?.() ?? []
    } catch {
      return
    }
    for (const warning of warnings) {
      if (reported.has(warning)) continue
      if (reported.size >= MAX_CORE_WARNING_LOGS) break
      reported.add(warning)
      sink.warn(`anysearch core warning: ${warning}`)
    }
  }
}

/** Structural view of the credential seam's write half. */
export interface CredentialWriteService {
  set?: (ref: ReturnType<typeof credentialRef>, value: string) => Promise<void>
  unset?: (ref: ReturnType<typeof credentialRef>) => Promise<void>
}

/**
 * Store one credential through the mounted provider.
 *
 * Exported for tests and for callers that already hold the service. The value
 * travels in this direction only: the seam exposes no read path, so a stored key
 * can never be rendered back into a page or a log.
 *
 * @throws when the deployment mounts no writable provider.
 */
export async function writeCredential(
  service: unknown,
  reference: string,
  value: string,
): Promise<void> {
  const writer = service as CredentialWriteService
  if (typeof writer.set !== 'function') {
    throw new Error(
      'this deployment does not mount a writable credential provider (for example @deepseek-ai/dsh-credentials-local)',
    )
  }
  await writer.set(credentialRef(reference), value)
}

/**
 * Remove one credential through the mounted provider.
 *
 * Removing a key that is still referenced by an endpoint is allowed: the endpoint
 * then runs anonymously, which is exactly the "retire this key" action the
 * settings page offers.
 */
export async function removeCredential(service: unknown, reference: string): Promise<void> {
  const writer = service as CredentialWriteService
  if (typeof writer.unset !== 'function') {
    throw new Error('this deployment does not mount a writable credential provider')
  }
  await writer.unset(credentialRef(reference))
}

/**
 * Restore today's call counters from disk.
 *
 * Kept as a re-export for callers of the frozen module surface; the synchronous
 * startup read lives in `src/telemetry-file.ts` so the bootstrap module itself
 * stays free of synchronous filesystem I/O.
 */
export { readDailyCounters } from './telemetry-file.js'

/** Structural view of the host web server service. */
interface WebServerLike {
  register(route: {
    kind: 'prefix' | 'exact'
    path: string
    handler: (request: IncomingMessage, response: ServerResponse) => unknown
  }): unknown
}

/**
 * Report which credential references resolve, without exposing their values.
 *
 * The settings page needs this to tell a configured endpoint from one that will
 * run anonymously; the value itself never leaves the credential service.
 */
export async function describeReferences(
  ctx: Context,
  names: readonly string[],
): Promise<PoolReferenceState[]> {
  const states: PoolReferenceState[] = []
  for (const name of names) {
    let configured = false
    try {
      // `describe` answers presence without a value slot, so the plaintext never
      // enters memory merely to render a badge.
      configured = (await ctx.credentials.describe(credentialRef(name))).configured
    } catch {
      configured = false
    }
    states.push({ name, configured })
  }
  return states
}

/**
 * Cache key for the effective configuration derived from a settings snapshot.
 *
 * `undefined` means "no settings surface", which disables rebuilds entirely.
 *
 * @param settings - snapshot read from the settings service, when mounted.
 * @returns a stable signature, or `undefined` to keep the composition config.
 */
export function poolSettingsSignature(settings: PoolSettingsView | undefined): string | undefined {
  return settings === undefined ? undefined : JSON.stringify(settings)
}

/**
 * Overlay the user-editable key pool onto the composition configuration.
 *
 * Only the endpoint list and the selection strategy are overridable: provider
 * ids, budgets, timeouts and the state file stay owned by the composition so a
 * settings edit can never escalate limits.
 *
 * Per-endpoint `baseURL` and `priority` come from the pool row when set (v2
 * fields) and otherwise inherit the composition defaults.
 *
 * @param settings - effective pool view, when one applies.
 * @param resolved - configuration resolved from the composition entry.
 * @returns the effective configuration for the next engine build.
 */
export function withPoolSettings(
  settings: PoolSettingsView | undefined,
  resolved: ResolvedConfig,
): ResolvedConfig {
  if (settings === undefined) return resolved

  const pool = { ...resolved.pool, strategy: settings.strategy }
  const template = resolved.endpoints[0]
  if (settings.endpoints.length === 0) {
    // Strategy-only change: keep the composition endpoints untouched.
    return { ...resolved, pool }
  }
  const endpoints: ResolvedEndpoint[] = settings.endpoints.map((entry) => ({
    id: entry.id,
    baseURL: entry.baseURL ?? template?.baseURL ?? ANYSEARCH_DEFAULT_BASE_URL,
    apiKeyEnv: entry.apiKeyEnv,
    account: entry.account ?? entry.id,
    dailyQuota: entry.dailyQuota ?? resolved.quota.defaultDailyLimit,
    priority: entry.priority ?? 0,
    weight: 1,
    requestsPerSecond: template?.requestsPerSecond ?? 10,
    // A key the operator switched off must leave the rotation, not merely the UI.
    enabled: entry.enabled !== false,
  }))
  return { ...resolved, endpoints, pool }
}

/**
 * Register providers, tools, and lifecycle effects with an already-built
 * engine. This is the additive seam used by contract tests and integration
 * harnesses; production code uses `apply`.
 *
 * @param ctx - Cordis context with the required services.
 * @param resolved - fully resolved configuration.
 * @param engine - engine implementation (native, fake, or sidecar).
 * @param options - registration switches for focused tests.
 */
export function applyWithEngine(
  ctx: Context,
  resolved: ResolvedConfig,
  engine: Engine,
  options: ApplyWithEngineOptions = {},
): void {
  const logger = ctx.logger(name)

  // Register cleanup before any conflict check/provider/tool registration so a
  // duplicate-id or schema failure still flushes quota state and releases the
  // native core — exactly once (the disposer is idempotent and Cordis may also
  // invoke it when the fiber fails).
  const disposeLifecycle = registerLifecycleEffect(ctx, engine, resolved, options, logger)

  try {
    assertNoToolConflicts(ctx)
    registerProviders(ctx, resolved, engine)

    if (options.registerFetchFallback !== false && ctx.tools.get('web_fetch') === undefined) {
      // The host may install web_fetch while we wait for its dependencies (Agents on DSH 0.3).
      ctx.inject(webToolInject, (child) => {
        if (child.tools.get('web_fetch') === undefined) {
          applyWebFetchTool(child, DEFAULT_WEB_TOOL_TIMEOUT_MS, DEFAULT_FETCH_MAX_OUTPUT_CHARS)
        }
      })
    }

    registerAdvancedSearchTool(ctx, engine, resolved.maxRenderedContentChars)
    registerBatchSearchTool(ctx, engine, resolved.maxRenderedContentChars)
    registerCapabilitiesTool(ctx, engine)
    registerQuotaTool(ctx, engine)
  } catch (error) {
    // The lifecycle disposer is idempotent; Cordis may also dispose it when the
    // fiber fails, so awaiting here is safe and releases the state lock early.
    void disposeLifecycle().catch(() => {
      // Registration failure is the actionable error; cleanup stays best-effort.
    })
    throw error
  }

  logger.info(
    `registered ${resolved.endpoints.length} AnySearch endpoint(s) as provider "${resolved.providerId}"`,
  )
}

function registerProviders(ctx: Context, resolved: ResolvedConfig, engine: Engine): void {
  try {
    ctx.web.registerSearchProvider(createSearchProvider(engine, resolved.providerId))
  } catch (error) {
    throw providerConflictError(error, resolved.providerId, 'search')
  }
  try {
    ctx.web.registerFetchProvider(createFetchProvider(engine, resolved.fetchProviderId))
  } catch (error) {
    throw providerConflictError(error, resolved.fetchProviderId, 'fetch')
  }
}

function providerConflictError(error: unknown, providerId: string, kind: 'search' | 'fetch'): unknown {
  if (error instanceof WebError && error.code === 'WEB_DUPLICATE_PROVIDER') {
    return new Error(
      `AnySearch ${kind} provider id "${providerId}" is already registered by another plugin (likely @anysearch/anysearch-dsh). ` +
        `Disable the upstream plugin first, for example with migration/disable-anysearch.patch.yml.`,
      { cause: error },
    )
  }
  return error
}

function assertNoToolConflicts(ctx: Context): void {
  for (const toolName of OWNED_TOOL_NAMES) {
    if (ctx.tools.get(toolName) !== undefined) {
      throw new Error(
        `tool "${toolName}" is already registered by another plugin (likely @anysearch/anysearch-dsh). ` +
          `Disable the upstream plugin before loading web-search-anysearch-loop, for example with migration/disable-anysearch.patch.yml.`,
      )
    }
  }
}

interface PluginLogger {
  info(message: string, ...params: unknown[]): void
  warn(message: string, ...params: unknown[]): void
  debug(message: string, ...params: unknown[]): void
}

function registerLifecycleEffect(
  ctx: Context,
  engine: Engine,
  resolved: ResolvedConfig,
  options: ApplyWithEngineOptions,
  logger: PluginLogger,
): () => Promise<void> {
  let disposed = false
  const dispose = ctx.effect(() => {
    let stopped = false
    let probing = false
    let timer: NodeJS.Timeout | undefined

    const runProbe = async (): Promise<void> => {
      if (stopped || probing) return
      probing = true
      try {
        await engine.quotaSnapshot({ probe: true }, { requestId: randomUUID() })
        logger.debug('interval recovery probe completed')
      } catch (error) {
        logger.warn(`interval recovery probe failed: ${errorCodeOf(error)}`)
      } finally {
        probing = false
      }
    }

    if (options.intervalTimer !== false && resolved.recovery.mode === 'interval') {
      timer = setInterval(() => {
        void runProbe()
      }, resolved.recovery.intervalMs)
      // Do not keep the host process alive solely for the recovery timer.
      timer.unref()
    }

    // Failure watchdog: the core records every real call, but its own recovery
    // round only runs while an operation is in flight. This host driver closes
    // that gap: it re-probes endpoints whose last real call failed, at most once
    // per recovery.failureRetryMs (5 minutes by default), even when the settings
    // page is closed. `mode: 'off'` disables all automatic recovery.
    let watchdog: ProbeWatchdog | undefined
    if (options.watchdog !== false && resolved.recovery.mode !== 'off' && resolved.recovery.failureRetry) {
      watchdog = new ProbeWatchdog({
        snapshot: () => engine.quotaSnapshot({}, { requestId: randomUUID() }),
        probe: (endpointIds) =>
          engine.quotaSnapshot({ probe: true, force: true, endpointIds }, { requestId: randomUUID() }),
        retryMs: resolved.recovery.failureRetryMs,
        maxPerRound: resolved.recovery.maxProbeConcurrency,
        warn: (message) => logger.warn(message),
        debug: (message) => logger.debug(message),
      })
      watchdog.start()
    }

    return async (): Promise<void> => {
      if (disposed) return
      disposed = true
      // Stop producing new work first, then flush state (the telemetry persister
      // flush is awaited inside the engine wrapper), then release the native core.
      stopped = true
      if (watchdog !== undefined) {
        watchdog.stop()
        watchdog = undefined
      }
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
      try {
        await engine.flush()
      } catch (error) {
        logger.warn(`quota-state flush during dispose failed: ${errorCodeOf(error)}`)
      }
      try {
        await engine.shutdown()
      } catch (error) {
        logger.warn(`native shutdown during dispose failed: ${errorCodeOf(error)}`)
      }
    }
  }, 'anysearch-loop lifecycle')
  return async (): Promise<void> => {
    await dispose()
  }
}

function errorCodeOf(error: unknown): string {
  return error instanceof AnySearchError ? error.code : 'internal'
}

/** Longest error message copied into a log line. */
const MAX_ERROR_MESSAGE_CHARS = 200

/** Bound and de-control an error message before it reaches a log sink. */
function boundedErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const singleLine = raw.replace(/[\r\n\t]+/gu, ' ').replace(/[^\x20-\x7e]/gu, '?')
  return singleLine.length > MAX_ERROR_MESSAGE_CHARS
    ? singleLine.slice(0, MAX_ERROR_MESSAGE_CHARS)
    : singleLine
}
