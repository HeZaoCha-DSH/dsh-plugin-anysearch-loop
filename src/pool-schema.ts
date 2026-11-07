/**
 * Key-pool document shared by the host half and the browser half.
 *
 * One shape, one set of limits, one validator: the settings page imports the
 * same module the HTTP handler uses, so the two halves cannot drift.
 *
 * The document only ever carries credential *references*; key material lives in
 * the DSH credential store and never enters this file, the page or the logs.
 */

/** Selection strategies accepted by the pool. */
export const POOL_STRATEGIES = ['round-robin', 'least-used', 'latency'] as const

/** One strategy from {@link POOL_STRATEGIES}. */
export type PoolStrategy = (typeof POOL_STRATEGIES)[number]

/** Hard limits mirrored from docs/contracts/config.md. */
export const POOL_LIMITS = {
  maxEndpoints: 32,
  maxIdChars: 64,
  maxAccountChars: 128,
  maxDailyLimit: 1_000_000,
} as const

/** One endpoint row. */
export interface PoolEndpoint {
  id: string
  apiKeyEnv: string
  account?: string
  dailyQuota?: number
}

/** Persisted pool document. */
export interface PoolDocument {
  revision: number
  strategy: PoolStrategy
  endpoints: PoolEndpoint[]
}

/** Field-level validation failure surfaced to the page. */
export interface PoolFieldError {
  path: string
  message: string
}

/** Which credential references are present in the store (never their values). */
export interface PoolReferenceState {
  name: string
  configured: boolean
}

/** Response body of both pool routes. */
export interface PoolView {
  revision: number
  strategy: PoolStrategy
  endpoints: PoolEndpoint[]
  refs: PoolReferenceState[]
  limits: typeof POOL_LIMITS
  warnings: string[]
}

/** Empty document used when nothing has been saved yet. */
export function emptyPoolDocument(): PoolDocument {
  return { revision: 0, strategy: 'round-robin', endpoints: [] }
}

/** Whether a value is an accepted strategy. */
export function isPoolStrategy(value: unknown): value is PoolStrategy {
  return typeof value === 'string' && (POOL_STRATEGIES as readonly string[]).includes(value)
}

function hasWhitespaceOrControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
    if (/\s/u.test(character)) return true
  }
  return false
}

/**
 * Validate and normalize one pool document from untrusted JSON.
 *
 * Returns every field error instead of throwing so the page can highlight each
 * cell; the host additionally asks the Rust core to accept the document before
 * anything is persisted.
 *
 * @param input - parsed JSON body or an on-disk document.
 * @returns the normalized document, or the field errors that rejected it.
 */
export function validatePoolDocument(
  input: unknown,
): { ok: true; document: PoolDocument } | { ok: false; fields: PoolFieldError[] } {
  const fields: PoolFieldError[] = []
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, fields: [{ path: '', message: 'document must be an object' }] }
  }
  const root = input as Record<string, unknown>
  const strategy = root.strategy
  if (!isPoolStrategy(strategy)) {
    fields.push({ path: 'strategy', message: `must be one of: ${POOL_STRATEGIES.join(', ')}` })
  }
  const revision = root.revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    fields.push({ path: 'revision', message: 'must be a non-negative integer' })
  }
  const rawEndpoints = root.endpoints
  if (!Array.isArray(rawEndpoints)) {
    fields.push({ path: 'endpoints', message: 'must be an array' })
    return { ok: false, fields }
  }
  if (rawEndpoints.length > POOL_LIMITS.maxEndpoints) {
    fields.push({
      path: 'endpoints',
      message: `must contain at most ${POOL_LIMITS.maxEndpoints} endpoints`,
    })
  }
  const endpoints: PoolEndpoint[] = []
  const seen = new Set<string>()
  for (const [index, raw] of rawEndpoints.entries()) {
    const path = `endpoints[${index}]`
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      fields.push({ path, message: 'must be an object' })
      continue
    }
    const row = raw as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    const apiKeyEnv = typeof row.apiKeyEnv === 'string' ? row.apiKeyEnv.trim() : ''
    if (id.length === 0) fields.push({ path: `${path}.id`, message: 'must be a non-empty string' })
    else if (id.length > POOL_LIMITS.maxIdChars) {
      fields.push({ path: `${path}.id`, message: `must be at most ${POOL_LIMITS.maxIdChars} characters` })
    } else if (hasWhitespaceOrControl(id)) {
      fields.push({ path: `${path}.id`, message: 'must not contain whitespace or control characters' })
    } else if (seen.has(id)) {
      fields.push({ path: `${path}.id`, message: `duplicate endpoint id "${id}"` })
    } else {
      seen.add(id)
    }
    if (apiKeyEnv.length === 0) {
      fields.push({ path: `${path}.apiKeyEnv`, message: 'must be a non-empty credential reference' })
    } else if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(apiKeyEnv)) {
      fields.push({
        path: `${path}.apiKeyEnv`,
        message: 'must be a POSIX-style reference: letters, digits and underscores, not starting with a digit',
      })
    }
    const accountRaw = row.account
    const account = typeof accountRaw === 'string' ? accountRaw.trim() : ''
    if (account.length > POOL_LIMITS.maxAccountChars) {
      fields.push({ path: `${path}.account`, message: `must be at most ${POOL_LIMITS.maxAccountChars} characters` })
    } else if (account.length > 0 && hasWhitespaceOrControl(account)) {
      fields.push({ path: `${path}.account`, message: 'must not contain whitespace or control characters' })
    }
    const quotaRaw = row.dailyQuota
    let dailyQuota: number | undefined
    if (quotaRaw !== undefined && quotaRaw !== null && quotaRaw !== 0) {
      if (typeof quotaRaw !== 'number' || !Number.isSafeInteger(quotaRaw)) {
        fields.push({ path: `${path}.dailyQuota`, message: 'must be an integer' })
      } else if (quotaRaw < 1 || quotaRaw > POOL_LIMITS.maxDailyLimit) {
        fields.push({
          path: `${path}.dailyQuota`,
          message: `must be between 1 and ${POOL_LIMITS.maxDailyLimit}`,
        })
      } else {
        dailyQuota = quotaRaw
      }
    }
    endpoints.push({
      id,
      apiKeyEnv,
      ...account.length === 0 ? {} : { account },
      ...dailyQuota === undefined ? {} : { dailyQuota },
    })
  }
  if (fields.length > 0) return { ok: false, fields }
  return {
    ok: true,
    document: {
      revision: revision as number,
      strategy: strategy as PoolStrategy,
      endpoints,
    },
  }
}
