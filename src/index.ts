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
import { createCredentialResolver } from './credentials.js'
import { AnySearchError, type Engine } from './engine.js'
import { SwappableEngine } from './engine-holder.js'
import { createNativeEngine } from './native.js'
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
/**
 * Key-pool overlay seam used by `apply` and by unit tests.
 *
 * Exported so the settings overlay can be verified without loading the native
 * addon; production callers should use `apply`.
 */
export { poolSettingsSignature, readPoolSettings, withPoolSettings }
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

  // Build the native core from the composition configuration plus whatever the
  // key-pool settings surface currently holds. A settings change is applied on
  // the next operation by rebuilding this engine (see SwappableEngine).
  const buildEngine = (): Engine => {
    const effective = withPoolSettings(ctx, resolved)
    return createNativeEngine({
      config: effective,
      credentials: createCredentialResolver(ctx.credentials, effective.endpoints),
    })
  }
  const engine = new SwappableEngine({
    initial: buildEngine(),
    signature: () => poolSettingsSignature(ctx),
    build: async () => buildEngine(),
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

/** Structural view of the settings service registered by `./settings`. */
interface PoolSettingsService {
  current(): PoolSettingsView
}

/**
 * Read the key-pool settings service, when the settings entry is mounted.
 *
 * The service is looked up lazily (never through `inject`) so the plugin keeps
 * working on a deployment that does not mount the settings entry, and so a
 * settings entry loaded after this plugin is still picked up.
 */
function readPoolSettings(ctx: Context): PoolSettingsView | undefined {
  const service = (ctx as unknown as { anysearchPool?: PoolSettingsService }).anysearchPool
  if (service === undefined || typeof service.current !== 'function') return undefined
  try {
    return service.current()
  } catch {
    // A malformed settings document must not break the request pipeline.
    return undefined
  }
}

/**
 * Cache key for the effective configuration derived from the settings surface.
 *
 * `undefined` means "no settings surface", which disables rebuilds entirely.
 */
function poolSettingsSignature(ctx: Context): string | undefined {
  const settings = readPoolSettings(ctx)
  return settings === undefined ? undefined : JSON.stringify(settings)
}

/**
 * Overlay the user-editable key pool onto the composition configuration.
 *
 * Only the endpoint list and the selection strategy are overridable: provider
 * ids, budgets, timeouts and the state file stay owned by the composition so a
 * settings edit can never escalate limits.
 *
 * @param ctx - Cordis context that may carry the settings service.
 * @param resolved - configuration resolved from the composition entry.
 * @returns the effective configuration for the next engine build.
 */
function withPoolSettings(ctx: Context, resolved: ResolvedConfig): ResolvedConfig {
  const settings = readPoolSettings(ctx)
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
    enabled: true,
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
