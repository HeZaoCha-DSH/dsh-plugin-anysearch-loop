/**
 * Unit: per-operation credential resolution.
 *
 * Contract: credentials are resolved for every operation (never cached), a
 * missing value means anonymous access, disabled endpoints are skipped, and a
 * placeholder or resolver failure fails loudly instead of degrading to
 * anonymous. Values are never logged here.
 */

import { describe, expect, it } from 'vitest'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { createCredentialResolver, type CredentialService } from '../../src/credentials.js'
import { AnySearchError } from '../../src/engine.js'
import { resolvedConfigFixture } from '../fixtures/config.js'

/** Credential double backed by a mutable map; records every resolve. */
function fakeCredentials(initial: Record<string, string> = {}): CredentialService & {
  values: Map<string, string>
  calls: string[]
  failWith?: Error
} {
  const values = new Map(Object.entries(initial))
  const calls: string[] = []
  const double = {
    values,
    calls,
    failWith: undefined as Error | undefined,
    async resolve(ref: CredentialRef): Promise<{ value: string } | undefined> {
      const name = String(ref)
      calls.push(name)
      if (double.failWith !== undefined) throw double.failWith
      const value = values.get(name)
      return value === undefined ? undefined : { value }
    },
  }
  return double
}

/** Resolve a config with two endpoints on distinct credential references. */
function twoEndpointConfig(): ReturnType<typeof resolvedConfigFixture> {
  return resolvedConfigFixture({
    endpoints: [
      { id: 'a', apiKeyEnv: 'KEY_A' },
      { id: 'b', apiKeyEnv: 'KEY_B' },
    ],
  })
}

describe('createCredentialResolver', () => {
  it('maps endpoint ids to resolved values', async () => {
    const credentials = fakeCredentials({ KEY_A: 'value-a', KEY_B: 'value-b' })
    const resolve = createCredentialResolver(credentials, twoEndpointConfig().endpoints)
    await expect(resolve()).resolves.toEqual({ a: 'value-a', b: 'value-b' })
    expect(credentials.calls).toEqual(['KEY_A', 'KEY_B'])
  })

  it('rejects a shared-reference placeholder once and skips disabled endpoints', async () => {
    const placeholder = fakeCredentials({ SHARED: 'ANYSEARCH_API_KEY' })
    const resolver = createCredentialResolver(
      placeholder,
      resolvedConfigFixture({
        endpoints: [
          { id: 'a', apiKeyEnv: 'SHARED' },
          { id: 'b', apiKeyEnv: 'SHARED' },
        ],
      }).endpoints,
    )
    await expect(resolver()).rejects.toThrow(/placeholder/u)
    expect(placeholder.calls).toEqual(['SHARED'])

    // A disabled endpoint never resolves: it cannot be selected.
    const mixed = fakeCredentials({ SHARED: 'shared-value', OTHER: 'other-value' })
    const scoped = createCredentialResolver(
      mixed,
      resolvedConfigFixture({
        endpoints: [
          { id: 'a', apiKeyEnv: 'SHARED' },
          { id: 'b', apiKeyEnv: 'OTHER', enabled: false },
        ],
      }).endpoints,
    )
    await expect(scoped()).resolves.toEqual({ a: 'shared-value' })
    expect(mixed.calls).toEqual(['SHARED'])
  })

  it('resolves one shared reference once and fans the value out to every endpoint', async () => {
    // Endpoints default to the same `apiKeyEnv`, so a 32-endpoint pool must not
    // hit the credential store 32 times for the same reference.
    const credentials = fakeCredentials({ SHARED: 'shared-value' })
    const resolve = createCredentialResolver(
      credentials,
      resolvedConfigFixture({
        endpoints: [
          { id: 'a', apiKeyEnv: 'SHARED' },
          { id: 'b', apiKeyEnv: 'SHARED' },
          { id: 'c', apiKeyEnv: 'SHARED' },
        ],
      }).endpoints,
    )
    await expect(resolve()).resolves.toEqual({
      a: 'shared-value',
      b: 'shared-value',
      c: 'shared-value',
    })
    expect(credentials.calls).toEqual(['SHARED'])
  })

  it('omits endpoints without a configured credential (anonymous access)', async () => {
    const credentials = fakeCredentials({ KEY_A: 'value-a' })
    const resolve = createCredentialResolver(credentials, twoEndpointConfig().endpoints)
    await expect(resolve()).resolves.toEqual({ a: 'value-a' })
  })

  it('omits whitespace-only credentials', async () => {
    const credentials = fakeCredentials({ KEY_A: '   ', KEY_B: 'value-b' })
    const resolve = createCredentialResolver(credentials, twoEndpointConfig().endpoints)
    await expect(resolve()).resolves.toEqual({ b: 'value-b' })
  })

  it('trims a resolved credential', async () => {
    const credentials = fakeCredentials({ KEY_A: '  value-a  ' })
    const resolve = createCredentialResolver(credentials, resolvedConfigFixture({ endpoints: [{ id: 'a', apiKeyEnv: 'KEY_A' }] }).endpoints)
    await expect(resolve()).resolves.toEqual({ a: 'value-a' })
  })

  it('rejects placeholder credentials instead of sending them', async () => {
    for (const placeholder of ['ANYSEARCH_API_KEY', 'as_sk_your_key']) {
      const credentials = fakeCredentials({ KEY_A: placeholder })
      const resolve = createCredentialResolver(
        credentials,
        resolvedConfigFixture({ endpoints: [{ id: 'a', apiKeyEnv: 'KEY_A' }] }).endpoints,
      )
      await expect(resolve()).rejects.toThrow(/placeholder/u)
    }
  })

  it('rejects a value equal to its own reference', async () => {
    const credentials = fakeCredentials({ KEY_A: 'KEY_A' })
    const resolve = createCredentialResolver(
      credentials,
      resolvedConfigFixture({ endpoints: [{ id: 'a', apiKeyEnv: 'KEY_A' }] }).endpoints,
    )
    await expect(resolve()).rejects.toBeInstanceOf(AnySearchError)
  })

  it('wraps a resolver failure as an internal error naming the endpoint', async () => {
    const credentials = fakeCredentials()
    credentials.failWith = new Error('credential store unavailable')
    const resolve = createCredentialResolver(credentials, twoEndpointConfig().endpoints)
    try {
      await resolve()
      throw new Error('expected credential resolution to reject')
    } catch (error) {
      expect(error).toBeInstanceOf(AnySearchError)
      const typed = error as AnySearchError
      expect(typed.code).toBe('internal')
      expect(typed.message).toContain('"a"')
      expect(typed.cause).toBe(credentials.failWith)
    }
  })

  it('skips disabled endpoints entirely', async () => {
    const credentials = fakeCredentials({ KEY_A: 'value-a', KEY_B: 'value-b' })
    const config = resolvedConfigFixture({
      endpoints: [
        { id: 'a', apiKeyEnv: 'KEY_A' },
        { id: 'b', apiKeyEnv: 'KEY_B', enabled: false },
      ],
    })
    const resolve = createCredentialResolver(credentials, config.endpoints)
    await expect(resolve()).resolves.toEqual({ a: 'value-a' })
    expect(credentials.calls).toEqual(['KEY_A'])
  })

  it('re-resolves on every call so rotation reaches the next request', async () => {
    const credentials = fakeCredentials({ KEY_A: 'first-key' })
    const resolve = createCredentialResolver(
      credentials,
      resolvedConfigFixture({ endpoints: [{ id: 'a', apiKeyEnv: 'KEY_A' }] }).endpoints,
    )
    await expect(resolve()).resolves.toEqual({ a: 'first-key' })
    credentials.values.set('KEY_A', 'second-key')
    await expect(resolve()).resolves.toEqual({ a: 'second-key' })
    expect(credentials.calls).toHaveLength(2)
    // A new credential reference from the same resolver call is picked up too.
    credentials.values.delete('KEY_A')
    await expect(resolve()).resolves.toEqual({})
  })

  it('accepts the real credentialRef brand helper', () => {
    expect(String(credentialRef('ANYSEARCH_API_KEY'))).toBe('ANYSEARCH_API_KEY')
  })
})
