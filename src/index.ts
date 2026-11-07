/**
 * AnySearch Loop Cordis plugin entry point.
 *
 * This module is the frozen public surface: Cordis reads `name` / `inject` /
 * `Config` / `apply`, tests and host integrations import the additive seams. The
 * assembly itself (configuration, key pool, engine, HTTP surface, lifecycle)
 * lives in `src/bootstrap.ts`; keep this file limited to exports and delegation.
 *
 * Conflict detection: `@anysearch/anysearch-dsh` registers the same provider id
 * and tool names. Loading both is rejected with an actionable error naming the
 * migration patch instead of silently shadowing one registration.
 */

export {
  apply,
  applyWithEngine,
  describeReferences,
  inject,
  name,
  poolSettingsSignature,
  readDailyCounters,
  removeCredential,
  withPoolSettings,
  writeCredential,
} from './bootstrap.js'
export type { ApplyWithEngineOptions, CredentialWriteService } from './bootstrap.js'

/** Re-exported public configuration surface. */
export { Config, resolveConfig, toCoreConfig } from './config.js'
export type { ResolvedConfig, ResolvedEndpoint } from './config.js'
export { AnySearchError } from './engine.js'
export type { Engine } from './engine.js'
