/**
 * Error normalization for the AnySearch Loop plugin.
 *
 * The Rust binding throws JS `Error`s with the frozen envelope
 * `AnySearchError:<code>:<json>` (see `docs/contracts/napi-api.md`).
 * `toAnySearchError` strips the prefix, JSON-parses the remainder, and builds
 * the typed `AnySearchError` from the frozen engine contract (`src/engine.ts`).
 *
 * A malformed envelope maps to `internal` without throwing. Messages are
 * bounded and must never contain credentials, query text, full URLs, or 402
 * response bodies; the Rust core owns redaction and this layer truncates as a
 * final guard.
 */

import { WebError } from '@deepseek-ai/dsh-web'
import {
  ANYSEARCH_ERROR_CODES,
  AnySearchError,
  type AnySearchErrorCode,
} from './engine.js'
import { MAX_NATIVE_ERROR_MESSAGE_CHARS } from './limits.js'

const ERROR_PREFIX = 'AnySearchError:'

/** Single source of truth for accepted codes (see `ANYSEARCH_ERROR_CODES`). */
const KNOWN_CODES: ReadonlySet<string> = new Set<string>(ANYSEARCH_ERROR_CODES)

/**
 * Normalize any thrown value into an `AnySearchError`.
 *
 * Already-normalized errors pass through unchanged. A native bridge error is
 * decoded from its frozen envelope; anything else (including a malformed
 * envelope) becomes an `internal` failure with a bounded message. The original
 * value is retained as `cause`.
 *
 * @param error - value caught at an engine/provider/tool boundary.
 * @returns normalized `AnySearchError`.
 */
export function toAnySearchError(error: unknown): AnySearchError {
  if (error instanceof AnySearchError) return error

  if (error instanceof Error) {
    return decodeNativeError(error) ?? internalError(error)
  }

  const text = bounded(typeof error === 'string' ? error : safeString(error))
  return new AnySearchError(text.length > 0 ? text : 'AnySearch operation failed', {
    code: 'internal',
    cause: error,
  })
}

/** Alias kept for the frozen module surface: native bridge errors map through here. */
export function mapNativeError(error: unknown): AnySearchError {
  return toAnySearchError(error)
}

/**
 * Normalize an error at a provider boundary without ever throwing.
 *
 * The providers must always raise a `WebError`; if the normalizer itself fails
 * (a programming error, not an upstream failure) the operation still needs a
 * typed error. Kept here so the search and fetch providers share one wrapper
 * instead of carrying identical private copies.
 *
 * @param error - thrown value from the engine call.
 * @param fallbackMessage - bounded message used when normalization throws.
 * @returns normalized `AnySearchError`.
 */
export function normalizeEngineError(error: unknown, fallbackMessage: string): AnySearchError {
  try {
    return toAnySearchError(error)
  } catch (mappingError) {
    // Defensive: a mapping failure must still surface as a typed error below.
    return new AnySearchError(fallbackMessage, {
      code: 'internal',
      cause: mappingError instanceof Error ? mappingError : error,
    })
  }
}

/**
 * Map a normalized engine error onto the DSH web seam error.
 *
 * @param error - normalized AnySearch error.
 * @param operation - seam operation that failed.
 * @returns `WebError` with the taxonomy-mandated DSH code.
 */
export function toWebError(error: AnySearchError, operation: 'search' | 'fetch'): WebError {
  const message = error.message.length > 0 ? error.message : `AnySearch ${operation} failed`
  return new WebError(message, webErrorCode(error, operation), { cause: error })
}

/**
 * Map the engine taxonomy onto the DSH web seam codes.
 *
 * Fetch preserves the upstream plugin's fine-grained `extract_*` mapping
 * through `upstreamCode`; search keeps the coarser taxonomy mapping.
 */
function webErrorCode(error: AnySearchError, operation: 'search' | 'fetch'): string {
  if (operation === 'fetch') {
    if (error.code === 'aborted' || error.upstreamCode === 'extract_canceled') return 'WEB_ABORTED'
    switch (error.upstreamCode) {
      case 'invalid_extract_url':
        return 'WEB_INVALID_URL'
      case 'extract_target_blocked':
        return 'WEB_BLOCKED_URL'
      case 'extract_content_too_large':
        return 'WEB_FETCH_TOO_LARGE'
      case 'extract_unsupported_content':
        return 'WEB_UNSUPPORTED_CONTENT_TYPE'
      case 'extract_timeout':
        return 'WEB_FETCH_TIMEOUT'
      default:
        break
    }
    if (error.code === 'timeout') return 'WEB_FETCH_TIMEOUT'
    return 'WEB_PROVIDER_ERROR'
  }
  return error.code === 'aborted' ? 'WEB_ABORTED' : 'WEB_PROVIDER_ERROR'
}

/**
 * Decode one frozen native error envelope.
 *
 * Format: `AnySearchError:<code>:<json object>`. Returns `undefined` when the
 * message does not use the envelope, so the caller can fall back to a generic
 * `internal` mapping.
 */
function decodeNativeError(error: Error): AnySearchError | undefined {
  const message = error.message
  if (!message.startsWith(ERROR_PREFIX)) return undefined

  const remainder = message.slice(ERROR_PREFIX.length)
  const separator = remainder.indexOf(':')
  if (separator < 0) return undefined

  const prefixCode = remainder.slice(0, separator).trim()
  const payload = remainder.slice(separator + 1).trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return new AnySearchError(bounded(message), { code: 'internal', cause: error })
  }
  if (!isPlainRecord(parsed)) {
    return new AnySearchError(bounded(message), { code: 'internal', cause: error })
  }

  const jsonCode = typeof parsed.code === 'string' ? parsed.code : undefined
  const code = classifyCode(jsonCode) ?? classifyCode(prefixCode) ?? 'internal'
  const jsonMessage = typeof parsed.message === 'string' ? parsed.message.trim() : ''
  return new AnySearchError(bounded(jsonMessage.length > 0 ? jsonMessage : 'AnySearch operation failed'), {
    code,
    ...stringField(parsed, 'endpointId') === undefined ? {} : { endpointId: stringField(parsed, 'endpointId') },
    ...integerField(parsed, 'httpStatus') === undefined ? {} : { httpStatus: integerField(parsed, 'httpStatus') },
    ...integerField(parsed, 'retryAfterMs') === undefined ? {} : { retryAfterMs: integerField(parsed, 'retryAfterMs') },
    ...stringField(parsed, 'requestId') === undefined ? {} : { requestId: stringField(parsed, 'requestId') },
    ...stringField(parsed, 'upstreamCode') === undefined ? {} : { upstreamCode: stringField(parsed, 'upstreamCode') },
    ...integerField(parsed, 'attempts') === undefined ? {} : { attempts: integerField(parsed, 'attempts') },
    cause: error,
  })
}

function internalError(error: Error): AnySearchError {
  const text = bounded(error.message)
  return new AnySearchError(text.length > 0 ? text : 'AnySearch operation failed', { code: 'internal', cause: error })
}

function classifyCode(value: string | undefined): AnySearchErrorCode | undefined {
  return value !== undefined && KNOWN_CODES.has(value) ? (value as AnySearchErrorCode) : undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function integerField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

function bounded(message: string): string {
  const trimmed = message.trim()
  return trimmed.length <= MAX_NATIVE_ERROR_MESSAGE_CHARS
    ? trimmed
    : trimmed.slice(0, MAX_NATIVE_ERROR_MESSAGE_CHARS - 1) + '…'
}

function safeString(value: unknown): string {
  try {
    return String(value)
  } catch {
    return 'AnySearch operation failed'
  }
}
