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
  return async (): Promise<Record<string, string | undefined>> => {
    const entries = await Promise.all(
      enabled.map(async (endpoint): Promise<[string, string] | undefined> => {
        let resolved: { value: string } | undefined
        try {
          resolved = await credentials.resolve(credentialRef(endpoint.apiKeyEnv))
        } catch (error) {
          throw new AnySearchError(
            `credential resolution failed for endpoint "${endpoint.id}" (reference ${endpoint.apiKeyEnv})`,
            { code: 'internal', endpointId: endpoint.id, cause: error },
          )
        }
        const value = resolved?.value.trim()
        if (value === undefined || value.length === 0) return undefined
        if (value === endpoint.apiKeyEnv || PLACEHOLDER_VALUES.has(value)) {
          throw new AnySearchError(
            `credential for endpoint "${endpoint.id}" is a placeholder; remove it for anonymous access or configure a valid API key`,
            { code: 'invalid_request', endpointId: endpoint.id },
          )
        }
        return [endpoint.id, value]
      }),
    )
    return Object.fromEntries(entries.filter((entry): entry is [string, string] => entry !== undefined))
  }
}
