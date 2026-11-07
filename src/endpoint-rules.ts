/**
 * Single source of truth for endpoint rules.
 *
 * The same rules previously lived three times: in `src/config.ts` (composition
 * configuration), in `src/pool-schema.ts` (the persisted key-pool document) and
 * in `src/settings.ts` (the settings surface). Three copies drift, and a rule
 * that is enforced in only one of them is a bug the user discovers at request
 * time. This module owns the constants, the normalizers and the control-character
 * helpers; the three call sites keep only their own orchestration (throwing for
 * composition config, field errors for the pool document, row dropping for the
 * compatibility settings surface).
 *
 * This file is deliberately dependency-free: it is imported by the browser half
 * through `src/pool-schema.ts`, so it must not import Node builtins, the Cordis
 * host, or any file that does. Keep it pure data plus pure functions.
 */

/** Hard bounds shared by every endpoint surface. */
export const ENDPOINT_LIMITS = {
  /** Maximum endpoints in one configuration or pool document. */
  maxEndpoints: 32,
  /** Maximum endpoint id length; ids also reject whitespace/control characters. */
  maxIdChars: 64,
  /** Maximum quota-account grouping key length. */
  maxAccountChars: 128,
  /** Maximum endpoint base URL length (characters, before parsing). */
  maxBaseURLChars: 2_048,
  /** Maximum operator-facing label length. */
  maxLabelChars: 64,
  /** Maximum free-form operator note length. */
  maxNoteChars: 200,
  /** Maximum daily quota value for one account. */
  maxDailyQuota: 1_000_000,
} as const

/** Selection priority bounds; lower values are preferred. */
export const ENDPOINT_PRIORITY_RANGE = { min: 0, max: 100 } as const

/** Daily quota bounds for endpoints that declare an explicit limit. */
export const ENDPOINT_DAILY_QUOTA_RANGE = {
  min: 1,
  max: ENDPOINT_LIMITS.maxDailyQuota,
} as const

/** POSIX-style environment variable name accepted as a credential reference. */
export const CREDENTIAL_REFERENCE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

/**
 * Marker that must never appear in operator-facing text fields.
 *
 * A label or note is stored in the pool document (and may be copied into logs by
 * other tooling later), so pasting key material there would leak it. Keys from
 * this vendor carry an `as_sk_` prefix; rejecting that marker is a cheap guard,
 * not a complete secret detector.
 */
const KEY_MATERIAL_MARKER = 'as_sk_'

/** Successful normalization or a human-readable reason it was rejected. */
export type RuleResult<T> = { ok: true; value: T } | { ok: false; message: string }

/** Optional endpoint attributes carried by pool documents and settings rows. */
export interface EndpointAttributes {
  /** Endpoint base URL; omitted means "inherit the plugin configuration". */
  baseURL?: string
  /** Quota-account grouping key; omitted means "use the endpoint id". */
  account?: string
  /** Explicit daily limit for the account; omitted means "use the plugin default". */
  dailyQuota?: number
  /** Selection priority (`0..100`, lower first); omitted means `0`. */
  priority?: number
  /** Operator-facing source label (e.g. the mailbox or channel a key came from). */
  label?: string
  /** Free-form operator note; never a place for the secret itself. */
  note?: string
  /** `false` keeps the endpoint configured but out of selection; omitted means enabled. */
  enabled?: boolean
}

/** One fully identified endpoint row. */
export interface EndpointRow extends EndpointAttributes {
  id: string
  apiKeyEnv: string
}

/** One field-level rejection produced by {@link parseEndpointRow}. */
export interface EndpointFieldIssue {
  /** Field name within the row; an empty string means the row itself. */
  field: string
  message: string
}

/** Result of parsing one untrusted endpoint row. */
export type EndpointRowResult =
  | { ok: true; endpoint: EndpointRow }
  | { ok: false; errors: EndpointFieldIssue[] }

/** Whether a value carries a C0 control character or DEL. */
export function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Whether a value carries whitespace or a control character. */
export function hasWhitespaceOrControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
    if (/\s/u.test(character)) return true
  }
  return false
}

/** Whether a value contains a known key-material marker. */
export function containsKeyMaterial(value: string): boolean {
  return value.includes(KEY_MATERIAL_MARKER)
}

/**
 * Normalize an endpoint id.
 *
 * Ids reach logs, state files and credential-map keys, so whitespace and control
 * characters are rejected rather than stripped.
 *
 * @param value - untrusted id.
 * @returns the trimmed id, or why it was rejected.
 */
export function validateEndpointId(value: unknown): RuleResult<string> {
  if (typeof value !== 'string') return { ok: false, message: 'must be a string' }
  const trimmed = value.trim()
  if (trimmed.length === 0) return { ok: false, message: 'must be a non-empty string' }
  if (trimmed.length > ENDPOINT_LIMITS.maxIdChars) {
    return { ok: false, message: `must be at most ${ENDPOINT_LIMITS.maxIdChars} characters` }
  }
  if (hasWhitespaceOrControlCharacter(trimmed)) {
    return { ok: false, message: 'must not contain whitespace or control characters' }
  }
  return { ok: true, value: trimmed }
}

/**
 * Normalize a credential reference (a credential-store key, never a key value).
 *
 * @param value - untrusted reference.
 * @returns the trimmed reference, or why it was rejected.
 */
export function validateCredentialReference(value: unknown): RuleResult<string> {
  if (typeof value !== 'string') return { ok: false, message: 'must be a string' }
  const trimmed = value.trim()
  if (trimmed.length === 0) return { ok: false, message: 'must be a non-empty credential reference' }
  if (!CREDENTIAL_REFERENCE_PATTERN.test(trimmed)) {
    // The message deliberately does not echo the input: a malformed value may
    // contain control characters and this text can end up in a log line.
    return {
      ok: false,
      message: 'must be a POSIX-style environment variable name (letters, digits and underscores, not starting with a digit)',
    }
  }
  return { ok: true, value: trimmed }
}

/**
 * Normalize a quota-account grouping key.
 *
 * @param value - untrusted account key.
 * @returns the trimmed key, or why it was rejected.
 */
export function validateAccount(value: unknown): RuleResult<string> {
  if (typeof value !== 'string') return { ok: false, message: 'must be a string' }
  const trimmed = value.trim()
  if (trimmed.length === 0) return { ok: false, message: 'must be a non-empty string' }
  if (trimmed.length > ENDPOINT_LIMITS.maxAccountChars) {
    return { ok: false, message: `must be at most ${ENDPOINT_LIMITS.maxAccountChars} characters` }
  }
  if (hasWhitespaceOrControlCharacter(trimmed)) {
    return { ok: false, message: 'must not contain whitespace or control characters' }
  }
  return { ok: true, value: trimmed }
}

/**
 * Normalize a base URL.
 *
 * The URL is the SSRF boundary: it must be absolute HTTP(S), must not carry
 * userinfo, a query or a fragment, and is capped in length. Trailing slashes are
 * stripped so the core can append `/v1/...` deterministically.
 *
 * @param value - untrusted URL.
 * @returns the normalized URL, or why it was rejected.
 */
export function normalizeBaseURL(value: unknown): RuleResult<string> {
  if (value === undefined || value === null) {
    return { ok: false, message: 'must be an absolute HTTP(S) URL' }
  }
  if (typeof value !== 'string') return { ok: false, message: 'must be a string' }
  const raw = value.trim()
  if (raw.length === 0) return { ok: false, message: 'must be a non-empty absolute HTTP(S) URL' }
  if (raw.length > ENDPOINT_LIMITS.maxBaseURLChars) {
    return { ok: false, message: `must be at most ${ENDPOINT_LIMITS.maxBaseURLChars} characters` }
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, message: 'must be an absolute HTTP(S) URL' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, message: 'must use HTTP or HTTPS' }
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return { ok: false, message: 'must not contain credentials' }
  }
  if (url.search.length > 0) return { ok: false, message: 'must not contain a query string' }
  if (url.hash.length > 0) return { ok: false, message: 'must not contain a fragment' }
  const pathname = url.pathname.replace(/\/+$/u, '')
  return { ok: true, value: `${url.origin}${pathname}` }
}

/**
 * Validate a selection priority.
 *
 * @param value - untrusted priority.
 * @returns the integer priority, or why it was rejected.
 */
export function validatePriority(value: unknown): RuleResult<number> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    return { ok: false, message: 'must be an integer' }
  }
  if (value < ENDPOINT_PRIORITY_RANGE.min || value > ENDPOINT_PRIORITY_RANGE.max) {
    return {
      ok: false,
      message: `must be between ${ENDPOINT_PRIORITY_RANGE.min} and ${ENDPOINT_PRIORITY_RANGE.max} (got ${value})`,
    }
  }
  return { ok: true, value }
}

/**
 * Validate an explicit daily quota.
 *
 * Zero is *not* accepted here: callers that treat zero as "inherit the default"
 * (the pool document and the settings surface) handle that before calling.
 *
 * @param value - untrusted quota.
 * @returns the integer quota, or why it was rejected.
 */
export function validateDailyQuota(value: unknown): RuleResult<number> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    return { ok: false, message: 'must be an integer' }
  }
  if (value < ENDPOINT_DAILY_QUOTA_RANGE.min || value > ENDPOINT_DAILY_QUOTA_RANGE.max) {
    return {
      ok: false,
      message: `must be between ${ENDPOINT_DAILY_QUOTA_RANGE.min} and ${ENDPOINT_DAILY_QUOTA_RANGE.max} (got ${value})`,
    }
  }
  return { ok: true, value }
}

/**
 * Validate an operator-facing label.
 *
 * @param value - untrusted label.
 * @returns the trimmed label (possibly empty), or why it was rejected.
 */
export function validateLabel(value: unknown): RuleResult<string> {
  return validateFreeText(value, ENDPOINT_LIMITS.maxLabelChars)
}

/**
 * Validate an operator-facing note.
 *
 * @param value - untrusted note.
 * @returns the trimmed note (possibly empty), or why it was rejected.
 */
export function validateNote(value: unknown): RuleResult<string> {
  return validateFreeText(value, ENDPOINT_LIMITS.maxNoteChars)
}

/**
 * Validate the `enabled` switch.
 *
 * @param value - untrusted switch value.
 * @returns the boolean, or why it was rejected.
 */
export function validateEnabled(value: unknown): RuleResult<boolean> {
  if (typeof value !== 'boolean') return { ok: false, message: 'must be a boolean' }
  return { ok: true, value }
}

/**
 * Parse one untrusted endpoint row into its normalized shape.
 *
 * Used by the pool document validator (one field error per offending cell) and by
 * the settings surface (a row with any error is dropped). The composition
 * configuration keeps its own orchestration because omitted fields there derive
 * from top-level defaults instead of being rejected.
 *
 * @param input - one row from parsed JSON or the settings document.
 * @returns the normalized endpoint, or every field-level rejection.
 */
export function parseEndpointRow(input: unknown): EndpointRowResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, errors: [{ field: '', message: 'must be an object' }] }
  }
  const row = input as Record<string, unknown>
  const errors: EndpointFieldIssue[] = []
  const endpoint: EndpointRow = { id: '', apiKeyEnv: '' }

  const id = validateEndpointId(row.id)
  if (id.ok) endpoint.id = id.value
  else errors.push({ field: 'id', message: id.message })

  const apiKeyEnv = validateCredentialReference(row.apiKeyEnv)
  if (apiKeyEnv.ok) endpoint.apiKeyEnv = apiKeyEnv.value
  else errors.push({ field: 'apiKeyEnv', message: apiKeyEnv.message })

  const account = optionalString(row.account, validateAccount)
  if (!account.ok) errors.push({ field: 'account', message: account.message })
  else if (account.value !== undefined) endpoint.account = account.value

  const baseURL = optionalString(row.baseURL, normalizeBaseURL)
  if (!baseURL.ok) errors.push({ field: 'baseURL', message: baseURL.message })
  else if (baseURL.value !== undefined) endpoint.baseURL = baseURL.value

  const dailyQuota = optionalNumber(row.dailyQuota, validateDailyQuota, true)
  if (!dailyQuota.ok) errors.push({ field: 'dailyQuota', message: dailyQuota.message })
  else if (dailyQuota.value !== undefined) endpoint.dailyQuota = dailyQuota.value

  const priority = optionalNumber(row.priority, validatePriority, false)
  if (!priority.ok) errors.push({ field: 'priority', message: priority.message })
  else if (priority.value !== undefined) endpoint.priority = priority.value

  const label = optionalString(row.label, validateLabel)
  if (!label.ok) errors.push({ field: 'label', message: label.message })
  else if (label.value !== undefined) endpoint.label = label.value

  const note = optionalString(row.note, validateNote)
  if (!note.ok) errors.push({ field: 'note', message: note.message })
  else if (note.value !== undefined) endpoint.note = note.value

  const enabled = optionalEnabled(row.enabled)
  if (!enabled.ok) errors.push({ field: 'enabled', message: enabled.message })
  else if (enabled.value === false) endpoint.enabled = false

  return errors.length === 0 ? { ok: true, endpoint } : { ok: false, errors }
}

/**
 * Shared free-text rule: string, length bound, no control characters, no key material.
 */
function validateFreeText(value: unknown, maxChars: number): RuleResult<string> {
  if (typeof value !== 'string') return { ok: false, message: 'must be a string' }
  const trimmed = value.trim()
  if (trimmed.length > maxChars) {
    return { ok: false, message: `must be at most ${maxChars} characters` }
  }
  if (hasControlCharacter(trimmed)) {
    return { ok: false, message: 'must not contain control characters' }
  }
  if (containsKeyMaterial(trimmed)) {
    return { ok: false, message: 'must not contain key material' }
  }
  return { ok: true, value: trimmed }
}

/**
 * Optional string field: `undefined`/`null`/blank mean "unset".
 *
 * @param raw - untrusted field.
 * @param parse - strict parser for a present value.
 */
function optionalString(
  raw: unknown,
  parse: (value: unknown) => RuleResult<string>,
): RuleResult<string | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw !== 'string') return { ok: false, message: 'must be a string' }
  if (raw.trim().length === 0) return { ok: true, value: undefined }
  return parse(raw)
}

/**
 * Optional numeric field; {@link zeroMeansUnset} preserves the legacy
 * `dailyQuota: 0` = "use the default" convention of the pool surfaces.
 *
 * @param raw - untrusted field.
 * @param parse - strict parser for a present value.
 * @param zeroMeansUnset - whether a literal `0` means "unset".
 */
function optionalNumber(
  raw: unknown,
  parse: (value: unknown) => RuleResult<number>,
  zeroMeansUnset: boolean,
): RuleResult<number | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (zeroMeansUnset && raw === 0) return { ok: true, value: undefined }
  return parse(raw)
}

/**
 * Optional boolean switch; only `false` is carried, because `true` is the default.
 */
function optionalEnabled(raw: unknown): RuleResult<boolean | undefined> {
  if (raw === undefined) return { ok: true, value: undefined }
  return validateEnabled(raw)
}
