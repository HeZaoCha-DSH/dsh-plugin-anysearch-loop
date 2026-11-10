/**
 * Shared limits and cooperative deadlines for the AnySearch Loop plugin.
 *
 * Values mirror the upstream `@anysearch/anysearch-dsh@0.1.8` surface where the
 * tool contract is preserved, plus the quota tool budget defined by
 * `docs/contracts/tool-surface.md`.
 */

/** Cooperative deadline advertised by every search/batch/capabilities tool. */
export const ANYSEARCH_TOOL_TIMEOUT_MS = 60_000

/** Cooperative deadline for `anysearch_quota` (probe may issue one search per endpoint). */
export const ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS = 60_000

/** Initial model-visible content budget; deployment config may replace it. */
export const DEFAULT_MAX_RENDERED_CONTENT_CHARS = 12_000

/** Maximum independent search requests accepted by one batch operation. */
export const MAX_BATCH_SEARCH_ITEMS = 5

/** Maximum top-level domains accepted by one capabilities request. */
export const MAX_CAPABILITY_DOMAINS = 5

/** Public AnySearch API origin; the compatibility fallback for `baseURL`. */
export const ANYSEARCH_DEFAULT_BASE_URL = 'https://api.anysearch.com'

/** Compatibility credential reference used by endpoints that omit `apiKeyEnv`. */
export const DEFAULT_API_KEY_ENV = 'ANYSEARCH_API_KEY'

/** Maximum `maxResults` a single search may request (matches the upstream tool bound). */
export const MAX_SEARCH_RESULTS = 20

/**
 * Maximum endpoints one probe batch may name.
 *
 * Mirrors the pool endpoint limit: a batch is a user-visible selection of the
 * pool, never an arbitrarily long list, and the core runs it with bounded
 * concurrency.
 */
export const MAX_PROBE_TARGETS = 32

/** Maximum characters in one endpoint id inside a probe batch. */
export const MAX_PROBE_TARGET_CHARS = 64

/** Upper bound for messages decoded from the native bridge; keeps tool output bounded. */
export const MAX_NATIVE_ERROR_MESSAGE_CHARS = 2_000

/**
 * JSON object keys that must never be accepted as user-supplied parameter names.
 *
 * Assigning to `__proto__`/`prototype`/`constructor` through a plain object literal
 * would mutate the prototype chain of every later object, so both the tool layer
 * and the native bridge reject them. Kept in one place so the two validation
 * layers cannot drift apart.
 */
export const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor'])
