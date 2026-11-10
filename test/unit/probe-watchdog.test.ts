/**
 * Unit: host failure-retry watchdog.
 *
 * The watchdog is the only host component that turns a recorded failure into a
 * real (chargeable-on-success) probe without a user action, so these tests pin
 * every safety gate: which endpoints qualify, when one becomes due, the round
 * bound, cancellation and the "never throw from a timer" property. Clock, timers
 * and both engine seams are injected, so nothing here waits for real time or
 * touches the native addon.
 */

import { describe, expect, it } from 'vitest'
import { AnySearchError, type AccountQuota, type EndpointQuota, type QuotaSnapshot } from '../../src/engine.js'
import {
  DEFAULT_PROBE_WATCHDOG_MAX_PER_ROUND,
  DEFAULT_PROBE_WATCHDOG_RETRY_MS,
  DEFAULT_PROBE_WATCHDOG_TICK_MS,
  ProbeWatchdog,
  type ProbeWatchdogOptions,
  type ProbeWatchdogTimers,
} from '../../src/probe-watchdog.js'

/** Fixed reference instant; every timestamp below is relative to it. */
const NOW = Date.parse('2026-11-10T12:00:00.000Z')

/** RFC 3339 instant `offsetMs` away from {@link NOW}. */
function at(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString()
}

/** One endpoint row with safe defaults (enabled, credential, healthy). */
function endpoint(overrides: Partial<EndpointQuota> & Pick<EndpointQuota, 'id'>): EndpointQuota {
  const { id, ...rest } = overrides
  return {
    id,
    host: 'api.anysearch.com',
    account: id,
    auth: 'credential',
    enabled: true,
    priority: 0,
    health: 'healthy',
    consecutiveFailures: 0,
    ...rest,
  }
}

/** One account row with a future reset by default. */
function account(overrides: Partial<AccountQuota> & Pick<AccountQuota, 'account'>): AccountQuota {
  return {
    limit: 1_000,
    used: 0,
    estimatedRemaining: 1_000,
    confidence: 'estimated',
    exhausted: false,
    resetAt: at(86_400_000),
    ...overrides,
  }
}

/** A snapshot containing exactly the given rows. */
function snapshot(endpoints: EndpointQuota[], accounts: AccountQuota[] = []): QuotaSnapshot {
  return {
    generatedAt: at(0),
    day: '2026-11-10',
    resetAt: at(86_400_000),
    accounts,
    endpoints,
    summary: {
      accounts: accounts.length,
      endpoints: endpoints.length,
      totalLimit: 0,
      totalUsed: 0,
      totalEstimatedRemaining: 0,
      exhaustedAccounts: accounts.filter((entry) => entry.exhausted).length,
      healthyEndpoints: endpoints.filter((entry) => entry.health === 'healthy').length,
    },
  }
}

/** A snapshot returned by a probe for the ids it was asked to test. */
function probeSnapshot(endpointIds: readonly string[], recovered = true): QuotaSnapshot {
  const probe = endpointIds.map((endpointId) => ({
    endpointId,
    recovered,
    consumedQuota: recovered,
    message: recovered ? 'recovered' : 'still failing',
  }))
  return { ...snapshot([]), probe }
}

/** Mutable millisecond clock. */
function clock(start = NOW): { now: () => number; advance: (ms: number) => void; set: (value: number) => void } {
  let value = start
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms
    },
    set: (next: number) => {
      value = next
    },
  }
}

interface TimerHandle {
  readonly handler: () => void
  readonly ms: number
  cleared: boolean
  unrefCalls: number
  unref(): void
}

/** Timer double: records the interval period, `unref()` calls and clearing. */
function timersDouble(): { timers: ProbeWatchdogTimers; handles: TimerHandle[] } {
  const handles: TimerHandle[] = []
  return {
    handles,
    timers: {
      setInterval(handler, ms) {
        const handle: TimerHandle = {
          handler,
          ms,
          cleared: false,
          unrefCalls: 0,
          unref() {
            handle.unrefCalls += 1
          },
        }
        handles.push(handle)
        return handle
      },
      clearInterval(handle) {
        ;(handle as TimerHandle).cleared = true
      },
    },
  }
}

/** Let every pending microtask of one `tick()` settle. */
async function flush(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

interface WatchdogFixture {
  watchdog: ProbeWatchdog
  probed: string[][]
  warnings: string[]
  debug: string[]
  clock: ReturnType<typeof clock>
}

/** Build one watchdog with a mutable snapshot source and a recording probe. */
function fixture(options: {
  endpoints: EndpointQuota[]
  accounts?: AccountQuota[]
  probe?: (endpointIds: string[]) => Promise<QuotaSnapshot>
  retryMs?: number
  tickMs?: number
  maxPerRound?: number
  snapshot?: () => Promise<QuotaSnapshot>
  warn?: (message: string) => void
  timers?: ProbeWatchdogTimers
  now?: () => number
}): WatchdogFixture {
  const probed: string[][] = []
  const warnings: string[] = []
  const debug: string[] = []
  const clockDouble = clock(options.now === undefined ? NOW : options.now())
  const probe = options.probe ?? (async (endpointIds: string[]) => probeSnapshot(endpointIds))
  const engineOptions: ProbeWatchdogOptions = {
    snapshot: options.snapshot ?? (async () => snapshot(options.endpoints, options.accounts ?? [])),
    probe: async (endpointIds) => {
      probed.push(endpointIds)
      return probe(endpointIds)
    },
    now: options.now ?? clockDouble.now,
    warn: (message) => {
      warnings.push(message)
      options.warn?.(message)
    },
    debug: (message) => debug.push(message),
  }
  if (options.retryMs !== undefined) engineOptions.retryMs = options.retryMs
  if (options.tickMs !== undefined) engineOptions.tickMs = options.tickMs
  if (options.maxPerRound !== undefined) engineOptions.maxPerRound = options.maxPerRound
  if (options.timers !== undefined) engineOptions.timers = options.timers
  return { watchdog: new ProbeWatchdog(engineOptions), probed, warnings, debug, clock: clockDouble }
}

describe('probe watchdog: which endpoints qualify', () => {
  it('probes a failed endpoint at the retry boundary and not one millisecond early', async () => {
    const failed = endpoint({
      id: 'k1',
      health: 'circuit-open',
      consecutiveFailures: 2,
      lastErrorAt: at(-59_999),
      lastErrorKind: 'upstream_error',
    })
    const { watchdog, probed, clock: tickClock } = fixture({ endpoints: [failed], retryMs: 60_000 })

    expect(await watchdog.tick()).toEqual({ probed: [], skipped: ['k1'] })
    expect(probed).toEqual([])

    tickClock.advance(1)
    expect(await watchdog.tick()).toEqual({ probed: ['k1'], skipped: [] })
    expect(probed).toEqual([['k1']])
  })

  it('uses the later of the last error and the last watchdog attempt', async () => {
    const failed = endpoint({ id: 'k1', health: 'circuit-open', lastErrorAt: at(-120_000) })
    const { watchdog, probed, clock: tickClock } = fixture({ endpoints: [failed], retryMs: 60_000 })

    expect((await watchdog.tick()).probed).toEqual(['k1'])
    // The attempt itself restarts the window even though snapshot.lastErrorAt is old.
    expect((await watchdog.tick()).probed).toEqual([])
    tickClock.advance(59_999)
    expect((await watchdog.tick()).probed).toEqual([])
    tickClock.advance(1)
    expect((await watchdog.tick()).probed).toEqual(['k1'])
    expect(probed).toEqual([['k1'], ['k1']])
  })

  it('never probes a healthy endpoint without a failed outcome', async () => {
    const endpoints = [
      endpoint({ id: 'succeeded', lastSuccessAt: at(-10_000) }),
      endpoint({ id: 'never-used' }),
      endpoint({ id: 'error-then-success', lastErrorAt: at(-20_000), lastSuccessAt: at(-10_000) }),
    ]
    const { watchdog, probed } = fixture({ endpoints })

    expect(await watchdog.tick()).toEqual({
      probed: [],
      skipped: ['succeeded', 'never-used', 'error-then-success'],
    })
    expect(probed).toEqual([])
  })

  it('probes a healthy endpoint whose newest recorded outcome is an error', async () => {
    const endpoints = [
      endpoint({ id: 'error-newest', lastErrorAt: at(-120_000), lastSuccessAt: at(-130_000), lastErrorKind: 'upstream_error' }),
      endpoint({ id: 'error-only', lastErrorAt: at(-120_000), lastErrorKind: 'network_error' }),
    ]
    const { watchdog } = fixture({ endpoints, retryMs: 60_000 })
    expect((await watchdog.tick()).probed).toEqual(['error-newest', 'error-only'])
  })

  it('probes an auth-failed endpoint (the credential may have been rotated)', async () => {
    const failed = endpoint({
      id: 'auth',
      health: 'auth-failed',
      consecutiveFailures: 1,
      lastErrorAt: at(-120_000),
      lastErrorKind: 'auth_failed',
    })
    const { watchdog } = fixture({ endpoints: [failed], retryMs: 60_000 })
    expect((await watchdog.tick()).probed).toEqual(['auth'])
  })

  it('skips disabled, anonymous and unavailable endpoints even when they look failed', async () => {
    const endpoints = [
      endpoint({ id: 'disabled', enabled: false, health: 'circuit-open', lastErrorAt: at(-600_000) }),
      endpoint({ id: 'anonymous', auth: 'anonymous', health: 'circuit-open', lastErrorAt: at(-600_000) }),
      endpoint({ id: 'unavailable', auth: 'unavailable', health: 'circuit-open', lastErrorAt: at(-600_000) }),
    ]
    const { watchdog, probed } = fixture({ endpoints })
    expect(await watchdog.tick()).toEqual({
      probed: [],
      skipped: ['disabled', 'anonymous', 'unavailable'],
    })
    expect(probed).toEqual([])
  })

  it('skips an endpoint whose cooldown has not elapsed, then probes it', async () => {
    const cooling = endpoint({
      id: 'cooling',
      health: 'cooldown',
      lastErrorAt: at(-120_000),
      lastErrorKind: 'rate_limited',
      cooldownUntil: at(30_000),
    })
    const { watchdog, clock: tickClock } = fixture({ endpoints: [cooling], retryMs: 60_000 })
    expect((await watchdog.tick()).probed).toEqual([])
    tickClock.set(Date.parse(cooling.cooldownUntil as string))
    expect((await watchdog.tick()).probed).toEqual(['cooling'])
  })

  it('skips an exhausted endpoint until the account reset, then probes it', async () => {
    const exhausted = endpoint({
      id: 'exhausted',
      account: 'acct-1',
      health: 'exhausted',
      lastErrorAt: at(-600_000),
      lastErrorKind: 'quota_exhausted',
    })
    const resetAt = at(3_600_000)
    const { watchdog, clock: tickClock } = fixture({
      endpoints: [exhausted],
      accounts: [account({ account: 'acct-1', exhausted: true, resetAt })],
    })
    expect((await watchdog.tick()).probed).toEqual([])
    tickClock.set(Date.parse(resetAt) - 1)
    expect((await watchdog.tick()).probed).toEqual([])
    tickClock.set(Date.parse(resetAt))
    expect((await watchdog.tick()).probed).toEqual(['exhausted'])
  })

  it('does not skip an exhausted endpoint when the reset time is unknown', async () => {
    // Nothing proves the account is still blocked, so the bounded probe is the
    // only way to learn whether the daily quota came back.
    const exhausted = endpoint({
      id: 'exhausted',
      account: 'acct-missing',
      health: 'exhausted',
      lastErrorAt: at(-600_000),
    })
    const { watchdog } = fixture({ endpoints: [exhausted], accounts: [] })
    expect((await watchdog.tick()).probed).toEqual(['exhausted'])
  })

  it('excludes a newest invalid_request or aborted outcome', async () => {
    const endpoints = [
      endpoint({ id: 'invalid', health: 'circuit-open', lastErrorAt: at(-600_000), lastErrorKind: 'invalid_request' }),
      endpoint({ id: 'aborted', health: 'circuit-open', lastErrorAt: at(-600_000), lastErrorKind: 'aborted' }),
    ]
    const { watchdog, probed } = fixture({ endpoints })
    expect(await watchdog.tick()).toEqual({ probed: [], skipped: ['invalid', 'aborted'] })
    expect(probed).toEqual([])
  })

  it('only excludes a caller error when it is the newest outcome', async () => {
    // The invalid_request happened first and a later success cleared it; health
    // still lags (circuit-open), so the endpoint is retried.
    const recovered = endpoint({
      id: 'recovered',
      health: 'circuit-open',
      lastErrorAt: at(-600_000),
      lastErrorKind: 'invalid_request',
      lastSuccessAt: at(-300_000),
    })
    const { watchdog } = fixture({ endpoints: [recovered] })
    expect((await watchdog.tick()).probed).toEqual(['recovered'])
  })
})

describe('probe watchdog: round bounds and concurrency', () => {
  /** Five endpoints that all look failed and are all due. */
  function fiveDue(): EndpointQuota[] {
    return Array.from({ length: 5 }, (_value, index) =>
      endpoint({ id: `k${String(index + 1)}`, health: 'circuit-open', lastErrorAt: at(-600_000) }),
    )
  }

  it('launches at most maxPerRound ids per round and reports the overflow', async () => {
    const { watchdog, probed } = fixture({ endpoints: fiveDue(), maxPerRound: 2 })
    expect(await watchdog.tick()).toEqual({ probed: ['k1', 'k2'], skipped: ['k3', 'k4', 'k5'] })
    expect(probed).toEqual([['k1', 'k2']])
  })

  it('rotates through the remaining endpoints on later rounds', async () => {
    const { watchdog } = fixture({ endpoints: fiveDue(), maxPerRound: 2 })
    expect((await watchdog.tick()).probed).toEqual(['k1', 'k2'])
    expect((await watchdog.tick()).probed).toEqual(['k3', 'k4'])
    expect((await watchdog.tick()).probed).toEqual(['k5'])
    expect((await watchdog.tick()).probed).toEqual([])
  })

  it('runs one round at a time and ignores a concurrent tick', async () => {
    let releaseProbe: ((result: QuotaSnapshot) => void) | undefined
    const { watchdog, probed } = fixture({
      endpoints: [endpoint({ id: 'k1', health: 'circuit-open', lastErrorAt: at(-600_000) })],
      probe: () =>
        new Promise<QuotaSnapshot>((resolve) => {
          releaseProbe = resolve
        }),
    })
    const first = watchdog.tick()
    await flush()
    expect(probed).toEqual([['k1']])
    expect(await watchdog.tick()).toEqual({ probed: [], skipped: [] })
    releaseProbe?.(probeSnapshot(['k1']))
    expect((await first).probed).toEqual(['k1'])
  })

  it('defaults to the documented retry threshold, round bound and tick', () => {
    const { handles, timers } = timersDouble()
    const watchdog = new ProbeWatchdog({
      snapshot: async () => snapshot([]),
      probe: async () => probeSnapshot([]),
      timers,
    })
    expect(watchdog.retryMs).toBe(DEFAULT_PROBE_WATCHDOG_RETRY_MS)
    expect(watchdog.maxPerRound).toBe(DEFAULT_PROBE_WATCHDOG_MAX_PER_ROUND)
    expect(watchdog.tickMs).toBe(DEFAULT_PROBE_WATCHDOG_TICK_MS)
    watchdog.start()
    expect(handles[0]?.ms).toBe(DEFAULT_PROBE_WATCHDOG_TICK_MS)
    watchdog.stop()
  })
})

describe('probe watchdog: failures are swallowed, throttled and bounded', () => {
  const FAILED = (): EndpointQuota =>
    endpoint({ id: 'k1', health: 'circuit-open', lastErrorAt: at(-600_000) })

  it('records a throwing probe and does not throw from tick()', async () => {
    const { watchdog, probed, warnings } = fixture({
      endpoints: [FAILED()],
      probe: async () => {
        throw new AnySearchError('upstream returned as_sk_secret query text', { code: 'upstream_error' })
      },
    })
    await expect(watchdog.tick()).resolves.toEqual({ probed: ['k1'], skipped: [] })
    expect(probed).toEqual([['k1']])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('code=upstream_error')
    expect(warnings[0]).toContain('k1')
    // Only the endpoint id and the normalized code reach the log.
    expect(warnings[0]).not.toContain('as_sk_')
    expect(warnings[0]).not.toContain('query')
  })

  it('warns once per endpoint+code per hour and again for a new code', async () => {
    let code: 'upstream_error' | 'network_error' = 'upstream_error'
    const { watchdog, clock: tickClock, warnings } = fixture({
      endpoints: [FAILED()],
      retryMs: 60_000,
      probe: async () => {
        throw new AnySearchError('probe failed', { code })
      },
    })
    await watchdog.tick()
    expect(warnings).toHaveLength(1)

    tickClock.advance(60_000)
    await watchdog.tick()
    // Same endpoint and code inside the hour: throttled.
    expect(warnings).toHaveLength(1)

    code = 'network_error'
    tickClock.advance(60_000)
    await watchdog.tick()
    expect(warnings).toHaveLength(2)
    expect(warnings[1]).toContain('code=network_error')

    tickClock.advance(3_600_000)
    await watchdog.tick()
    expect(warnings).toHaveLength(3)
  })

  it('swallows a failing snapshot, warns once and keeps ticking', async () => {
    let reads = 0
    const { watchdog, probed, clock: tickClock, warnings } = fixture({
      endpoints: [],
      snapshot: async () => {
        reads += 1
        throw new AnySearchError('state lock unavailable', { code: 'internal' })
      },
    })
    await expect(watchdog.tick()).resolves.toEqual({ probed: [], skipped: [] })
    await expect(watchdog.tick()).resolves.toEqual({ probed: [], skipped: [] })
    expect(reads).toBe(2)
    expect(probed).toEqual([])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('code=internal')

    tickClock.advance(3_600_000)
    await watchdog.tick()
    expect(warnings).toHaveLength(2)
  })

  it('never throws when the warn sink itself throws', async () => {
    const { watchdog } = fixture({
      endpoints: [FAILED()],
      warn: () => {
        throw new Error('logger exploded')
      },
      probe: async () => {
        throw new AnySearchError('boom', { code: 'internal' })
      },
    })
    await expect(watchdog.tick()).resolves.toEqual({ probed: ['k1'], skipped: [] })
  })

  it('does not throw when the timer factory throws, and stays stoppable', () => {
    const watchdog = new ProbeWatchdog({
      snapshot: async () => snapshot([]),
      probe: async () => probeSnapshot([]),
      timers: {
        setInterval() {
          throw new Error('timer service unavailable')
        },
        clearInterval() {
          throw new Error('unreachable')
        },
      },
      warn: () => undefined,
    })
    expect(() => watchdog.start()).not.toThrow()
    expect(() => watchdog.stop()).not.toThrow()
  })
})

describe('probe watchdog: timer lifecycle', () => {
  it('starts one interval, unrefs it, and stop() is idempotent', () => {
    const { timers, handles } = timersDouble()
    const watchdog = new ProbeWatchdog({
      snapshot: async () => snapshot([]),
      probe: async () => probeSnapshot([]),
      timers,
      retryMs: 60_000,
    })
    watchdog.start()
    watchdog.start()
    expect(handles).toHaveLength(1)
    // The tick follows the default cadence even when the retry threshold differs.
    expect(handles[0]?.ms).toBe(DEFAULT_PROBE_WATCHDOG_TICK_MS)
    // A watchdog must never keep the host process alive on its own.
    expect(handles[0]?.unrefCalls).toBe(1)

    watchdog.stop()
    watchdog.stop()
    expect(handles[0]?.cleared).toBe(true)

    // A stopped watchdog does no work even if a stale timer fires.
    handles[0]?.handler()
    expect(watchdog.view().lastRunAt).toBeUndefined()
  })

  it('can be restarted after stop and honours an explicit tick', async () => {
    const { timers, handles } = timersDouble()
    let reads = 0
    const watchdog = new ProbeWatchdog({
      snapshot: async () => {
        reads += 1
        return snapshot([])
      },
      probe: async () => probeSnapshot([]),
      timers,
      retryMs: 60_000,
      tickMs: 5_000,
    })
    watchdog.start()
    watchdog.stop()
    watchdog.start()
    expect(handles).toHaveLength(2)
    expect(handles[1]?.ms).toBe(5_000)
    expect(handles[0]?.cleared).toBe(true)

    handles[1]?.handler()
    await flush()
    expect(reads).toBe(1)
    watchdog.stop()
    expect(handles[1]?.cleared).toBe(true)
  })

  it('polls on the timer seam with one round per tick', async () => {
    const { timers, handles } = timersDouble()
    const { watchdog, probed } = fixture({
      endpoints: [endpoint({ id: 'k1', health: 'circuit-open', lastErrorAt: at(-600_000) })],
      timers,
      retryMs: 60_000,
    })
    watchdog.start()
    handles[0]?.handler()
    await flush()
    expect(probed).toEqual([['k1']])
    // The attempt restarts the window: a second tick right away does nothing.
    handles[0]?.handler()
    await flush()
    expect(probed).toEqual([['k1']])
    watchdog.stop()
  })
})

describe('probe watchdog: diagnostics', () => {
  it('reports counters and accumulates recovered probes without payloads', async () => {
    const endpoints = [
      endpoint({ id: 'k1', health: 'circuit-open', lastErrorAt: at(-600_000) }),
      endpoint({ id: 'k2', lastSuccessAt: at(-10_000) }),
    ]
    const { watchdog, clock: tickClock } = fixture({ endpoints, retryMs: 60_000, maxPerRound: 1 })

    expect(watchdog.view()).toEqual({
      retryMs: 60_000,
      lastProbed: 0,
      lastSkipped: 0,
      lastRecovered: 0,
    })
    expect(watchdog.view()).not.toHaveProperty('lastRunAt')

    await watchdog.tick()
    const first = watchdog.view()
    expect(first.lastRunAt).toBe(new Date(NOW).toISOString())
    expect(first.lastProbed).toBe(1)
    expect(first.lastSkipped).toBe(1)
    expect(first.lastRecovered).toBe(1)

    tickClock.advance(60_000)
    await watchdog.tick()
    expect(watchdog.view().lastRecovered).toBe(2)

    // Diagnostics stay a plain counter view: no endpoint ids or payloads.
    expect(JSON.stringify(watchdog.view())).not.toContain('k1')
  })

  it('counts skipped reasons without probing them', async () => {
    const { watchdog } = fixture({
      endpoints: [
        endpoint({ id: 'disabled', enabled: false }),
        endpoint({ id: 'healthy', lastSuccessAt: at(-1_000) }),
        endpoint({ id: 'failed', health: 'circuit-open', lastErrorAt: at(-600_000) }),
      ],
    })
    await watchdog.tick()
    expect(watchdog.view().lastProbed).toBe(1)
    expect(watchdog.view().lastSkipped).toBe(2)
  })
})
