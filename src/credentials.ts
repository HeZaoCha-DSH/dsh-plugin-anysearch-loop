/**
 * Per-operation credential resolution.
 *
 * The N-API contract receives one `Record<endpointId, string>` per call; a
 * missing entry means anonymous access. Resolution happens for every operation
 * (never cached) so a rotated or newly configured credential reaches the next
 * request without a plugin reload. Values are never logged or persisted.
 */

import {
  credentialRef,
  type CredentialRef,
} from '@deepseek-ai/dsh-credentials'
import type { ResolvedEndpoint } from './config.js'
import { AnySearchError } from './engine.js'

/** Placeholder values that mean "not configured" and must not be sent upstream. */
const PLACEHOLDER_VALUES: ReadonlySet<string> = new Set([
  'ANYSEARCH_API_KEY',
  'as_sk_your_key',
])

/** Structural subset of `ctx.credentials` used by the resolver (test seam). */
export interface CredentialService {
  resolve(ref: CredentialRef): Promise<{ value: string } | undefined>
}

/** Async credential-map source consumed by the native engine per operation. */
export type CredentialResolver = () => Promise<Record<string, string | undefined>>

/**
 * Build the per-operation credential resolver for a resolved endpoint list.
 *
 * Disabled endpoints are skipped (they cannot be selected, so their credential
 * reference is not part of an operation). A resolver failure or a placeholder
 * value fails the operation loudly instead of silently downgrading to
 * anonymous access.
 *
 * @param credentials - `ctx.credentials` (or a structural test double).
 * @param endpoints - resolved endpoints.
 * @returns resolver invoked once per engine operation.
 */
export function createCredentialResolver(
  credentials: CredentialService,
  endpoints: readonly ResolvedEndpoint[],
): CredentialResolver {
  const enabled = endpoints.filter((endpoint) => endpoint.enabled)
  // Endpoints normally share one reference (every endpoint defaults to the same
  // `apiKeyEnv`), so resolve each distinct reference once per operation instead
  // of once per endpoint. Resolution stays per-operation: nothing is cached
  // across calls, so a rotated credential still reaches the next request, and
  // every endpoint sharing the reference receives the freshly resolved value.
  const primaryByReference = new Map<string, ResolvedEndpoint>()
  for (const endpoint of enabled) {
    if (!primaryByReference.has(endpoint.apiKeyEnv)) {
      primaryByReference.set(endpoint.apiKeyEnv, endpoint)
    }
  }
  return async (): Promise<Record<string, string | undefined>> => {
    const resolved = await Promise.all(
      [...primaryByReference].map(
        async ([reference, primary]): Promise<[string, string] | undefined> => {
          let value: string | undefined
          try {
            value = (await credentials.resolve(credentialRef(reference)))?.value.trim()
          } catch (error) {
            throw new AnySearchError(
              `credential resolution failed for endpoint "${primary.id}" (reference ${reference})`,
              { code: 'internal', endpointId: primary.id, cause: error },
            )
          }
          if (value === undefined || value.length === 0) return undefined
          if (value === reference || PLACEHOLDER_VALUES.has(value)) {
            throw new AnySearchError(
              `credential for endpoint "${primary.id}" is a placeholder; remove it for anonymous access or configure a valid API key`,
              { code: 'invalid_request', endpointId: primary.id },
            )
          }
          return [reference, value]
        },
      ),
    )
    const byReference = new Map<string, string>()
    for (const entry of resolved) {
      if (entry !== undefined) byReference.set(entry[0], entry[1])
    }
    // Emit in endpoint order so the credential map keeps the same shape it had
    // before the per-reference grouping (the core treats it as a lookup map).
    const entries: Array<[string, string]> = []
    for (const endpoint of enabled) {
      const value = byReference.get(endpoint.apiKeyEnv)
      if (value !== undefined) entries.push([endpoint.id, value])
    }
    return Object.fromEntries(entries)
  }
}
