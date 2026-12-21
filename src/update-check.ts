/**
 * On-demand plugin update checker (read-only).
 *
 * Queries the public npm registry (`registry.npmjs.org`) with a bounded
 * timeout and a fallback to the CNB public npm mirror. Only runs when the user
 * explicitly triggers an update check from the settings page — never in the
 * background and never performs self-modification or auto-upgrade.
 *
 * Security invariants:
 * - No redirects (`redirect: 'error'`).
 * - Hard response cap (`64 KiB`) before JSON parsing.
 * - Strict SemVer validation; `releaseUrl` and `upgradeCommand` are built only
 *   from the validated version string, never copied from untrusted registry fields.
 * - Errors carry only a safe category code, never raw URLs, headers or bodies.
 */

/** Hard byte cap for one registry `latest` metadata response. */
export const MAX_UPDATE_RESPONSE_BYTES = 64 * 1024

/** Default per-registry request timeout (milliseconds). */
export const DEFAULT_UPDATE_TIMEOUT_MS = 5_000

/** Default in-memory cache TTL for a successful check (milliseconds). */
export const DEFAULT_UPDATE_CACHE_TTL_MS = 60_000

/** Package name checked against the npm registries. */
export const UPDATE_PACKAGE_NAME = 'dsh-anysearch-loop'

/** GitHub release base URL used to construct verified release links. */
const GITHUB_RELEASE_BASE = 'https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/releases/tag/v'

/** Strict SemVer 2.0.0 subset (major.minor.patch with optional prerelease). */
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u

/** Registry source that answered the update check. */
export type UpdateCheckSource = 'npmjs' | 'cnb'

/** Safe error category surfaced when all registries fail. */
export type UpdateCheckErrorCode = 'timeout' | 'network_error' | 'invalid_response'

/** Safe, fixed-shape result returned to the settings page. */
export interface UpdateCheckResult {
  currentVersion: string
  latestVersion: string
  hasUpdate: boolean
  source: UpdateCheckSource
  checkedAt: string
  releaseUrl: string
  upgradeCommand: string
}

/** Structured error thrown when every configured registry source fails. */
export class UpdateCheckError extends Error {
  readonly code: UpdateCheckErrorCode

  constructor(code: UpdateCheckErrorCode, message: string) {
    super(message)
    this.name = 'UpdateCheckError'
    this.code = code
  }
}

/** Minimal fetch signature for test injection. */
export type UpdateFetch = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; redirect?: 'error'; signal?: AbortSignal },
) => Promise<{
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  body: ReadableStream<Uint8Array> | null
  text(): Promise<string>
}>

/** Options for {@link createUpdateChecker}. */
export interface UpdateCheckerOptions {
  currentVersion: string
  fetch?: UpdateFetch
  now?: () => number
  timeoutMs?: number
  cacheTtlMs?: number
  sources?: readonly { name: UpdateCheckSource; url: string }[]
}

const DEFAULT_SOURCES: readonly { name: UpdateCheckSource; url: string }[] = [
  {
    name: 'npmjs',
    url: `https://registry.npmjs.org/${UPDATE_PACKAGE_NAME}/latest`,
  },
  {
    name: 'cnb',
    url: `https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/${UPDATE_PACKAGE_NAME}/latest`,
  },
]

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

/** Parse a strict SemVer string, or return `undefined` when invalid. */
export function parseSemver(raw: string): ParsedSemver | undefined {
  const trimmed = raw.trim()
  const match = SEMVER_PATTERN.exec(trimmed)
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined
  }
  const prerelease = match[4] === undefined ? [] : match[4].split('.')
  return { major, minor, patch, prerelease }
}

/**
 * Compare two strict SemVer strings per SemVer 2.0.0 precedence.
 *
 * @returns negative if `left < right`, `0` if equal, positive if `left > right`,
 *   or `undefined` when either input is not a valid SemVer string.
 */
export function compareSemver(left: string, right: string): number | undefined {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (a === undefined || b === undefined) return undefined
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < len; index += 1) {
    const partA = a.prerelease[index]
    const partB = b.prerelease[index]
    if (partA === undefined) return -1
    if (partB === undefined) return 1
    if (partA === partB) continue
    const numA = /^\d+$/u.test(partA)
    const numB = /^\d+$/u.test(partB)
    if (numA && numB) return Number(partA) - Number(partB)
    if (numA) return -1
    if (numB) return 1
    return partA < partB ? -1 : 1
  }
  return 0
}

/** Read a response body up to {@link MAX_UPDATE_RESPONSE_BYTES}. */
async function readBoundedText(
  response: Awaited<ReturnType<UpdateFetch>>,
): Promise<string> {
  const lengthHeader = response.headers.get('content-length')
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader)
    if (Number.isFinite(declared) && declared > MAX_UPDATE_RESPONSE_BYTES) {
      throw new UpdateCheckError('invalid_response', 'registry response exceeded size limit')
    }
  }
  if (response.body === null) {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_UPDATE_RESPONSE_BYTES) {
      throw new UpdateCheckError('invalid_response', 'registry response exceeded size limit')
    }
    return text
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_UPDATE_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new UpdateCheckError('invalid_response', 'registry response exceeded size limit')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

function classifyFetchError(error: unknown): UpdateCheckError {
  if (error instanceof UpdateCheckError) return error
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return new UpdateCheckError('timeout', 'update check timed out')
  }
  return new UpdateCheckError('network_error', 'update registry could not be reached')
}

/**
 * Create a cached, single-flight update checker bound to one installed version.
 *
 * @param options - installed version plus injectable fetch/clock seams for tests.
 * @returns async function invoked only on explicit user action.
 */
export function createUpdateChecker(
  options: UpdateCheckerOptions,
): () => Promise<UpdateCheckResult> {
  const currentVersion = options.currentVersion.trim()
  const fetchImpl: UpdateFetch = options.fetch ?? (globalThis.fetch as unknown as UpdateFetch)
  const now = options.now ?? ((): number => Date.now())
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_UPDATE_CACHE_TTL_MS
  const sources = options.sources ?? DEFAULT_SOURCES

  let cached: { at: number; result: UpdateCheckResult } | undefined
  let inFlight: Promise<UpdateCheckResult> | undefined

  const queryOnce = async (): Promise<UpdateCheckResult> => {
    let lastError: UpdateCheckError = new UpdateCheckError('network_error', 'no update sources configured')
    for (const source of sources) {
      try {
        const response = await fetchImpl(source.url, {
          method: 'GET',
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!response.ok) {
          lastError = new UpdateCheckError('network_error', 'registry returned non-success status')
          continue
        }
        const text = await readBoundedText(response)
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          lastError = new UpdateCheckError('invalid_response', 'registry returned invalid JSON')
          continue
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          lastError = new UpdateCheckError('invalid_response', 'registry response was not an object')
          continue
        }
        const version = (parsed as Record<string, unknown>).version
        if (typeof version !== 'string' || parseSemver(version) === undefined) {
          lastError = new UpdateCheckError('invalid_response', 'registry response had an invalid version')
          continue
        }
        const latestVersion = version.trim()
        const cmp = compareSemver(latestVersion, currentVersion)
        const hasUpdate = cmp !== undefined && cmp > 0
        const checkedAt = new Date(now()).toISOString()
        const result: UpdateCheckResult = {
          currentVersion,
          latestVersion,
          hasUpdate,
          source: source.name,
          checkedAt,
          releaseUrl: `${GITHUB_RELEASE_BASE}${latestVersion}`,
          upgradeCommand: `dsh plugin --profile web add ${UPDATE_PACKAGE_NAME}@${latestVersion}`,
        }
        cached = { at: now(), result }
        return result
      } catch (error) {
        lastError = classifyFetchError(error)
      }
    }
    throw lastError
  }

  return (): Promise<UpdateCheckResult> => {
    if (cached !== undefined && now() - cached.at < cacheTtlMs) {
      return Promise.resolve(cached.result)
    }
    if (inFlight !== undefined) return inFlight
    inFlight = queryOnce().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }
}
