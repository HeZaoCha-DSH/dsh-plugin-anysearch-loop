/**
 * HTTP surface behind the settings page (`/api/anysearch-loop/pool`).
 *
 * Two rules drive the design:
 *
 * 1. The prefix outranks the kernel's `/api` in webServer's longest-prefix
 *    dispatch, so every request runs the same admission fence the app applies to
 *    its own API routes before the handler is allowed to answer.
 * 2. The response never carries key material: credential values stay in the DSH
 *    store, and the handler only reports whether a reference resolves.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  validatePoolDocument,
  POOL_LIMITS,
  type PoolDocument,
  type PoolFieldError,
  type PoolReferenceState,
  type PoolView,
} from './pool-schema.js'
import type { PoolStore } from './pool-store.js'
import type { TelemetryStore } from './telemetry.js'

/** Upper bound for one request body; the document is at most a few kilobytes. */
const MAX_BODY_BYTES = 64 * 1024

/** Structural view of the composition's `connection` service (admission). */
export interface ConnectionLike {
  admit?(request: IncomingMessage): { rejection?: number } | undefined
  requestRejection?(request: IncomingMessage): number | undefined
}

/** Dependencies of the pool API. */
export interface PoolApiDeps {
  store: PoolStore
  /** Which references resolve; values are never returned. */
  describeReferences: (names: string[]) => Promise<PoolReferenceState[]>
  /** Authoritative validation through the native core; returns a message or undefined. */
  validateWithCore: (document: PoolDocument) => string | undefined
  /** Late-bound admission service: the composition may publish it after load. */
  connection: () => ConnectionLike | undefined
  /** Per-endpoint call telemetry, when recording is enabled. */
  telemetry?: TelemetryStore
  /**
   * Store one secret under a credential reference.
   *
   * Write-only: the implementation must persist the value and never return it.
   * When the host has no credential writer the route answers 501 with an
   * actionable message instead of silently dropping the key.
   */
  writeSecret?: (reference: string, value: string) => Promise<void>
  /** Remove a stored secret. The endpoint then falls back to anonymous access. */
  removeSecret?: (reference: string) => Promise<void>
  warn?: (message: string) => void
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
  const raw = request.headers[name]
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return raw[0]
  return undefined
}

function authorityHost(value: string): string | undefined {
  try {
    return new URL(value.includes('://') ? value : `http://${value}`).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

function isLoopbackHost(value: string): boolean {
  const host = authorityHost(value)
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

/**
 * Decide one request: an HTTP status to reject with, or `undefined` to proceed.
 *
 * Uses the composition's own admission when it is mounted, and otherwise a
 * structural replica (loopback host, no cross-site fetch, Origin/Referer match)
 * so the plugin is never weaker than the app on a composition without it.
 */
export function rejectionFor(
  request: IncomingMessage,
  connection: ConnectionLike | undefined,
): number | undefined {
  if (connection !== undefined) {
    try {
      if (typeof connection.admit === 'function') {
        const decision = connection.admit(request)
        const status = decision !== null && typeof decision === 'object' ? decision.rejection : undefined
        return typeof status === 'number' ? status : undefined
      }
      if (typeof connection.requestRejection === 'function') {
        const status = connection.requestRejection(request)
        return typeof status === 'number' ? status : undefined
      }
    } catch {
      // Never bypass browser authentication when a mounted service fails.
      return 503
    }
  }

  const host = headerValue(request, 'host')
  if (host === undefined || !isLoopbackHost(host)) return 403
  const site = headerValue(request, 'sec-fetch-site')
  if (site === 'cross-site') return 403
  const origin = headerValue(request, 'origin') ?? headerValue(request, 'referer')
  if (origin === undefined) return undefined
  if (origin.startsWith('dsh-app://')) return undefined
  const originHost = authorityHost(origin)
  const hostName = authorityHost(host)
  return originHost !== undefined && originHost === hostName ? undefined : 403
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new RangeError('request body is too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Build the handler registered on the plugin's web-server prefix. */
export function createPoolHandler(deps: PoolApiDeps) {
  const send = (response: ServerResponse, status: number, payload: unknown): void => {
    const body = JSON.stringify(payload)
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(body)),
    })
    response.end(body)
  }

  const view = async (): Promise<PoolView> => {
    const document = deps.store.read()
    const names = [...new Set(document.endpoints.map((endpoint) => endpoint.apiKeyEnv))]
    return {
      revision: document.revision,
      strategy: document.strategy,
      endpoints: document.endpoints.map((endpoint) => ({ ...endpoint })),
      refs: await deps.describeReferences(names),
      limits: POOL_LIMITS,
      warnings: deps.store.currentWarnings(),
    }
  }

  return async function handler(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const rejection = rejectionFor(request, deps.connection())
    if (rejection !== undefined) {
      send(response, rejection, { error: rejection === 401 ? 'unauthorized' : rejection === 503 ? 'admission-unavailable' : 'forbidden' })
      return
    }
    const url = new URL(request.url ?? '/', 'http://localhost')
    const route = url.pathname.replace(/^\/api\/anysearch-loop/, '').replace(/\/+$/, '')
    const method = String(request.method ?? 'GET').toUpperCase()

    if (method === 'GET' && route === '/pool') {
      send(response, 200, await view())
      return
    }

    if (method === 'POST' && route === '/key') {
      const writer = deps.writeSecret
      if (writer === undefined) {
        send(response, 501, { error: 'unsupported', message: 'this deployment cannot store credentials' })
        return
      }
      let raw: string
      try {
        raw = await readBody(request)
      } catch (error) {
        send(response, 413, { error: 'too-large', message: error instanceof Error ? error.message : 'body too large' })
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        send(response, 400, { error: 'invalid', fields: [{ path: '', message: 'body must be JSON' }] })
        return
      }
      const body =
        typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : undefined
      if (body === undefined) {
        send(response, 400, { error: 'invalid', fields: [{ path: '', message: 'body must be an object' }] })
        return
      }
      const reference = typeof body.ref === 'string' ? body.ref.trim() : ''
      const value = typeof body.value === 'string' ? body.value.trim() : ''
      const fields: PoolFieldError[] = []
      const known = new Set(deps.store.read().endpoints.map((endpoint) => endpoint.apiKeyEnv))
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(reference)) {
        fields.push({ path: 'ref', message: 'must be a POSIX-style reference: letters, digits and underscores' })
      } else if (!known.has(reference)) {
        // Writing an arbitrary reference would let this page overwrite another
        // plugin's credential, so only the pool's own references are writable.
        fields.push({ path: 'ref', message: 'is not used by any endpoint in this pool; add the endpoint first' })
      }
      if (value.length < 8) {
        fields.push({ path: 'value', message: 'is too short to be an API key' })
      }
      if (fields.length > 0) {
        send(response, 400, { error: 'invalid', fields })
        return
      }
      try {
        await writer(reference, value)
      } catch (error) {
        deps.warn?.(`storing credential ${reference} failed: ${error instanceof Error ? error.message : String(error)}`)
        // Fixed text: a provider message could quote the value it refused.
        send(response, 500, { error: 'write-failed', message: 'the credential store refused the write' })
        return
      }
      send(response, 200, await view())
      return
    }

    if (method === 'POST' && route === '/key/remove') {
      const remover = deps.removeSecret
      if (remover === undefined) {
        send(response, 501, { error: 'unsupported', message: 'this deployment cannot remove credentials' })
        return
      }
      let raw: string
      try {
        raw = await readBody(request)
      } catch {
        send(response, 413, { error: 'too-large' })
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        send(response, 400, { error: 'invalid', fields: [{ path: '', message: 'body must be JSON' }] })
        return
      }
      const body =
        typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : undefined
      const reference = body === undefined || typeof body.ref !== 'string' ? '' : body.ref.trim()
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(reference)) {
        send(response, 400, { error: 'invalid', fields: [{ path: 'ref', message: 'must be a POSIX-style reference' }] })
        return
      }
      try {
        await remover(reference)
      } catch (error) {
        deps.warn?.(`removing credential ${reference} failed: ${error instanceof Error ? error.message : String(error)}`)
        send(response, 500, { error: 'write-failed', message: 'the credential store refused the removal' })
        return
      }
      send(response, 200, await view())
      return
    }

    if (method === 'GET' && route === '/telemetry') {
      const telemetry = deps.telemetry
      if (telemetry === undefined) {
        send(response, 200, { generatedAt: new Date().toISOString(), endpoints: [], totals: { calls: 0, succeeded: 0, failed: 0, successRate: 1 } })
        return
      }
      const only = url.searchParams.get('endpoint') ?? undefined
      send(response, 200, telemetry.snapshot(only))
      return
    }

    if (method === 'POST' && route === '/pool') {
      let raw: string
      try {
        raw = await readBody(request)
      } catch (error) {
        send(response, 413, { error: 'too-large', message: error instanceof Error ? error.message : 'body too large' })
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        send(response, 400, { error: 'invalid', fields: [{ path: '', message: 'body must be JSON' }] })
        return
      }
      const result = validatePoolDocument(parsed)
      if (!result.ok) {
        send(response, 400, { error: 'invalid', fields: result.fields })
        return
      }
      const current = deps.store.read()
      if (result.document.revision !== current.revision) {
        send(response, 409, { error: 'conflict', revision: current.revision })
        return
      }
      const coreError = deps.validateWithCore(result.document)
      if (coreError !== undefined) {
        const fields: PoolFieldError[] = [{ path: '', message: coreError }]
        send(response, 400, { error: 'invalid', fields })
        return
      }
      try {
        deps.store.write(result.document)
      } catch (error) {
        deps.warn?.(`pool save failed: ${error instanceof Error ? error.message : String(error)}`)
        send(response, 500, { error: 'write-failed' })
        return
      }
      send(response, 200, await view())
      return
    }

    send(response, 404, { error: 'not-found' })
  }
}
