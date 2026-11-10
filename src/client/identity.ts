/**
 * Stable endpoint identity helpers for the settings page.
 *
 * An endpoint id and its credential reference are written into the pool
 * document and used by telemetry, quota ledgers and the credential store.
 * Changing either after the first save would leave the old credential behind
 * under a reference nothing uses. The page therefore generates identities once
 * and treats them as read-only; this module is the pure, testable source of
 * that rule.
 */

import { CREDENTIAL_REFERENCE_PATTERN } from '../endpoint-rules.js'
import { POOL_LIMITS } from '../pool-schema.js'
import { nextSuffix, type Row } from './fields.js'

export { stableUid } from './fields.js'

/** One generated endpoint identity. */
export interface EndpointIdentity {
  id: string
  apiKeyEnv: string
}

/**
 * Generate the next unused default identity.
 *
 * The naming convention matches the existing pool (`key-N` /
 * `ANYSEARCH_KEY_N`); the caller must stop offering an edit action once the row
 * is persisted.
 *
 * @param rows - current editor rows.
 * @returns a unique, schema-valid id/reference pair.
 */
export function nextIdentity(rows: readonly Row[]): EndpointIdentity {
  let suffix = nextSuffix(rows)
  // `nextSuffix` already skips used names; these checks keep the generator
  // inside the same id/credential rules the pool validator enforces.
  for (;;) {
    const identity = { id: 'key-' + String(suffix), apiKeyEnv: 'ANYSEARCH_KEY_' + String(suffix) }
    if (
      identity.id.length <= POOL_LIMITS.maxIdChars &&
      CREDENTIAL_REFERENCE_PATTERN.test(identity.apiKeyEnv)
    ) {
      return identity
    }
    suffix += 1
  }
}

/**
 * Whether a persisted endpoint's identity is frozen.
 *
 * New rows may still receive their generated identity; once the endpoint is on
 * disk the page must not allow id/ref edits.
 *
 * @param persisted - whether the row exists in the saved pool.
 * @returns true when id/apiKeyEnv inputs must be read-only.
 */
export function isIdentityLocked(persisted: boolean): boolean {
  return persisted
}
