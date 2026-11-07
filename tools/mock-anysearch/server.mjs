/**
 * Programmable local AnySearch-compatible HTTP server.
 *
 * Implements the four public v1 endpoints used by the plugin —
 * POST /v1/search, POST /v1/extract, GET /v1/domains, GET /v1/sub-domains —
 * with named response scenarios, delay/timeout/socket-reset injection, and
 * request/concurrency recording.
 *
 * Scenario selection precedence (first hit wins):
 *   1. request header  x-mock-scenario: <name>
 *   2. request query   ?scenario=<name>
 *   3. endpoint routing table (see setEndpointScenario) keyed by /ep/<id> prefix
 *   4. the server default scenario
 *
 * Multi-endpoint tests point each endpoint's baseURL at endpointURL('a'),
 * endpointURL('b'), ... and give them independent scenarios.
 *
 * Security: this server never logs request bodies or credentials. Recorded
 * requests are kept in memory for assertions only; use describeRequest() when
 * a failure needs to be printed.
 *
 * @module tools/mock-anysearch/server
 */

import { createServer } from 'node:http'
import {
  buildResponse,
  DEFAULT_SCENARIO,
  getScenario,
  nextRequestId,
  SCENARIO_NAMES,
} from './scenarios.mjs'

/** Cap for the request body text retained per recorded request. */
export const MAX_RECORDED_BODY_BYTES = 64 * 1024

/** Default cap for an accepted request body; larger bodies are rejected. */
export const DEFAULT_REQUEST_BODY_LIMIT_BYTES = 1024 * 1024

/** Default timeout for waitFor helpers. */
export const DEFAULT_WAIT_TIMEOUT_MS = 5000

/**
 * Start a mock AnySearch server.
 *
 * @param {object} [options]
 * @param {number} [options.port] 0 (default) picks an ephemeral port
 * @param {string} [options.host] bind address, defaults to 127.0.0.1
 * @param {string} [options.scenario] initial default scenario
 * @param {string} [options.basePath] extra path prefix before /v1/*
 * @param {number} [options.requestBodyLimitBytes]
 * @param {boolean} [options.recordRequests] retain request records (default true)
 * @param {number} [options.maxRecords] cap retained records; 0 = unbounded
 * @param {boolean} [options.silent] suppress diagnostics (default true)
 * @returns {Promise<MockServer>}
 */
export async function createMockServer(options = {}) {
  const {
    port = 0,
    host = '127.0.0.1',
    scenario: initialScenario = DEFAULT_SCENARIO,
    basePath = '',
    requestBodyLimitBytes = DEFAULT_REQUEST_BODY_LIMIT_BYTES,
    recordRequests = true,
    maxRecords = 0,
  } = options

  getScenario(initialScenario)

  let defaultScenario = initialScenario
  const endpointScenarios = new Map()
  const sequenceCounters = new Map()
  const records = []
  const counters = {
    total: 0,
    dropped: 0,
    authorized: 0,
    anonymous: 0,
    byOperation: Object.create(null),
    byScenario: Object.create(null),
    byEndpoint: Object.create(null),
  }
  const sockets = new Set()
  const pendingResponses = new Set()
  let inFlight = 0
  let maxConcurrency = 0
  let sequence = 0
  let closed = false

  const server = createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      if (closed) return
      const message = error instanceof Error ? error.message : String(error)
      try {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ mock_error: message }))
      } catch {
        response.destroy()
      }
    })
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  async function handleRequest(request, response) {
    inFlight += 1
    if (inFlight > maxConcurrency) maxConcurrency = inFlight
    const concurrentAtStart = inFlight
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      inFlight -= 1
    }
    response.on('finish', settle)
    response.on('close', settle)

    const requestId = nextRequestId()
    const parsedUrl = new URL(request.url ?? '/', 'http://mock.invalid')
    const routed = routeRequest(parsedUrl.pathname, request.method ?? 'GET')

    if (routed.kind === 'health') {
      writeJson(response, 200, { ok: true, scenario: defaultScenario, total: records.length })
      settle()
      return
    }
    if (routed.kind === 'unknown') {
      writeJson(response, 404, { mock_error: 'unknown route', path: parsedUrl.pathname })
      settle()
      return
    }

    const rawBody = await readRequestBody(request, requestBodyLimitBytes)
    const selectedScenario = selectScenario(request, parsedUrl, routed.endpointId)
    const built = buildResponse(selectedScenario, {
      operation: routed.operation,
      requestId,
      endpointId: routed.endpointId,
      selectSequence,
    })

    const record = {
      seq: (sequence += 1),
      at: Date.now(),
      requestId,
      method: request.method ?? 'GET',
      path: parsedUrl.pathname,
      operation: routed.operation,
      endpointId: routed.endpointId,
      scenario: selectedScenario,
      headers: { ...request.headers },
      authorization: describeAuthorization(request.headers),
      query: Object.fromEntries(parsedUrl.searchParams.entries()),
      bodyText: rawBody.slice(0, MAX_RECORDED_BODY_BYTES),
      body: tryParseJson(rawBody),
      bodyTruncated: rawBody.length > MAX_RECORDED_BODY_BYTES,
      concurrentAtStart,
      responseStatus: built.status,
    }
    counters.total += 1
    if (record.authorization.scheme === 'bearer') counters.authorized += 1
    else counters.anonymous += 1
    counters.byOperation[routed.operation] = (counters.byOperation[routed.operation] ?? 0) + 1
    counters.byScenario[selectedScenario] = (counters.byScenario[selectedScenario] ?? 0) + 1
    const endpointKey = routed.endpointId ?? '(default)'
    counters.byEndpoint[endpointKey] = (counters.byEndpoint[endpointKey] ?? 0) + 1
    // Retention is opt-out for throughput harnesses: keeping every record would
    // make the *test process* grow by kilobytes per request and swamp the
    // memory behaviour a perf/soak run is trying to measure.
    if (recordRequests && (maxRecords === 0 || records.length < maxRecords)) {
      records.push(record)
    } else {
      counters.dropped += 1
    }

    if (built.destroy) {
      settle()
      request.socket.destroy()
      return
    }

    if (built.hang) {
      pendingResponses.add(response)
      response.on('close', () => {
        pendingResponses.delete(response)
        settle()
      })
      return
    }

    if (built.delayMs !== undefined && built.delayMs > 0) {
      await delay(built.delayMs)
      if (closed || response.destroyed) {
        settle()
        return
      }
    }

    const headers = {
      'content-type': built.contentType,
      'x-request-id': requestId,
      'x-mock-scenario': selectedScenario,
      ...built.headers,
    }
    if (built.chunked) {
      response.writeHead(built.status, headers)
      const chunkSize = 64 * 1024
      for (let offset = 0; offset < built.bodyText.length; offset += chunkSize) {
        response.write(built.bodyText.slice(offset, offset + chunkSize))
      }
      response.end()
      settle()
      return
    }
    headers['content-length'] = String(Buffer.byteLength(built.bodyText))
    response.writeHead(built.status, headers)
    response.end(built.bodyText)
    settle()
  }

  function selectScenario(request, parsedUrl, endpointId) {
    const headerValue = request.headers['x-mock-scenario']
    if (typeof headerValue === 'string' && headerValue.length > 0) {
      getScenario(headerValue)
      return headerValue
    }
    const queryValue = parsedUrl.searchParams.get('scenario')
    if (queryValue !== null && queryValue.length > 0) {
      getScenario(queryValue)
      return queryValue
    }
    if (endpointId !== undefined) {
      const endpointScenario = endpointScenarios.get(endpointId)
      if (endpointScenario !== undefined) return endpointScenario
    }
    return defaultScenario
  }

  function selectSequence(scenarioName) {
    const sequenceNames = getScenario(scenarioName).sequence
    if (sequenceNames === undefined) return scenarioName
    const useCount = sequenceCounters.get(scenarioName) ?? 0
    sequenceCounters.set(scenarioName, useCount + 1)
    return sequenceNames[Math.min(useCount, sequenceNames.length - 1)]
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      resolve(undefined)
    })
  })

  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('mock server did not report a TCP address')
  }
  const origin = 'http://' + host + ':' + String(address.port)
  const trimmedBasePath = basePath.replace(/\/+$/u, '')
  const baseURL = origin + trimmedBasePath

  const mockServer = {
    /** Origin without any base path, e.g. http://127.0.0.1:12345 */
    origin,
    /** Origin plus configured base path; use as an endpoint baseURL. */
    url: baseURL,
    port: address.port,
    host,
    get closed() {
      return closed
    },
    /** Base URL for one routed endpoint, e.g. http://127.0.0.1:12345/ep/a */
    endpointURL(endpointId) {
      return baseURL + '/ep/' + endpointId
    },
    /** Current default scenario name. */
    get scenario() {
      return defaultScenario
    },
    /** Change the default scenario; throws on an unknown name. */
    setScenario(name) {
      getScenario(name)
      defaultScenario = name
    },
    /** Assign a scenario to one /ep/<id> route. */
    setEndpointScenario(endpointId, name) {
      getScenario(name)
      endpointScenarios.set(endpointId, name)
    },
    /** Remove every endpoint-specific scenario. */
    clearEndpointScenarios() {
      endpointScenarios.clear()
    },
    /** Recorded requests, in arrival order. */
    requests() {
      return records.slice()
    },
    /** Recorded requests filtered by operation and/or endpoint. */
    filterRequests(filter = {}) {
      return records.filter(
        (record) =>
          (filter.operation === undefined || record.operation === filter.operation) &&
          (filter.endpointId === undefined || record.endpointId === filter.endpointId) &&
          (filter.scenario === undefined || record.scenario === filter.scenario),
      )
    },
    /** Count of received requests and per-dimension totals (records optional). */
    stats() {
      return {
        total: counters.total,
        recorded: records.length,
        dropped: counters.dropped,
        authorized: counters.authorized,
        anonymous: counters.anonymous,
        byOperation: { ...counters.byOperation },
        byScenario: { ...counters.byScenario },
        byEndpoint: { ...counters.byEndpoint },
        inFlight,
        maxConcurrency,
      }
    },
    /** Drop recorded requests and counters (keeps scenario selection). */
    clear() {
      records.length = 0
      counters.total = 0
      counters.dropped = 0
      counters.authorized = 0
      counters.anonymous = 0
      for (const key of Object.keys(counters.byOperation)) delete counters.byOperation[key]
      for (const key of Object.keys(counters.byScenario)) delete counters.byScenario[key]
      for (const key of Object.keys(counters.byEndpoint)) delete counters.byEndpoint[key]
      sequenceCounters.clear()
      maxConcurrency = 0
    },
    /** Drop records and restore the initial default scenario. */
    reset() {
      this.clear()
      defaultScenario = initialScenario
      endpointScenarios.clear()
    },
    /**
     * Wait until a predicate over recorded requests holds.
     * @param {(records: object[]) => boolean} predicate
     * @param {number} [timeoutMs]
     * @returns {Promise<boolean>} true when satisfied, false on timeout
     */
    async waitFor(predicate, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (predicate(records)) return true
        await delay(10)
      }
      return predicate(records)
    },
    /** Wait until at least count requests were recorded. */
    waitForCount(count, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS) {
      return this.waitFor((current) => current.length >= count, timeoutMs)
    },
    /** Stop listening and destroy every remaining socket. */
    async close() {
      if (closed) return
      closed = true
      for (const response of pendingResponses) {
        try {
          response.destroy()
        } catch {
          // already gone
        }
      }
      pendingResponses.clear()
      for (const socket of sockets) {
        try {
          socket.destroy()
        } catch {
          // already gone
        }
      }
      sockets.clear()
      await new Promise((resolve) => {
        server.close(() => resolve(undefined))
      })
    },
  }

  return mockServer
}

/** Known scenario names, re-exported for convenience. */
export { SCENARIO_NAMES }

function routeRequest(pathname, method) {
  const segments = pathname.split('/').filter((segment) => segment.length > 0)
  if (segments.length === 1 && segments[0] === '__health') return { kind: 'health' }
  let endpointId
  if (segments[0] === 'ep' && segments.length >= 2) {
    endpointId = segments[1]
    segments.splice(0, 2)
  }
  const path = '/' + segments.join('/')
  if (segments[0] === 'v1') {
    const tail = segments.slice(1).join('/')
    if (tail === 'search' && method === 'POST') return { kind: 'operation', operation: 'search', endpointId }
    if (tail === 'extract' && method === 'POST') return { kind: 'operation', operation: 'extract', endpointId }
    if (tail === 'domains' && method === 'GET') return { kind: 'operation', operation: 'domains', endpointId }
    if (tail === 'sub-domains' && method === 'GET') {
      return { kind: 'operation', operation: 'sub-domains', endpointId }
    }
  }
  return { kind: 'unknown', path }
}

function writeJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  })
  response.end(body)
}

function readRequestBody(request, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    request.on('data', (chunk) => {
      if (tooLarge) return
      size += chunk.length
      if (size > limitBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (tooLarge) {
        resolve('')
        return
      }
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', reject)
  })
}

function tryParseJson(text) {
  if (text.length === 0) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function describeAuthorization(headers) {
  const raw = headers.authorization
  if (typeof raw !== 'string' || raw.length === 0) return { scheme: 'none' }
  const [scheme] = raw.split(' ', 1)
  return { scheme: (scheme ?? '').toLowerCase() === 'bearer' ? 'bearer' : 'other' }
}

/**
 * Render a recorded request without secrets or query text, for failure output.
 * @param {object} record
 * @returns {string}
 */
export function describeRequest(record) {
  return (
    '#' +
    String(record.seq) +
    ' ' +
    record.method +
    ' ' +
    record.path +
    ' op=' +
    record.operation +
    ' endpoint=' +
    (record.endpointId ?? '(default)') +
    ' scenario=' +
    record.scenario +
    ' auth=' +
    record.authorization.scheme +
    ' status=' +
    String(record.responseStatus)
  )
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
