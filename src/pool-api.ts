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
import { CREDENTIAL_REFERENCE_PATTERN, validateEndpointId } from './endpoint-rules.js'
import { AnySearchError, type QuotaSnapshot } from './engine.js'
import {
  validatePoolDocument,
  POOL_LIMITS,
  type PoolDocument,
  type PoolEndpointStatus,
  type PoolFieldError,
  type PoolReferenceState,
  type PoolView,
} from './pool-schema.js'
import type { PoolService } from './pool-service.js'
import type { TelemetryStore } from './telemetry.js'
import { UpdateCheckError, type UpdateCheckResult } from './update-check.js'

/** Upper bound for one request body; the document is at most a few kilobytes. */
const MAX_BODY_BYTES = 64 * 1024

/** Longest probe error message echoed to the page (no control characters). */
const MAX_PROBE_ERROR_CHARS = 200

/** Structural view of the composition's `connection` service (admission). */
export interface ConnectionLike {
  admit?(request: IncomingMessage): { rejection?: number } | undefined
  requestRejection?(request: IncomingMessage): number | undefined
}

/** Dependencies of the pool API. */
export interface PoolApiDeps {
  /**
   * Effective pool source shared with the engine holder.
   *
   * The handler never touches the file or the settings service directly: a save
   * goes through the CAS/locking path and a read shows the last good snapshot.
   */
  service: PoolService
  /** Which references resolve; values are never returned. */
  describeReferences: (names: string[]) => Promise<PoolReferenceState[]>
  /** Authoritative validation through the native core; returns a message or undefined. */
  validateWithCore: (document: PoolDocument) => string | undefined | Promise<string | undefined>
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
  /**
   * Run a recovery probe through the live engine.
   *
   * A probe is a **real search request**: a successful probe with non-empty
   * results consumes one chargeable call (the page says so).
   *
   * - `{ endpointId }` forces a single targeted probe (legacy single-row action).
   * - `{ endpointIds }` probes an explicit batch in one bounded-concurrency
   *   round ("一键测活" and the host failure watchdog).
   *
   * Omitted on deployments without a live engine; the route then answers 501.
   *
   * @returns the authoritative quota snapshot (never key material).
   */
  probe?: (request: { endpointId?: string; endpointIds?: string[] }) => Promise<QuotaSnapshot>
  /**
   * Local runtime status read (no network): the live core quota snapshot.
   *
   * The handler maps it to `PoolView.status`, which is the page's only source
   * for the healthy/abnormal badge. Return `undefined` while the engine is not
   * ready; a failure is reported once through `warn` and omits the field.
   */
  runtimeStatus?: () => Promise<QuotaSnapshot | undefined>
  /**
   * On-demand plugin update check (read-only).
   *
   * Only invoked when the user clicks "Check updates" in the settings UI;
   * omitted on deployments that disable update checks (route answers 501).
   */
  checkUpdate?: () => Promise<UpdateCheckResult>
  warn?: (message: string) => void
}

/** Bound and de-control an error message before echoing it to the page. */
function boundedProbeMessage(message: string): string {
  const singleLine = message.replace(/[\r\n\t]+/gu, ' ').replace(/[^\x20-\x7e]/gu, '?')
  return singleLine.length > MAX_PROBE_ERROR_CHARS ? singleLine.slice(0, MAX_PROBE_ERROR_CHARS) : singleLine
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
  const raw = request.headers[name]
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return raw[0]
  return undefined
}

function authority(value: string): { hostname: string; host: string } | undefined {
  try {
    const parsed = new URL(value.includes('://') ? value : `http://${value}`)
    return {
      hostname: parsed.hostname.toLowerCase(),
      host: parsed.host.toLowerCase(),
    }
  } catch {
    return undefined
  }
}

function isLoopbackHost(value: string): boolean {
  const parsed = authority(value)
  if (parsed === undefined) return false
  const host = parsed.hostname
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
  const hostAuthority = host === undefined ? undefined : authority(host)
  if (host === undefined || hostAuthority === undefined || !isLoopbackHost(host)) return 403
  const site = headerValue(request, 'sec-fetch-site')
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return 403
  const origin = headerValue(request, 'origin') ?? headerValue(request, 'referer')
  if (origin === undefined) return undefined
  if (origin.startsWith('dsh-app://')) return undefined
  const originAuthority = authority(origin)
  return originAuthority !== undefined && originAuthority.host === hostAuthority.host ? undefined : 403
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

  /**
   * Runtime status, read once per view.
   *
   * The core snapshot is a local read (no network) but it does take the ledger
   * and pool locks, so it is read per view rather than cached: a stale badge
   * would contradict the "status matches the last real call" contract. One
   * failure is reported and the field is omitted; `GET /pool` never fails
   * because diagnostics are unavailable.
   */
  let statusWarned = false
  const readStatus = async (): Promise<PoolEndpointStatus[] | undefined> => {
    const reader = deps.runtimeStatus
    if (reader === undefined) return undefined
    try {
      const snapshot = await reader()
      if (snapshot === undefined) return undefined
      return snapshot.endpoints.map((endpoint) => ({
        endpointId: endpoint.id,
        enabled: endpoint.enabled,
        auth: endpoint.auth,
        health: endpoint.health,
        consecutiveFailures: endpoint.consecutiveFailures,
        ...endpoint.lastSuccessAt === undefined ? {} : { lastSuccessAt: endpoint.lastSuccessAt },
        ...endpoint.lastErrorAt === undefined ? {} : { lastErrorAt: endpoint.lastErrorAt },
        ...endpoint.lastErrorKind === undefined ? {} : { lastErrorKind: endpoint.lastErrorKind },
        ...endpoint.cooldownUntil === undefined ? {} : { cooldownUntil: endpoint.cooldownUntil },
        ...endpoint.latencyEwmaMs === undefined ? {} : { latencyEwmaMs: endpoint.latencyEwmaMs },
      }))
    } catch (error) {
      if (!statusWarned) {
        statusWarned = true
        deps.warn?.(`runtime status snapshot failed: ${error instanceof AnySearchError ? error.code : 'internal'}`)
      }
      return undefined
    }
  }

  const view = async (): Promise<PoolView> => {
    // The service holds the last good document: a corrupt external write shows the
    // previous snapshot plus a warning instead of an empty pool.
    const document = deps.service.document()
    const names = [...new Set(document.endpoints.map((endpoint) => endpoint.apiKeyEnv))]
    const status = await readStatus()
    return {
      version: document.version,
      revision: document.revision,
      strategy: document.strategy,
      endpoints: document.endpoints.map((endpoint) => ({ ...endpoint })),
      refs: await deps.describeReferences(names),
      limits: POOL_LIMITS,
      warnings: deps.service.warnings(),
      strategyOnly: deps.service.strategyOnly(),
      ...status === undefined ? {} : { status },
      capabilities: [
        'probe',
        'probeAll',
        'status',
        'strategyOnly',
        ...(deps.checkUpdate === undefined ? [] : ['updateCheck']),
      ],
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
      // Pick up an external CLI write before rendering; bounded by the pool TTL.
      await deps.service.refresh()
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
      // A CLI may have added the endpoint seconds ago; refresh before deciding the
      // reference is unknown (the TTL keeps the settings path cheap).
      await deps.service.refresh()
      const known = new Set(deps.service.document().endpoints.map((endpoint) => endpoint.apiKeyEnv))
      if (!CREDENTIAL_REFERENCE_PATTERN.test(reference)) {
        fields.push({ path: 'ref', message: 'must be a POSIX-style reference: letters, digits and underscores' })
      } else if (!known.has(reference)) {
        // Writing an arbitrary reference would let this page overwrite another
        // plugin's credential, so only the pool's own references are writable.
        fields.push({ path: 'ref', message: 'is not used by any endpoint in this pool; add the endpoint first' })
      }
      if (value.length < 8) {
        fields.push({ path: 'value', message: 'is too short to be an API key' })
      }
      // `key_...` is the API key id from the console, not the secret value
      // (`as_sk_...`). Storing an id would merely produce 401s later.
      if (value.startsWith('key_')) {
        fields.push({
          path: 'value',
          message: 'looks like the key id (key_...); paste the secret value starting with as_sk_',
        })
      }
      if (fields.length > 0) {
        send(response, 400, { error: 'invalid', fields })
        return
      }
      try {
        await writer(reference, value)
      } catch (error) {
        // Log only the error class, never the provider message: a failing
        // backend could echo the secret value it refused.
        deps.warn?.(`storing credential ${reference} failed: ${error instanceof Error ? error.name : 'unknown'}`)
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
      if (!CREDENTIAL_REFERENCE_PATTERN.test(reference)) {
        send(response, 400, { error: 'invalid', fields: [{ path: 'ref', message: 'must be a POSIX-style reference' }] })
        return
      }
      // Match POST /key: refresh so a CLI-added row is visible, and refuse to
      // remove references that do not belong to this pool (prevents wiping
      // another plugin's or DSH's own credential).
      await deps.service.refresh()
      const known = new Set(deps.service.document().endpoints.map((endpoint) => endpoint.apiKeyEnv))
      if (!known.has(reference)) {
        send(response, 400, {
          error: 'invalid',
          fields: [{ path: 'ref', message: 'is not used by any endpoint in this pool' }],
        })
        return
      }
      try {
        await remover(reference)
      } catch (error) {
        deps.warn?.(`removing credential ${reference} failed: ${error instanceof Error ? error.name : 'unknown'}`)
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

    if (method === 'GET' && route === '/update-check') {
      const checker = deps.checkUpdate
      if (checker === undefined) {
        send(response, 501, { error: 'unsupported', message: 'update checks are not enabled on this deployment' })
        return
      }
      try {
        send(response, 200, await checker())
      } catch (error) {
        const code = error instanceof UpdateCheckError ? error.code : 'network_error'
        deps.warn?.(`update check failed (code=${code})`)
        send(response, 502, { error: 'update-check-failed', code })
      }
      return
    }

    if (method === 'POST' && route === '/probe') {
      const probe = deps.probe
      if (probe === undefined) {
        send(response, 501, { error: 'unsupported', message: 'this deployment cannot run recovery probes' })
        return
      }
      let raw: string
      try {
        raw = await readBody(request)
      } catch (error) {
        send(response, 413, { error: 'too-large', message: error instanceof Error ? error.message : 'body too large' })
        return
      }
      // The body is optional: `{}` (or an empty body) means "let the pool pick".
      let parsed: unknown = {}
      if (raw.trim().length > 0) {
        try {
          parsed = JSON.parse(raw)
        } catch {
          send(response, 400, { error: 'invalid', fields: [{ path: '', message: 'body must be JSON' }] })
          return
        }
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        send(response, 400, { error: 'invalid', fields: [{ path: '', message: 'body must be an object' }] })
        return
      }
      const body = parsed as Record<string, unknown>
      // `all` is the batch mode ("一键测活" / automatic retry); it targets every
      // saved endpoint that is enabled and has a configured key. Both fields at
      // once is ambiguous, so reject it instead of guessing.
      const all = body.all === true
      if (all && body.endpointId !== undefined && body.endpointId !== null) {
        send(response, 400, {
          error: 'invalid',
          fields: [{ path: 'all', message: 'must not be combined with endpointId' }],
        })
        return
      }
      let endpointId: string | undefined
      if (body.endpointId !== undefined && body.endpointId !== null) {
        const id = validateEndpointId(body.endpointId)
        if (!id.ok) {
          send(response, 400, { error: 'invalid', fields: [{ path: 'endpointId', message: id.message }] })
          return
        }
        endpointId = id.value
      }
      // A CLI may have added the endpoint seconds ago; refresh before deciding it
      // is unknown (the TTL keeps the settings path cheap).
      await deps.service.refresh()
      let target: { id: string; apiKeyEnv: string } | undefined
      let endpointIds: string[] | undefined
      if (all) {
        const candidates = deps.service.document().endpoints.filter((endpoint) => endpoint.enabled !== false)
        const states = candidates.length === 0
          ? []
          : await deps.describeReferences([...new Set(candidates.map((endpoint) => endpoint.apiKeyEnv))])
        const configured = new Set(states.filter((state) => state.configured).map((state) => state.name))
        endpointIds = candidates
          .filter((endpoint) => configured.has(endpoint.apiKeyEnv))
          .map((endpoint) => endpoint.id)
        if (endpointIds.length === 0) {
          send(response, 400, {
            error: 'invalid',
            fields: [{ path: 'all', message: 'no enabled endpoint has a configured API key' }],
          })
          return
        }
      }
      if (endpointId !== undefined) {
        target = deps.service.document().endpoints.find((endpoint) => endpoint.id === endpointId)
        if (target === undefined) {
          send(response, 400, {
            error: 'invalid',
            fields: [{ path: 'endpointId', message: 'is not configured in the pool document' }],
          })
          return
        }
        if (target.apiKeyEnv.length > 0) {
          const [reference] = await deps.describeReferences([target.apiKeyEnv])
          if (reference?.configured !== true) {
            send(response, 409, {
              error: 'credential-missing',
              message: 'this endpoint has no configured API key; configure it before probing',
            })
            return
          }
        }
      }
      try {
        const snapshot = await probe(
          endpointIds === undefined ? { endpointId } : { endpointIds },
        )
        // Older native artifacts ignore `force`/`endpointIds` and return an empty
        // probe array. Never answer "not recovered" for a probe that was not
        // actually attempted; make the mismatch explicit instead.
        if (endpointId !== undefined) {
          const result = snapshot.probe?.find((entry) => entry.endpointId === endpointId)
          if (result === undefined) {
            deps.warn?.(`recovery probe skipped (endpointId=${endpointId}, reason=no-result)`)
            send(response, 502, {
              error: 'probe-skipped',
              code: 'probe_skipped',
              message:
                'the target endpoint was not probed; rebuild the native addon and restart DeepSeek Harness',
            })
            return
          }
          if (result.skipped === true) {
            deps.warn?.(
              `recovery probe skipped (endpointId=${endpointId}, code=${result.errorCode ?? 'unknown'})`,
            )
          }
        } else if (endpointIds !== undefined) {
          const returned = new Set((snapshot.probe ?? []).map((entry) => entry.endpointId))
          const missing = endpointIds.filter((id) => !returned.has(id))
          if (missing.length > 0) {
            deps.warn?.(
              `recovery probe skipped (batch=${String(endpointIds.length)}, missing=${String(missing.length)})`,
            )
            send(response, 502, {
              error: 'probe-skipped',
              code: 'probe_skipped',
              message:
                'the target endpoints were not probed; rebuild the native addon and restart DeepSeek Harness',
            })
            return
          }
        }
        send(response, 200, { ok: true, snapshot })
      } catch (error) {
        const code = error instanceof AnySearchError ? error.code : 'internal'
        deps.warn?.(
          `recovery probe failed (endpointId=${endpointId ?? (endpointIds === undefined ? 'pool' : String(endpointIds.length) + ' endpoints')}, code=${code})`,
        )
        if (error instanceof AnySearchError) {
          send(response, 502, { error: 'probe-failed', code, message: boundedProbeMessage(error.message) })
        } else {
          send(response, 500, { error: 'probe-failed', code: 'internal' })
        }
      }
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
      const coreError = await deps.validateWithCore(result.document)
      if (coreError !== undefined) {
        const fields: PoolFieldError[] = [{ path: '', message: coreError }]
        send(response, 400, { error: 'invalid', fields })
        return
      }
      // Identity is sticky once a row exists. Allowing a rename here would leave
      // the old credential under an unreferenced key (or silently point the row
      // at a ref with no credential), so reject it even for API/CLI callers.
      await deps.service.refresh()
      const current = deps.service.document()
      const identityFields: PoolFieldError[] = []
      for (let index = 0; index < result.document.endpoints.length; index += 1) {
        const endpoint = result.document.endpoints[index]
        if (endpoint === undefined) continue
        const previousById = current.endpoints.find((entry) => entry.id === endpoint.id)
        if (previousById !== undefined && previousById.apiKeyEnv !== endpoint.apiKeyEnv) {
          identityFields.push({
            path: 'endpoints[' + String(index) + '].apiKeyEnv',
            message: 'credential reference is immutable after save; add a new endpoint and delete the old one',
          })
          // One identity error per row: if the new reference already belongs to
          // another endpoint, a second "id is immutable" error on the same row
          // would point at the wrong cell.
          continue
        }
        const previousByRef = current.endpoints.find((entry) => entry.apiKeyEnv === endpoint.apiKeyEnv)
        if (previousByRef !== undefined && previousByRef.id !== endpoint.id) {
          identityFields.push({
            path: 'endpoints[' + String(index) + '].id',
            message: 'endpoint id is immutable after save; add a new endpoint and delete the old one',
          })
        }
      }
      if (identityFields.length > 0) {
        send(response, 400, { error: 'invalid', fields: identityFields })
        return
      }
      // CAS + serialized persist happens inside the service; the response is only
      // rendered after memory already holds the saved document.
      let saved: Awaited<ReturnType<PoolService['save']>>
      try {
        saved = await deps.service.save(result.document)
      } catch (error) {
        deps.warn?.(`pool save failed: ${error instanceof Error ? error.message : String(error)}`)
        send(response, 500, { error: 'write-failed' })
        return
      }
      if (!saved.ok) {
        send(response, 409, { error: 'conflict', revision: saved.conflictRevision })
        return
      }
      send(response, 200, await view())
      return
    }

    send(response, 404, { error: 'not-found' })
  }
}
