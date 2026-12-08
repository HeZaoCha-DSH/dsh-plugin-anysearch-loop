/**
 * Plugin configuration schema and resolved runtime configuration.
 *
 * Two layers:
 * 1. `Config` is the Schemastery schema Cordis uses to validate and annotate
 *    user configuration (defaults shown in the settings surface).
 * 2. `resolveConfig` performs a second, authoritative validation pass: it
 *    normalizes compatibility fields, derives endpoint defaults, applies
 *    cross-field rules, and rejects invalid values at plugin load (fail loud).
 *
 * `toCoreConfig` then produces the secret-free JSON object consumed by the
 * Rust core (see `docs/contracts/core-config-json.md`).
 */

import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import {
  ENDPOINT_DAILY_QUOTA_RANGE,
  ENDPOINT_LIMITS,
  ENDPOINT_PRIORITY_RANGE,
  hasControlCharacter,
  normalizeBaseURL,
  validateAccount,
  validateCredentialReference,
  validateDailyQuota,
  validateEnabled,
  validateEndpointId,
  validatePriority,
  type EndpointAttributes,
  type RuleResult,
} from './endpoint-rules.js'
import {
  ANYSEARCH_DEFAULT_BASE_URL,
  DEFAULT_API_KEY_ENV,
  DEFAULT_MAX_RENDERED_CONTENT_CHARS,
} from './limits.js'

/** Endpoint selection strategy forwarded to the Rust pool. */
export type PoolStrategy = 'round-robin' | 'least-used' | 'latency'

/** Recovery-probe scheduling mode. */
export type RecoveryMode = 'off' | 'on-demand' | 'interval'

/** Validated endpoint configuration with all compatibility defaults applied. */
export interface ResolvedEndpoint {
  /** Stable endpoint id; unique within the config. */
  id: string
  /** Absolute HTTP(S) base URL without userinfo, query, or fragment. */
  baseURL: string
  /** Credential reference resolved per operation through `ctx.credentials`. */
  apiKeyEnv: string
  /** Quota-account grouping key; endpoints sharing an account share a daily ledger. */
  account: string
  /** Effective daily limit (explicit value or `quota.defaultDailyLimit`). */
  dailyQuota: number
  /** Selection priority; lower values are preferred. */
  priority: number
  /** Reserved for weighted selection strategies. */
  weight: number
  /** Initial per-endpoint QPS ceiling; updated from response headers at runtime. */
  requestsPerSecond: number
  /** Disabled endpoints are excluded from selection and credential resolution. */
  enabled: boolean
}

/** Concurrency, timeout, and retry policy forwarded to the Rust pool. */
export interface ResolvedPoolConfig {
  strategy: PoolStrategy
  maxAttempts: number
  maxConcurrentPerEndpoint: number
  maxConcurrent: number
  requestTimeoutMs: number
  searchRequestTimeoutMs: number
  extractRequestTimeoutMs: number
  operationBudgetMs: number
  retryBaseDelayMs: number
  retryMaxDelayMs: number
  respectRetryAfter: boolean
}

/** Recovery-probe policy forwarded to the Rust core. */
export interface ResolvedRecoveryConfig {
  mode: RecoveryMode
  intervalMs: number
  minProbeIntervalMs: number
  probeQuery: string
  probeMaxResults: number
  maxProbesPerRound: number
  /** Probes one batch round may run at once (`endpointIds`); forwarded to the core. */
  maxProbeConcurrency: number
  /**
   * Host-side watchdog: re-probe endpoints whose last real call failed every
   * {@link failureRetryMs}. Disabled by `mode: 'off'`.
   */
  failureRetry: boolean
  /** Per-endpoint failure-retry threshold; 5 minutes by default. */
  failureRetryMs: number
}

/** Quota-ledger policy forwarded to the Rust core. */
export interface ResolvedQuotaConfig {
  defaultDailyLimit: number
  anonymousDailyLimit: number
  persist: boolean
}

/** Persistence policy forwarded to the Rust core. */
export interface ResolvedStateConfig {
  /** Absolute state-file path; `null` config resolves to the `$DSH_HOME` default. */
  file: string
  flushIntervalMs: number
}

/** HTTP transport policy forwarded to the Rust core. */
export interface ResolvedHttpConfig {
  proxyUrl: string | null
  noProxy: string | null
  extraCaFile: string | null
  connectTimeoutMs: number
  maxResponseBytes: number
  maxExtractContentChars: number
}

/** Fully validated configuration consumed by the plugin runtime. */
export interface ResolvedConfig {
  providerId: string
  fetchProviderId: string
  maxRenderedContentChars: number
  endpoints: ResolvedEndpoint[]
  pool: ResolvedPoolConfig
  recovery: ResolvedRecoveryConfig
  quota: ResolvedQuotaConfig
  state: ResolvedStateConfig
  http: ResolvedHttpConfig
}

/** Raw plugin configuration accepted by `Config` / `resolveConfig`. */
export interface PluginConfig {
  apiKeyEnv?: string
  baseURL?: string
  maxRenderedContentChars?: number
  providerId?: string
  fetchProviderId?: string
  endpoints?: PluginEndpointConfig[]
  pool?: Partial<ResolvedPoolConfig>
  recovery?: Partial<ResolvedRecoveryConfig>
  quota?: Partial<ResolvedQuotaConfig>
  state?: { file?: string | null; flushIntervalMs?: number }
  http?: Partial<ResolvedHttpConfig>
}

/** Raw endpoint entry accepted by `Config` / `resolveConfig`. */
export interface PluginEndpointConfig extends EndpointAttributes {
  id?: string
  apiKeyEnv?: string
  weight?: number
  requestsPerSecond?: number
}

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]*$/u
// Provider ids are not endpoint ids, but they share the same documented bound.
const MAX_PROVIDER_ID_CHARS = 64
// Keep in sync with the Rust core limit (crates/anysearch-core/src/config.rs).
const MAX_PROBE_QUERY_CHARS = 500
const MAX_NO_PROXY_CHARS = 4_096

const TOP_LEVEL_KEYS = new Set([
  'apiKeyEnv',
  'baseURL',
  'maxRenderedContentChars',
  'providerId',
  'fetchProviderId',
  'endpoints',
  'pool',
  'recovery',
  'quota',
  'state',
  'http',
])

const ENDPOINT_KEYS = new Set([
  'id',
  'baseURL',
  'apiKeyEnv',
  'account',
  'dailyQuota',
  'priority',
  'weight',
  'requestsPerSecond',
  'enabled',
])

const POOL_KEYS = new Set([
  'strategy',
  'maxAttempts',
  'maxConcurrentPerEndpoint',
  'maxConcurrent',
  'requestTimeoutMs',
  'searchRequestTimeoutMs',
  'extractRequestTimeoutMs',
  'operationBudgetMs',
  'retryBaseDelayMs',
  'retryMaxDelayMs',
  'respectRetryAfter',
])

const RECOVERY_KEYS = new Set([
  'mode',
  'intervalMs',
  'minProbeIntervalMs',
  'probeQuery',
  'probeMaxResults',
  'maxProbesPerRound',
  'maxProbeConcurrency',
  'failureRetry',
  'failureRetryMs',
])

const QUOTA_KEYS = new Set(['defaultDailyLimit', 'anonymousDailyLimit', 'persist'])
const STATE_KEYS = new Set(['file', 'flushIntervalMs'])
const HTTP_KEYS = new Set([
  'proxyUrl',
  'noProxy',
  'extraCaFile',
  'connectTimeoutMs',
  'maxResponseBytes',
  'maxExtractContentChars',
])

const endpointSchema = z.object({
  id: z.string().description('Unique endpoint id. Defaults to endpoint-N.'),
  baseURL: z.string().description('Absolute HTTP(S) API base URL for this endpoint.'),
  apiKeyEnv: z.string().role('credential-ref').description('Credential reference resolved for each operation.'),
  account: z.string().description('Quota account grouping key. Defaults to the endpoint id.'),
  dailyQuota: z
    .number()
    .step(1)
    .min(ENDPOINT_DAILY_QUOTA_RANGE.min)
    .max(ENDPOINT_DAILY_QUOTA_RANGE.max)
    .description('Daily search quota for this account.'),
  priority: z
    .number()
    .step(1)
    .min(ENDPOINT_PRIORITY_RANGE.min)
    .max(ENDPOINT_PRIORITY_RANGE.max)
    .default(0)
    .description('Selection priority; lower first.'),
  weight: z.number().step(1).min(1).max(100).default(1).description('Reserved weight for weighted strategies.'),
  requestsPerSecond: z.number().step(1).min(1).max(100).default(10).description('Initial per-endpoint QPS ceiling.'),
  enabled: z.boolean().default(true).description('Whether this endpoint participates in selection.'),
})

/**
 * Schemastery schema for loader settings and settings-surface annotations.
 *
 * Explicit annotation keeps the emitted declaration portable.
 */
export const Config: ReturnType<typeof z.object> = z.object({
  apiKeyEnv: z
    .string()
    .role('credential-ref')
    .default(DEFAULT_API_KEY_ENV)
    .description('Credential reference used by endpoints that omit apiKeyEnv.'),
  baseURL: z.string().default(ANYSEARCH_DEFAULT_BASE_URL).description('Base URL used by endpoints that omit baseURL.'),
  maxRenderedContentChars: z
    .number()
    .step(1)
    .min(1)
    .default(DEFAULT_MAX_RENDERED_CONTENT_CHARS)
    .description('Aggregate model-facing content budget per tool call.'),
  providerId: z.string().default('anysearch').description('Web search provider id registered with DSH.'),
  fetchProviderId: z.string().description('Web fetch provider id; defaults to providerId.'),
  endpoints: z.array(endpointSchema).description('AnySearch endpoints. Defaults to one endpoint using the top-level fields.'),
  pool: z.object({
    strategy: z.union([z.const('round-robin'), z.const('least-used'), z.const('latency')]).default('round-robin'),
    maxAttempts: z.number().step(1).min(1).max(10).default(3),
    maxConcurrentPerEndpoint: z.number().step(1).min(1).max(32).default(4),
    maxConcurrent: z.number().step(1).min(1).max(128).default(32),
    requestTimeoutMs: z.number().step(1).min(1_000).max(55_000).default(20_000),
    searchRequestTimeoutMs: z
      .number()
      .step(1)
      .min(1_000)
      .max(55_000)
      .description('Per-attempt timeout for search and discovery (defaults to requestTimeoutMs or 20000).'),
    extractRequestTimeoutMs: z
      .number()
      .step(1)
      .min(1_000)
      .max(55_000)
      .description('Per-attempt timeout for extract (defaults to requestTimeoutMs or 45000).'),
    operationBudgetMs: z.number().step(1).min(1_000).max(59_000).default(55_000),
    retryBaseDelayMs: z.number().step(1).min(10).max(10_000).default(200),
    retryMaxDelayMs: z.number().step(1).min(100).max(60_000).default(2_000),
    respectRetryAfter: z.boolean().default(true),
  }),
  recovery: z.object({
    mode: z.union([z.const('off'), z.const('on-demand'), z.const('interval')]).default('on-demand'),
    intervalMs: z.number().step(1).min(60_000).max(86_400_000).default(900_000),
    minProbeIntervalMs: z.number().step(1).min(1_000).max(86_400_000).default(60_000),
    probeQuery: z.string().default('anysearch quota probe'),
    probeMaxResults: z.number().step(1).min(1).max(10).default(1),
    maxProbesPerRound: z.number().step(1).min(1).max(5).default(1),
    maxProbeConcurrency: z
      .number()
      .step(1)
      .min(1)
      .max(8)
      .default(3)
      .description('Probes one batch round (一键测活 / automatic retry) may run at once.'),
    failureRetry: z
      .boolean()
      .default(true)
      .description('Re-probe endpoints whose last real call failed; disabled by mode "off".'),
    failureRetryMs: z
      .number()
      .step(1)
      .min(60_000)
      .max(3_600_000)
      .default(300_000)
      .description('Per-endpoint interval between automatic failure retries (5 minutes).'),
  }),
  quota: z.object({
    defaultDailyLimit: z.number().step(1).min(1).max(1_000_000).default(1_000),
    anonymousDailyLimit: z.number().step(1).min(1).max(1_000_000).default(1_000),
    persist: z.boolean().default(true),
  }),
  state: z.object({
    file: z.union([z.const(null), z.string()]).default(null),
    flushIntervalMs: z.number().step(1).min(100).max(60_000).default(1_000),
  }),
  http: z.object({
    proxyUrl: z.union([z.const(null), z.string()]).default(null),
    noProxy: z.union([z.const(null), z.string()]).default(null),
    extraCaFile: z.union([z.const(null), z.string()]).default(null),
    connectTimeoutMs: z.number().step(1).min(1_000).max(30_000).default(10_000),
    maxResponseBytes: z.number().step(1).min(65_536).max(33_554_432).default(4_194_304),
    maxExtractContentChars: z.number().step(1).min(1_000).max(10_000_000).default(1_000_000),
  }),
})

/** Test seams for config resolution. */
export interface ResolveConfigOptions {
  /** Environment slice used to resolve the default state path (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>
  /**
   * Sink for normalized-configuration warnings (for example a same-account
   * daily-quota mismatch normalized to the minimum). Defaults to
   * `process.emitWarning`; the plugin passes its Cordis logger.
   */
  warn?: (message: string) => void
}

/**
 * Validate and normalize plugin configuration.
 *
 * Throws a plain `Error` naming the offending field for any invalid or unknown
 * value. Callers must invoke this at plugin load so misconfiguration fails
 * loudly instead of degrading at request time.
 *
 * @param config - raw config (Cordis already applies `Config`; direct callers may pass anything).
 * @param options - test seam for `$DSH_HOME` resolution.
 * @returns fully resolved configuration.
 */
export function resolveConfig(config: unknown, options: ResolveConfigOptions = {}): ResolvedConfig {
  const env = options.env ?? process.env
  const root = config === undefined || config === null ? {} : asRecord(config, 'config')
  assertKnownKeys(root, TOP_LEVEL_KEYS, '')

  const apiKeyEnv = credentialRefValue(root.apiKeyEnv, 'apiKeyEnv', DEFAULT_API_KEY_ENV)
  const baseURL = baseURLValue(root.baseURL ?? ANYSEARCH_DEFAULT_BASE_URL, 'baseURL')
  const maxRenderedContentChars = integerValue(
    root.maxRenderedContentChars,
    'maxRenderedContentChars',
    DEFAULT_MAX_RENDERED_CONTENT_CHARS,
    1,
    Number.MAX_SAFE_INTEGER,
  )
  const providerId = providerIdValue(root.providerId, 'providerId', 'anysearch')
  const fetchProviderId = providerIdValue(root.fetchProviderId, 'fetchProviderId', providerId)

  const pool = resolvePool(root.pool)
  const recovery = resolveRecovery(root.recovery)
  const quota = resolveQuota(root.quota)
  const state = resolveState(root.state, env)
  const http = resolveHttp(root.http)

  const warn = options.warn ?? defaultWarn
  const endpoints = resolveEndpoints(root.endpoints, { apiKeyEnv, baseURL, quota }, warn)

  return {
    providerId,
    fetchProviderId,
    maxRenderedContentChars,
    endpoints,
    pool,
    recovery,
    quota,
    state,
    http,
  }
}

/**
 * Project a resolved configuration onto the secret-free JSON object accepted by
 * `new AnySearchCore(configJson)` (see `docs/contracts/core-config-json.md`).
 *
 * Credentials and credential references never appear here.
 *
 * @param config - resolved configuration.
 * @returns plain JSON-compatible core configuration.
 */
export function toCoreConfig(config: ResolvedConfig): Record<string, unknown> {
  return {
    endpoints: config.endpoints.map((endpoint) => ({
      id: endpoint.id,
      baseURL: endpoint.baseURL,
      account: endpoint.account,
      dailyQuota: endpoint.dailyQuota,
      priority: endpoint.priority,
      weight: endpoint.weight,
      requestsPerSecond: endpoint.requestsPerSecond,
      enabled: endpoint.enabled,
    })),
    pool: { ...config.pool },
    // The core rejects unknown fields (deny_unknown_fields), and the watchdog
    // policy below is host-only: list the core fields explicitly instead of
    // spreading the resolved object.
    recovery: {
      mode: config.recovery.mode,
      intervalMs: config.recovery.intervalMs,
      minProbeIntervalMs: config.recovery.minProbeIntervalMs,
      probeQuery: config.recovery.probeQuery,
      probeMaxResults: config.recovery.probeMaxResults,
      maxProbesPerRound: config.recovery.maxProbesPerRound,
      maxProbeConcurrency: config.recovery.maxProbeConcurrency,
    },
    quota: { ...config.quota },
    state: { ...config.state },
    http: { ...config.http },
  }
}

function resolvePool(value: unknown): ResolvedPoolConfig {
  const raw = optionalRecord(value, 'pool')
  assertKnownKeys(raw, POOL_KEYS, 'pool')
  const strategy = enumValue(raw.strategy, 'pool.strategy', ['round-robin', 'least-used', 'latency'] as const, 'round-robin')
  const requestTimeoutMs = integerValue(raw.requestTimeoutMs, 'pool.requestTimeoutMs', 20_000, 1_000, 55_000)
  const legacyTimeoutFallback = raw.requestTimeoutMs === undefined ? undefined : requestTimeoutMs
  const searchRequestTimeoutMs = integerValue(
    raw.searchRequestTimeoutMs,
    'pool.searchRequestTimeoutMs',
    legacyTimeoutFallback ?? 20_000,
    1_000,
    55_000,
  )
  const extractRequestTimeoutMs = integerValue(
    raw.extractRequestTimeoutMs,
    'pool.extractRequestTimeoutMs',
    legacyTimeoutFallback ?? 45_000,
    1_000,
    55_000,
  )
  const pool: ResolvedPoolConfig = {
    strategy,
    maxAttempts: integerValue(raw.maxAttempts, 'pool.maxAttempts', 3, 1, 10),
    maxConcurrentPerEndpoint: integerValue(raw.maxConcurrentPerEndpoint, 'pool.maxConcurrentPerEndpoint', 4, 1, 32),
    maxConcurrent: integerValue(raw.maxConcurrent, 'pool.maxConcurrent', 32, 1, 128),
    requestTimeoutMs,
    searchRequestTimeoutMs,
    extractRequestTimeoutMs,
    operationBudgetMs: integerValue(raw.operationBudgetMs, 'pool.operationBudgetMs', 55_000, 1_000, 59_000),
    retryBaseDelayMs: integerValue(raw.retryBaseDelayMs, 'pool.retryBaseDelayMs', 200, 10, 10_000),
    retryMaxDelayMs: integerValue(raw.retryMaxDelayMs, 'pool.retryMaxDelayMs', 2_000, 100, 60_000),
    respectRetryAfter: booleanValue(raw.respectRetryAfter, 'pool.respectRetryAfter', true),
  }
  if (pool.operationBudgetMs <= pool.requestTimeoutMs) {
    throw new Error(
      `pool.operationBudgetMs (${pool.operationBudgetMs}) must be greater than pool.requestTimeoutMs (${pool.requestTimeoutMs})`,
    )
  }
  if (pool.operationBudgetMs <= pool.searchRequestTimeoutMs) {
    throw new Error(
      `pool.operationBudgetMs (${pool.operationBudgetMs}) must be greater than pool.searchRequestTimeoutMs (${pool.searchRequestTimeoutMs})`,
    )
  }
  if (pool.operationBudgetMs <= pool.extractRequestTimeoutMs) {
    throw new Error(
      `pool.operationBudgetMs (${pool.operationBudgetMs}) must be greater than pool.extractRequestTimeoutMs (${pool.extractRequestTimeoutMs})`,
    )
  }
  if (pool.retryMaxDelayMs < pool.retryBaseDelayMs) {
    throw new Error(
      `pool.retryMaxDelayMs (${pool.retryMaxDelayMs}) must be greater than or equal to pool.retryBaseDelayMs (${pool.retryBaseDelayMs})`,
    )
  }
  return pool
}

function resolveRecovery(value: unknown): ResolvedRecoveryConfig {
  const raw = optionalRecord(value, 'recovery')
  assertKnownKeys(raw, RECOVERY_KEYS, 'recovery')
  const probeQuery = nonEmptyString(raw.probeQuery, 'recovery.probeQuery', 'anysearch quota probe')
  if (probeQuery.length > MAX_PROBE_QUERY_CHARS) {
    throw new Error(`recovery.probeQuery must be at most ${MAX_PROBE_QUERY_CHARS} characters`)
  }
  return {
    mode: enumValue(raw.mode, 'recovery.mode', ['off', 'on-demand', 'interval'] as const, 'on-demand'),
    intervalMs: integerValue(raw.intervalMs, 'recovery.intervalMs', 900_000, 60_000, 86_400_000),
    minProbeIntervalMs: integerValue(raw.minProbeIntervalMs, 'recovery.minProbeIntervalMs', 60_000, 1_000, 86_400_000),
    probeQuery,
    probeMaxResults: integerValue(raw.probeMaxResults, 'recovery.probeMaxResults', 1, 1, 10),
    maxProbesPerRound: integerValue(raw.maxProbesPerRound, 'recovery.maxProbesPerRound', 1, 1, 5),
    maxProbeConcurrency: integerValue(raw.maxProbeConcurrency, 'recovery.maxProbeConcurrency', 3, 1, 8),
    failureRetry: booleanValue(raw.failureRetry, 'recovery.failureRetry', true),
    failureRetryMs: integerValue(raw.failureRetryMs, 'recovery.failureRetryMs', 300_000, 60_000, 3_600_000),
  }
}

function resolveQuota(value: unknown): ResolvedQuotaConfig {
  const raw = optionalRecord(value, 'quota')
  assertKnownKeys(raw, QUOTA_KEYS, 'quota')
  return {
    defaultDailyLimit: integerValue(raw.defaultDailyLimit, 'quota.defaultDailyLimit', 1_000, 1, 1_000_000),
    anonymousDailyLimit: integerValue(raw.anonymousDailyLimit, 'quota.anonymousDailyLimit', 1_000, 1, 1_000_000),
    persist: booleanValue(raw.persist, 'quota.persist', true),
  }
}

function resolveState(value: unknown, env: Readonly<Record<string, string | undefined>>): ResolvedStateConfig {
  const raw = optionalRecord(value, 'state')
  assertKnownKeys(raw, STATE_KEYS, 'state')
  const file = raw.file === undefined || raw.file === null ? defaultStateFile(env) : absolutePathValue(raw.file, 'state.file')
  return {
    file,
    flushIntervalMs: integerValue(raw.flushIntervalMs, 'state.flushIntervalMs', 1_000, 100, 60_000),
  }
}

function resolveHttp(value: unknown): ResolvedHttpConfig {
  const raw = optionalRecord(value, 'http')
  assertKnownKeys(raw, HTTP_KEYS, 'http')
  return {
    proxyUrl: nullableProxyUrl(raw.proxyUrl),
    noProxy: nullableNoProxy(raw.noProxy),
    extraCaFile: nullableAbsolutePathValue(raw.extraCaFile, 'http.extraCaFile'),
    connectTimeoutMs: integerValue(raw.connectTimeoutMs, 'http.connectTimeoutMs', 10_000, 1_000, 30_000),
    maxResponseBytes: integerValue(raw.maxResponseBytes, 'http.maxResponseBytes', 4_194_304, 65_536, 33_554_432),
    maxExtractContentChars: integerValue(raw.maxExtractContentChars, 'http.maxExtractContentChars', 1_000_000, 1_000, 10_000_000),
  }
}

interface EndpointDefaults {
  apiKeyEnv: string
  baseURL: string
  quota: ResolvedQuotaConfig
}

function resolveEndpoints(
  value: unknown,
  defaults: EndpointDefaults,
  warn: (message: string) => void,
): ResolvedEndpoint[] {
  const providedItems =
    value === undefined || value === null
      ? []
      : Array.isArray(value)
        ? value
        : (() => {
            throw new Error('endpoints must be an array')
          })()
  // An omitted array field is materialized as [] by the DSH/Schemastery loader
  // before apply() runs, so an empty array means "use the top-level defaults".
  // Explicitly emptying endpoints is not a supported configuration.
  const rawItems = providedItems.length === 0 ? [{}] : providedItems
  if (rawItems.length > ENDPOINT_LIMITS.maxEndpoints) {
    throw new Error(`endpoints must contain at most ${ENDPOINT_LIMITS.maxEndpoints} entries`)
  }

  const seenIds = new Set<string>()
  const endpoints: ResolvedEndpoint[] = []

  for (const [index, item] of rawItems.entries()) {
    const path = `endpoints[${index}]`
    const raw = asRecord(item, path)
    assertKnownKeys(raw, ENDPOINT_KEYS, path)
    const id = ruleValueOrDefault(raw.id, `${path}.id`, `endpoint-${index + 1}`, validateEndpointId)
    if (seenIds.has(id)) throw new Error(`duplicate endpoint id "${id}"`)
    seenIds.add(id)
    const baseURL = baseURLValue(raw.baseURL ?? defaults.baseURL, `${path}.baseURL`)
    const apiKeyEnv = ruleValueOrDefault(raw.apiKeyEnv, `${path}.apiKeyEnv`, defaults.apiKeyEnv, validateCredentialReference)
    const account = ruleValueOrDefault(raw.account, `${path}.account`, id, validateAccount)
    endpoints.push({
      id,
      baseURL,
      apiKeyEnv,
      account,
      dailyQuota: ruleValueOrDefault(
        raw.dailyQuota,
        `${path}.dailyQuota`,
        defaults.quota.defaultDailyLimit,
        validateDailyQuota,
      ),
      priority: ruleValueOrDefault(raw.priority, `${path}.priority`, 0, validatePriority),
      weight: integerValue(raw.weight, `${path}.weight`, 1, 1, 100),
      requestsPerSecond: integerValue(raw.requestsPerSecond, `${path}.requestsPerSecond`, 10, 1, 100),
      enabled: ruleValueOrDefault(raw.enabled, `${path}.enabled`, true, validateEnabled),
    })
  }
  return normalizeAccountDailyQuota(endpoints, warn)
}

/**
 * Normalize same-account `dailyQuota` values to the minimum and report once
 * per account. The API has no per-account limit endpoint, so the conservative
 * minimum keeps the local estimate from overstating remaining quota.
 */
function normalizeAccountDailyQuota(endpoints: ResolvedEndpoint[], warn: (message: string) => void): ResolvedEndpoint[] {
  const byAccount = new Map<string, ResolvedEndpoint[]>()
  for (const endpoint of endpoints) {
    const group = byAccount.get(endpoint.account)
    if (group === undefined) byAccount.set(endpoint.account, [endpoint])
    else group.push(endpoint)
  }
  for (const [account, group] of byAccount) {
    if (group.length < 2) continue
    const minimum = Math.min(...group.map((endpoint) => endpoint.dailyQuota))
    if (group.every((endpoint) => endpoint.dailyQuota === minimum)) continue
    for (const endpoint of group) endpoint.dailyQuota = minimum
    const ids = group.map((endpoint) => `"${endpoint.id}"`).join(', ')
    warn(
      `endpoints ${ids} share account "${account}" but declare different dailyQuota values; normalized to the minimum (${minimum})`,
    )
  }
  return endpoints
}

function defaultWarn(message: string): void {
  process.emitWarning(message, { code: 'ANYSEARCH_CONFIG_WARNING', type: 'AnySearchConfigWarning' })
}

function defaultStateFile(env: Readonly<Record<string, string | undefined>>): string {
  const dshHome = (env.DSH_HOME ?? '').trim()
  // Normalize a relative DSH_HOME against the process working directory so the
  // core always receives an absolute path (it rejects relative state files).
  const home = dshHome.length > 0 ? resolve(process.cwd(), dshHome) : join(homedir(), '.dsh')
  return join(home, 'storages', 'anysearch-loop', 'quota-state.json')
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${path} must be an object`)
  }
  return value as Record<string, unknown>
}

function optionalRecord(value: unknown, path: string): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  return asRecord(value, path)
}

function assertKnownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(path.length === 0 ? `unknown configuration field "${key}"` : `unknown configuration field "${path}.${key}"`)
    }
  }
}

function nonEmptyString(value: unknown, path: string, fallback: string): string {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new Error(`${path} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new Error(`${path} must be a non-empty string`)
  return trimmed
}

function credentialRefValue(value: unknown, path: string, fallback: string): string {
  return ruleValueOrDefault(value, path, fallback, validateCredentialReference)
}

function providerIdValue(value: unknown, path: string, fallback: string): string {
  const id = nonEmptyString(value, path, fallback)
  if (id.length > MAX_PROVIDER_ID_CHARS || !PROVIDER_ID_PATTERN.test(id)) {
    throw new Error(`${path} must match ^[a-z][a-z0-9-]*$ and be at most ${MAX_PROVIDER_ID_CHARS} characters`)
  }
  return id
}

/**
 * Apply a shared endpoint rule and turn its message into a loud load error.
 *
 * @param value - untrusted value for a present field.
 * @param path - dotted field path used in the error message.
 * @param parse - rule from `src/endpoint-rules.ts`.
 */
function ruleValue<T>(value: unknown, path: string, parse: (value: unknown) => RuleResult<T>): T {
  const result = parse(value)
  if (!result.ok) throw new Error(`${path} ${result.message}`)
  return result.value
}

/**
 * Apply a shared endpoint rule, keeping the documented fallback for an omitted field.
 *
 * @param value - untrusted value.
 * @param path - dotted field path used in the error message.
 * @param fallback - value used when the field is absent.
 * @param parse - rule from `src/endpoint-rules.ts`.
 */
function ruleValueOrDefault<T>(
  value: unknown,
  path: string,
  fallback: T,
  parse: (value: unknown) => RuleResult<T>,
): T {
  if (value === undefined || value === null) return fallback
  return ruleValue(value, path, parse)
}

/**
 * Normalize a base URL through the shared rule.
 *
 * @param value - untrusted URL.
 * @param path - dotted field path used in the error message.
 */
function baseURLValue(value: unknown, path: string): string {
  return ruleValue(value, path, normalizeBaseURL)
}

function integerValue(value: unknown, path: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error(`${path} must be an integer`)
  if (value < min || value > max) throw new Error(`${path} must be between ${min} and ${max} (got ${value})`)
  return value
}

function booleanValue(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw new Error(`${path} must be a boolean`)
  return value
}

function enumValue<const T extends readonly string[]>(value: unknown, path: string, allowed: T, fallback: T[number]): T[number] {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(`${path} must be one of: ${allowed.join(', ')}`)
  }
  return value as T[number]
}

function absolutePathValue(value: unknown, path: string): string {
  const raw = nonEmptyPath(value, path)
  if (!isAbsolute(raw)) throw new Error(`${path} must be an absolute path`)
  return raw
}

function nullableAbsolutePathValue(value: unknown, path: string): string | null {
  if (value === undefined || value === null) return null
  return absolutePathValue(value, path)
}

function nonEmptyPath(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new Error(`${path} must be a string`)
  const raw = value.trim()
  if (raw.length === 0) throw new Error(`${path} must be a non-empty path`)
  if (raw.includes('\u0000')) throw new Error(`${path} must not contain NUL characters`)
  return raw
}

function nullableProxyUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error('http.proxyUrl must be a string or null')
  const raw = value.trim()
  if (raw.length === 0) throw new Error('http.proxyUrl must be a non-empty URL or null')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('http.proxyUrl must be an absolute HTTP(S) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('http.proxyUrl must use HTTP or HTTPS')
  }
  return raw
}

function nullableNoProxy(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error('http.noProxy must be a string or null')
  const raw = value.trim()
  if (raw.length === 0) throw new Error('http.noProxy must be a non-empty string or null')
  if (raw.length > MAX_NO_PROXY_CHARS) throw new Error(`http.noProxy must be at most ${MAX_NO_PROXY_CHARS} characters`)
  if (hasControlCharacter(raw)) throw new Error('http.noProxy must not contain control characters')
  return raw
}
