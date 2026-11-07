/**
 * Plugin config fixtures shared by unit, integration, and contract suites.
 *
 * Every helper builds a *raw* (user-facing) config object, passes it through the
 * production resolveConfig, and returns the frozen ResolvedConfig, so tests
 * exercise the same validation path DSH uses at plugin load.
 *
 * Timeouts are deliberately short so mock-server fault scenarios settle quickly.
 *
 * @module test/fixtures/config
 */

import { resolveConfig, type ResolvedConfig, type ResolvedEndpoint } from '../../src/config.js'

/** Options accepted by configFixture. */
export interface ConfigFixtureOptions {
  /** Base URL shared by endpoints that do not override it. */
  readonly baseURL?: string
  /** Endpoint definitions; omitted means one endpoint on the shared base URL. */
  readonly endpoints?: readonly Partial<ResolvedEndpoint>[]
  /** Extra pool overrides. */
  readonly pool?: Record<string, unknown>
  /** Extra recovery overrides. */
  readonly recovery?: Record<string, unknown>
  /** Extra quota overrides. */
  readonly quota?: Record<string, unknown>
  /** Extra state overrides. */
  readonly state?: Record<string, unknown>
  /** Extra http overrides. */
  readonly http?: Record<string, unknown>
  /** Extra top-level overrides (provider ids, rendered content budget, ...). */
  readonly top?: Record<string, unknown>
}

/** A raw config object ready for resolveConfig. */
export function rawConfigFixture(options: ConfigFixtureOptions = {}): Record<string, unknown> {
  return {
    apiKeyEnv: 'ANYSEARCH_API_KEY',
    baseURL: options.baseURL ?? 'https://api.anysearch.com',
    maxRenderedContentChars: 12000,
    providerId: 'anysearch',
    endpoints: options.endpoints === undefined ? [{ id: 'endpoint-1' }] : options.endpoints,
    pool: {
      strategy: 'round-robin',
      maxAttempts: 2,
      maxConcurrentPerEndpoint: 4,
      maxConcurrent: 32,
      requestTimeoutMs: 2000,
      operationBudgetMs: 5000,
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 100,
      respectRetryAfter: true,
      ...options.pool,
    },
    recovery: { mode: 'off', ...options.recovery },
    quota: { defaultDailyLimit: 1000, anonymousDailyLimit: 1000, persist: false, ...options.quota },
    state: { file: null, flushIntervalMs: 1000, ...options.state },
    http: { connectTimeoutMs: 1000, maxResponseBytes: 4194304, maxExtractContentChars: 1000000, ...options.http },
    ...options.top,
  }
}

/** Resolve a fixture config through the production validator. */
export function resolvedConfigFixture(options: ConfigFixtureOptions = {}): ResolvedConfig {
  return resolveConfig(rawConfigFixture(options))
}

/**
 * Config for a single endpoint pointed at a local mock-server base URL.
 * @param baseURL mock base URL, e.g. server.endpointURL('a')
 * @param overrides additional fixture options
 */
export function mockConfigFixture(baseURL: string, overrides: ConfigFixtureOptions = {}): ResolvedConfig {
  return resolvedConfigFixture({ baseURL, ...overrides })
}

/**
 * Config for several endpoints pointed at routed mock endpoints.
 * @param endpoints one fixture per endpoint (see test/fixtures/scenarios endpointFixture)
 */
export function multiEndpointConfigFixture(
  endpoints: readonly { id: string; baseURL: string; apiKeyEnv?: string; account?: string }[],
  overrides: ConfigFixtureOptions = {},
): ResolvedConfig {
  return resolvedConfigFixture({
    ...overrides,
    endpoints: endpoints.map((endpoint) => ({
      id: endpoint.id,
      baseURL: endpoint.baseURL,
      apiKeyEnv: endpoint.apiKeyEnv ?? 'ANYSEARCH_API_KEY',
      account: endpoint.account ?? endpoint.id,
    })),
  })
}
