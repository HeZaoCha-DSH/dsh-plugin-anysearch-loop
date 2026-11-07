/**
 * Type declarations for tools/mock-anysearch/server.mjs.
 * @module tools/mock-anysearch/server
 */

import type { MockOperation } from './scenarios.mjs'

export type { MockOperation } from './scenarios.mjs'

/** Request authentication classification recorded by the mock. */
export interface MockAuthorization {
  readonly scheme: 'none' | 'bearer' | 'other'
}

/** One request recorded by the mock server. */
export interface MockRequestRecord {
  readonly seq: number
  readonly at: number
  readonly requestId: string
  readonly method: string
  readonly path: string
  readonly operation: MockOperation
  readonly endpointId?: string
  readonly scenario: string
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
  readonly authorization: MockAuthorization
  readonly query: Readonly<Record<string, string>>
  readonly bodyText: string
  readonly body: unknown
  readonly bodyTruncated: boolean
  readonly concurrentAtStart: number
  readonly responseStatus: number
}

/** Aggregate request counters. */
export interface MockServerStats {
  /** Requests received since the last clear(), including unrecorded ones. */
  readonly total: number
  /** Full records retained in memory. */
  readonly recorded: number
  /** Requests received but not retained because recording was off or capped. */
  readonly dropped: number
  readonly authorized: number
  readonly anonymous: number
  readonly byOperation: Readonly<Record<string, number>>
  readonly byScenario: Readonly<Record<string, number>>
  readonly byEndpoint: Readonly<Record<string, number>>
  readonly inFlight: number
  readonly maxConcurrency: number
}

/** Filter accepted by MockServer.filterRequests. */
export interface MockRequestFilter {
  readonly operation?: MockOperation
  readonly endpointId?: string
  readonly scenario?: string
}

/** Options accepted by createMockServer. */
export interface MockServerOptions {
  /** 0 (default) picks an ephemeral port. */
  readonly port?: number
  /** Bind address, defaults to 127.0.0.1. */
  readonly host?: string
  /** Initial default scenario name. */
  readonly scenario?: string
  /** Extra path prefix before /v1/*. */
  readonly basePath?: string
  /** Cap for an accepted request body. */
  readonly requestBodyLimitBytes?: number
  /**
   * Retain full request records in memory. Defaults to true; throughput and
   * soak harnesses disable it so the test process does not grow per request.
   */
  readonly recordRequests?: boolean
  /** Cap on retained records; 0 (default) means unbounded while recording. */
  readonly maxRecords?: number
}

/** A running mock server. */
export interface MockServer {
  /** Origin without base path, e.g. http://127.0.0.1:12345 */
  readonly origin: string
  /** Origin plus configured base path; use as an endpoint baseURL. */
  readonly url: string
  readonly port: number
  readonly host: string
  readonly closed: boolean
  /** Current default scenario name. */
  readonly scenario: string
  /** Base URL for one routed endpoint: <url>/ep/<endpointId>. */
  endpointURL(endpointId: string): string
  /** Change the default scenario; throws on an unknown name. */
  setScenario(name: string): void
  /** Assign a scenario to one /ep/<id> route. */
  setEndpointScenario(endpointId: string, name: string): void
  /** Remove every endpoint-specific scenario assignment. */
  clearEndpointScenarios(): void
  /** Recorded requests, in arrival order. */
  requests(): MockRequestRecord[]
  /** Recorded requests filtered by operation and/or endpoint. */
  filterRequests(filter?: MockRequestFilter): MockRequestRecord[]
  /** Aggregate counters, including observed concurrency. */
  stats(): MockServerStats
  /** Drop recorded requests and counters (keeps scenario selection). */
  clear(): void
  /** Drop records and restore the initial default scenario. */
  reset(): void
  /** Wait until a predicate over recorded requests holds. */
  waitFor(predicate: (records: readonly MockRequestRecord[]) => boolean, timeoutMs?: number): Promise<boolean>
  /** Wait until at least count requests were recorded. */
  waitForCount(count: number, timeoutMs?: number): Promise<boolean>
  /** Stop listening and destroy every remaining socket. */
  close(): Promise<void>
}

export declare const MAX_RECORDED_BODY_BYTES: number
export declare const DEFAULT_REQUEST_BODY_LIMIT_BYTES: number
export declare const DEFAULT_WAIT_TIMEOUT_MS: number
export declare function createMockServer(options?: MockServerOptions): Promise<MockServer>
export declare function describeRequest(record: MockRequestRecord): string
export { SCENARIO_NAMES } from './scenarios.mjs'
