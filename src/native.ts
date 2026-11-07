/**
 * Native addon loading and engine construction.
 *
 * The Rust core is distributed as `native/<platform>-<arch>/anysearch_core.node`
 * (produced by `pnpm build:native`). Loading is deliberately loud: if the addon
 * is missing, incompatible, or does not export `AnySearchCore`, the plugin fails
 * with an actionable `NativeUnavailableError` instead of degrading to a slower
 * or incorrect JavaScript implementation.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ResolvedConfig } from './config.js'
import { toCoreConfig } from './config.js'
import type { Engine } from './engine.js'
import type { NativeCore } from './native-engine.js'
import { NativeEngineImpl } from './native-engine.js'

export type { NativeCore } from './native-engine.js'

/** Package root resolved from this module (`src/` in tests, `lib/` after build). */
const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url))

/** Current platform/arch directory name, for example `win32-x64`. */
export function nativePlatformArch(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`
}

/**
 * Resolve the addon path for one platform/arch.
 *
 * @param platform - Node platform name (defaults to `process.platform`).
 * @param arch - Node architecture name (defaults to `process.arch`).
 * @returns absolute path to `native/<platform>-<arch>/anysearch_core.node`.
 */
export function resolveNativeModulePath(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return join(PACKAGE_ROOT, 'native', nativePlatformArch(platform, arch), 'anysearch_core.node')
}

/** Resolved addon path for the current host; may not exist before `pnpm build:native`. */
export const NATIVE_MODULE_PATH: string = resolveNativeModulePath()

/** Why the native addon could not be used. */
export type NativeUnavailableReason = 'missing' | 'load-failed' | 'invalid-module' | 'invalid-config' | 'init-failed'

/**
 * The native addon is absent, unloadable, malformed, or rejected the resolved
 * configuration. Integration tests skip when this error is raised.
 */
export class NativeUnavailableError extends Error {
  /** Path the loader expected or loaded. */
  readonly expectedPath: string
  /** `<platform>-<arch>` directory the loader used. */
  readonly platformArch: string
  /** Failure category. */
  readonly reason: NativeUnavailableReason

  constructor(
    message: string,
    details: { expectedPath: string; platformArch: string; reason: NativeUnavailableReason; cause?: unknown },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'NativeUnavailableError'
    this.expectedPath = details.expectedPath
    this.platformArch = details.platformArch
    this.reason = details.reason
  }
}

/** Construction options for {@link loadNativeCore}. */
export interface LoadNativeCoreOptions {
  /** Explicit addon path (tests/integration); defaults to {@link NATIVE_MODULE_PATH}. */
  modulePath?: string
  /** Platform override (tests only); defaults to `process.platform`. */
  platform?: NodeJS.Platform
  /** Architecture override (tests only); defaults to `process.arch`. */
  arch?: string
}

/**
 * Load the napi-rs addon and construct one `AnySearchCore`.
 *
 * @param configJson - secret-free core config JSON (`toCoreConfig`).
 * @param options - explicit path/platform overrides for tests.
 * @returns the constructed native core.
 * @throws {NativeUnavailableError} when the addon is missing, unloadable, does
 *   not export `AnySearchCore`, or rejects the configuration.
 */
export function loadNativeCore(configJson: string, options: LoadNativeCoreOptions = {}): NativeCore {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const platformArch = nativePlatformArch(platform, arch)
  const modulePath = options.modulePath ?? resolveNativeModulePath(platform, arch)
  const Core = loadCoreConstructor(modulePath, platformArch)
  try {
    return new Core(configJson)
  } catch (error) {
    // Distinguish an actual config rejection (invalid_request envelope) from an
    // internal initialization failure (lock, transport, state, binding).
    const configRejected = error instanceof Error && error.message.startsWith('AnySearchError:invalid_request:')
    throw new NativeUnavailableError(
      configRejected
        ? `anysearch-loop native core rejected the resolved configuration (${platformArch}). ` +
            `This indicates a config-contract mismatch between toCoreConfig() and the Rust core; ` +
            `compare docs/contracts/core-config-json.md. Cause: ${boundedErrorMessage(error)}`
        : `anysearch-loop native core failed to initialize (${platformArch}). ` +
            `This is not necessarily a configuration problem; check state-file locks, proxy/CA settings, and the core log. ` +
            `Cause: ${boundedErrorMessage(error)}`,
      {
        expectedPath: modulePath,
        platformArch,
        reason: configRejected ? 'invalid-config' : 'init-failed',
        cause: error,
      },
    )
  }
}

/**
 * Engine construction options used in production.
 *
 * `credentials` is either a static map (tests) or an async resolver invoked for
 * every operation. The resolver result is the per-call
 * `Record<endpointId, string>`; `undefined`/empty values mean anonymous access.
 */
export interface NativeEngineOptions {
  config: ResolvedConfig
  credentials: Record<string, string> | (() => Promise<Record<string, string | undefined>>)
  /**
   * Bounded wait for in-flight calls while shutting the native core down.
   *
   * Derived by the composition from the operation budget so disposal can never
   * exceed it; defaults to the value in `src/native-engine.ts`.
   */
  drainTimeoutMs?: number
}

/**
 * Engine shape exposed by {@link createNativeEngine}: the frozen `Engine`
 * contract plus a renderer-only endpoint count hint and bounded native
 * diagnostics (both optional so older artifacts keep loading).
 */
export interface NativeEngine extends Engine {
  /** Number of enabled endpoints; renderer-only hint, not part of `Engine`. */
  readonly endpointCount: number
  /** Normalized core warnings (already bounded/sanitized by the adapter). */
  warnings?(): string[]
  /** Core build version for diagnostics; `undefined` on older artifacts. */
  coreVersion?(): string | undefined
}

/**
 * Load the native addon and build an engine over the resolved configuration.
 *
 * This is the production path used by `apply`; credentials are resolved lazily
 * for every operation so rotation applies to the next request.
 *
 * @param options - resolved config plus a static or per-operation credential source.
 * @returns engine backed by the native core.
 * @throws {NativeUnavailableError} when the addon is unavailable.
 */
export function createNativeEngine(options: NativeEngineOptions): NativeEngine {
  const core = loadNativeCore(JSON.stringify(toCoreConfig(options.config)))
  const credentials = options.credentials
  const resolveCredentials = typeof credentials === 'function' ? credentials : async (): Promise<Record<string, string | undefined>> => credentials
  return new NativeEngineImpl({
    core,
    resolveCredentials,
    endpointCount: countEnabledEndpoints(options.config),
    ...options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs },
  })
}

/**
 * Convenience loader for integration tests: build the engine from a
 * `ResolvedConfig` (or an already-serialized core config JSON string) and an
 * optional static credential map.
 *
 * @param config - resolved config or core config JSON string.
 * @param credentials - static `Record<endpointId, string>`; omitted means anonymous.
 * @returns engine backed by the native core.
 * @throws {NativeUnavailableError} when the addon is unavailable.
 */
export function loadNativeEngine(config: ResolvedConfig | string, credentials?: Record<string, string>): NativeEngine {
  const configJson = typeof config === 'string' ? config : JSON.stringify(toCoreConfig(config))
  const endpointCount = typeof config === 'string' ? endpointCountFromJson(configJson) : countEnabledEndpoints(config)
  const core = loadNativeCore(configJson)
  const staticCredentials = credentials ?? {}
  return new NativeEngineImpl({
    core,
    resolveCredentials: async (): Promise<Record<string, string | undefined>> => staticCredentials,
    endpointCount,
  })
}

function loadCoreConstructor(
  modulePath: string,
  platformArch: string,
): new (configJson: string) => NativeCore {
  if (!existsSync(modulePath)) {
    throw new NativeUnavailableError(
      `anysearch-loop native addon is not built: expected ${modulePath} for ${platformArch}. ` +
        `Run \`pnpm build:native\` (requires the Rust toolchain pinned by rust-toolchain.toml) and retry. ` +
        `This plugin has no JavaScript fallback by design.`,
      { expectedPath: modulePath, platformArch, reason: 'missing' },
    )
  }

  let loaded: unknown
  try {
    const require = createRequire(import.meta.url)
    loaded = require(modulePath)
  } catch (error) {
    throw new NativeUnavailableError(
      `anysearch-loop native addon failed to load from ${modulePath} (${platformArch}, Node ${process.version}, ` +
        `N-API ${process.versions.napi ?? 'unknown'}): ${boundedErrorMessage(error)}. ` +
        `Rebuild it for this host with \`pnpm build:native\`.`,
      { expectedPath: modulePath, platformArch, reason: 'load-failed', cause: error },
    )
  }

  const Core = findCoreConstructor(loaded)
  if (Core === undefined) {
    throw new NativeUnavailableError(
      `anysearch-loop native addon loaded from ${modulePath} (${platformArch}) does not export an AnySearchCore class ` +
        `(module exports: ${describeExports(loaded)}). Rebuild with \`pnpm build:native\` from the current crates/anysearch-napi sources.`,
      { expectedPath: modulePath, platformArch, reason: 'invalid-module' },
    )
  }
  return Core
}

function findCoreConstructor(loaded: unknown): (new (configJson: string) => NativeCore) | undefined {
  if (typeof loaded !== 'object' || loaded === null) return undefined
  const record = loaded as Record<string, unknown>
  if (typeof record.AnySearchCore === 'function') {
    return record.AnySearchCore as new (configJson: string) => NativeCore
  }
  const defaultExport = record.default
  if (typeof defaultExport === 'object' && defaultExport !== null) {
    const nested = (defaultExport as Record<string, unknown>).AnySearchCore
    if (typeof nested === 'function') return nested as new (configJson: string) => NativeCore
  }
  return undefined
}

function countEnabledEndpoints(config: ResolvedConfig): number {
  const enabled = config.endpoints.filter((endpoint) => endpoint.enabled).length
  return enabled > 0 ? enabled : 1
}

function endpointCountFromJson(configJson: string): number {
  try {
    const parsed: unknown = JSON.parse(configJson)
    if (typeof parsed === 'object' && parsed !== null) {
      const endpoints = (parsed as Record<string, unknown>).endpoints
      if (Array.isArray(endpoints)) {
        const enabled = endpoints.filter(
          (endpoint) =>
            typeof endpoint === 'object' &&
            endpoint !== null &&
            (endpoint as Record<string, unknown>).enabled !== false,
        ).length
        if (enabled > 0) return enabled
      }
    }
  } catch {
    // Fall through to the conservative hint.
  }
  return 1
}

function describeExports(loaded: unknown): string {
  if (typeof loaded !== 'object' || loaded === null) return typeof loaded
  const keys = Object.keys(loaded)
  return keys.length === 0 ? 'none' : keys.slice(0, 8).join(', ')
}

function boundedErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.length <= 500 ? message : message.slice(0, 499) + '…'
}
