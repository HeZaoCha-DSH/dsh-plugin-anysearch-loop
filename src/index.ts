/**
 * AnySearch Loop Cordis plugin entry point.
 *
 * `apply` resolves configuration, loads the native engine, and registers the
 * DSH web providers, the preserved AnySearch tools, and the new quota tool.
 * All resources are fiber-scoped; the lifecycle effect flushes quota state and
 * shuts the native core down on unload/HMR.
 *
 * Conflict detection: `@anysearch/anysearch-dsh` registers the same provider id
 * and tool names. Loading both is rejected with an actionable error naming the
 * migration patch instead of silently shadowing one registration.
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { WebError } from '@deepseek-ai/dsh-web'
import {
  applyWebFetchTool,
  DEFAULT_FETCH_MAX_OUTPUT_CHARS,
  DEFAULT_WEB_TOOL_TIMEOUT_MS,
} from '@deepseek-ai/dsh-tool-web'
import { resolveConfig, type ResolvedConfig, type ResolvedEndpoint } from './config.js'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createCredentialResolver } from './credentials.js'
import { AnySearchError, type Engine } from './engine.js'
import { SwappableEngine } from './engine-holder.js'
import { createNativeEngine } from './native.js'
import { ObservableEngine } from './observable-engine.js'
import { createPoolHandler, type ConnectionLike } from './pool-api.js'
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { TelemetryStore, type DailyCounters } from './telemetry.js'
import type { PoolDocument, PoolReferenceState } from './pool-schema.js'
import { PoolStore } from './pool-store.js'
import type { PoolSettingsView } from './settings.js'
import { createFetchProvider } from './fetch-provider.js'
import { createSearchProvider } from './provider.js'
import { registerBatchSearchTool } from './tools/batch.js'
import { registerCapabilitiesTool } from './tools/capabilities.js'
import { registerQuotaTool } from './tools/quota.js'
import { registerAdvancedSearchTool } from './tools/search.js'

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

/** Additive options for the test/integration registration seam. */
export interface ApplyWithEngineOptions {
  /** Register the interval recovery timer when `recovery.mode = interval` (default true). */
  intervalTimer?: boolean
  /** Register the `web_fetch` fallback when the host has no `web_fetch` tool (default true). */
  registerFetchFallback?: boolean
}

/** Re-exported public configuration surface. */
export { Config, resolveConfig, toCoreConfig } from './config.js'

export type { ResolvedConfig, ResolvedEndpoint } from './config.js'
export { AnySearchError } from './engine.js'
export type { Engine } from './engine.js'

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

  // Cordis rejects reading a service that was not declared in `inject`, and a
  // required inject would keep this plugin pending on deployments without the
  // settings entry. A forked inject callback is the supported way to adopt the
  // optional key-pool surface once (and only if) it is available.
  let poolSettingsReader: (() => PoolSettingsView | undefined) | undefined

  ctx.inject(['anysearchPool'], (child) => {
    const service = child.anysearchPool
    poolSettingsReader = (): PoolSettingsView | undefined => {
      try {
        return service.current()
      } catch {
        // A malformed settings document must not break the request pipeline.
        return undefined
      }
    }
    child.effect(() => () => {
      poolSettingsReader = undefined
    })
  })

  const readPoolSettings = (): PoolSettingsView | undefined => poolSettingsReader?.()

  // Key-pool document written by the settings page. It has priority over the
  // settings service and over the composition entry, so the page always wins.
  const poolStore = new PoolStore(join(dirname(resolved.state.file), 'pool.json'))

  const readPoolView = (): PoolSettingsView | undefined => {
    if (!poolStore.hasEndpoints()) return readPoolSettings()
    const document = poolStore.read()
    return { strategy: document.strategy, endpoints: document.endpoints }
  }

  /**
   * Write one credential through the mounted credential service.
   *
   * `ctx.credentials.set(ref, value)` is the seam the DSH settings controller
   * itself uses: the value travels in this direction only, the provider persists
   * it (for the local provider, the `refs:` section of `$DSH_HOME/.credentials.yaml`)
   * and emits `credentials/reference-updated`. Reading it back is impossible by
   * design, so a key can be stored but never displayed again.
   */

  /** Late-bound admission service: the composition may publish it after load. */
  let connectionService: ConnectionLike | undefined
  ctx.inject(['connection'], (child) => {
    connectionService = (child as unknown as { connection: ConnectionLike }).connection
    child.effect(() => () => {
      connectionService = undefined
    })
  })

  // Build the native core from the composition configuration plus whatever the
  // key-pool settings surface currently holds. A settings change is applied on
  // the next operation by rebuilding this engine (see SwappableEngine).
  // Remember the view the live engine was built from, so a failed swap can fall
  // back to a configuration that is known to start.
  let lastGoodView: PoolSettingsView | undefined
  const buildFrom = (view: PoolSettingsView | undefined): Engine => {
    const effective = withPoolSettings(view, resolved)
    const built = createNativeEngine({
      config: effective,
      credentials: createCredentialResolver(ctx.credentials, effective.endpoints),
    })
    lastGoodView = view
    return built
  }
  const buildEngine = (): Engine => buildFrom(readPoolView())
  const validateWithCore = (document: PoolDocument): string | undefined => {
    try {
      const view: PoolSettingsView = { strategy: document.strategy, endpoints: document.endpoints }
      const effective = withPoolSettings(view, resolved)
      // Validate against a throwaway, non-persistent core: the live engine owns the
      // real state file and its lock.
      const probe = createNativeEngine({
        config: {
          ...effective,
          quota: { ...effective.quota, persist: false },
          state: { ...effective.state, file: join(tmpdir(), 'anysearch-validate-' + String(process.pid) + '.json') },
        },
        credentials: createCredentialResolver(ctx.credentials, effective.endpoints),
      })
      void probe.shutdown().catch(() => undefined)
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  ctx.inject(['webServer'], (scoped) => {
    const server = (scoped as unknown as { webServer: WebServerLike }).webServer
    const handler = createPoolHandler({
      store: poolStore,
      describeReferences: (names) => describeReferences(ctx, names),
      validateWithCore,
      connection: () => connectionService,
      telemetry,
      writeSecret: (reference, value) => writeCredential(ctx.credentials, reference, value),
      removeSecret: (reference) => removeCredential(ctx.credentials, reference),
      warn: (message) => logger.warn(message),
    })
    scoped.effect(
      () => {
        const dispose = server.register({ kind: 'prefix', path: '/api/anysearch-loop', handler })
        return typeof dispose === 'function' ? (dispose as () => void) : () => undefined
      },
      'anysearch: pool api',
    )
  })

  // Call telemetry is recorded above the swappable engine so a key change keeps
  // its history: the wrapper sees endpoint ids, never queries or keys.
  const telemetryFile = join(dirname(resolved.state.file), 'telemetry.json')
  const telemetry = new TelemetryStore(readDailyCounters(telemetryFile))
  const persistTelemetry = (): void => {
    try {
      mkdirSync(dirname(telemetryFile), { recursive: true })
      const temp = telemetryFile + '.tmp'
      writeFileSync(temp, JSON.stringify(telemetry.dailyCounters()) + '\n', 'utf8')
      renameSync(temp, telemetryFile)
    } catch (error) {
      logger.warn(`telemetry counters could not be persisted: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const swappable = new SwappableEngine({
    initial: buildEngine(),
    rebuildPrevious: async () => buildFrom(lastGoodView),
    onSwapError: (error) => {
      logger.warn(`engine rebuild failed, keeping the previous configuration: ${error instanceof Error ? error.message : String(error)}`)
    },
    signature: () => {
      const view = readPoolView()
      if (view === undefined) return undefined
      // The file fingerprint makes a settings-page save observable without a
      // JSON parse on every request.
      return poolStore.fingerprint() + '|' + poolSettingsSignature(view)
    },
    build: async () => buildEngine(),
  })
  // Persist every few calls, not only at shutdown: the overview claims a real
  // "today" number and a long session must not appear to have zero traffic.
  const persistEvery = 10
  const engine = new ObservableEngine({
    inner: swappable,
    telemetry,
    onFlush: persistTelemetry,
    onRecord: () => {
      if (telemetry.dailyCounters().calls % persistEvery === 0) persistTelemetry()
    },
  })
  try {
    applyWithEngine(ctx, resolved, engine)
  } catch (error) {
    // Registration failures must not leak the native core.
    void engine.shutdown().catch(() => {
      // The registration error is the actionable failure; shutdown is best-effort.
    })
    throw error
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
 * Only four integers are stored; a missing or corrupt file simply starts the day
 * over, because the number is an operational hint rather than an account of record.
 */
export function readDailyCounters(file: string): DailyCounters | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const record = parsed as Record<string, unknown>
    const day = typeof record.day === 'string' ? record.day : ''
    const calls = typeof record.calls === 'number' ? record.calls : 0
    const succeeded = typeof record.succeeded === 'number' ? record.succeeded : 0
    const failed = typeof record.failed === 'number' ? record.failed : 0
    if (day.length === 0) return undefined
    return { day, calls, succeeded, failed }
  } catch {
    return undefined
  }
}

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
 * @param settings - snapshot read from the settings service, when mounted.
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
    baseURL: template?.baseURL ?? 'https://api.anysearch.com',
    apiKeyEnv: entry.apiKeyEnv,
    account: entry.account ?? entry.id,
    dailyQuota: entry.dailyQuota ?? resolved.quota.defaultDailyLimit,
    priority: 0,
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
  assertNoToolConflicts(ctx)

  // Register cleanup before any provider/tool registration so a duplicate-id or
  // schema failure still flushes quota state and releases the native core.
  const disposeLifecycle = registerLifecycleEffect(ctx, engine, resolved, options, logger)

  try {
    registerProviders(ctx, resolved, engine)

    if (options.registerFetchFallback !== false && ctx.tools.get('web_fetch') === undefined) {
      applyWebFetchTool(ctx, DEFAULT_WEB_TOOL_TIMEOUT_MS, DEFAULT_FETCH_MAX_OUTPUT_CHARS)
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

    return async (): Promise<void> => {
      if (disposed) return
      disposed = true
      stopped = true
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
