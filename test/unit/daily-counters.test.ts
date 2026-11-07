/**
 * Unit: the persisted "today" counters.
 *
 * The overview claims a real number for today, so the counter has to survive a
 * restart, ignore a stale day and tolerate a corrupt file without throwing.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readDailyCounters } from '../../src/index.js'
import { TelemetryStore, emptyDaily, utcDayKey } from '../../src/telemetry.js'

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

function tempFile(content: string): string {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-daily-'))
  const file = join(workspace, 'telemetry.json')
  writeFileSync(file, content, 'utf8')
  return file
}

describe('daily counters', () => {
  it('counts calls, successes and failures for the day', () => {
    const store = new TelemetryStore()
    const day = utcDayKey()
    store.record({ at: new Date().toISOString(), operation: 'search', endpointId: 'k', ok: true, latencyMs: 5 })
    store.record({ at: new Date().toISOString(), operation: 'search', endpointId: 'k', ok: false, latencyMs: 5, code: 'timeout' })
    const today = store.dailyCounters()
    expect(today.day).toBe(day)
    expect(today).toEqual({ day, calls: 2, succeeded: 1, failed: 1 })
    expect(store.snapshot().today).toEqual({ day, calls: 2, succeeded: 1, failed: 1 })
  })

  it('does not count a cancelled call as a failure', () => {
    const store = new TelemetryStore()
    store.record({ at: new Date().toISOString(), operation: 'search', endpointId: 'k', ok: false, latencyMs: 1, code: 'aborted' })
    expect(store.dailyCounters()).toMatchObject({ calls: 1, succeeded: 0, failed: 0 })
  })

  it('restores counters for the same day and discards a stale day', () => {
    const day = utcDayKey()
    const restored = new TelemetryStore({ day, calls: 7, succeeded: 6, failed: 1 })
    expect(restored.dailyCounters()).toEqual({ day, calls: 7, succeeded: 6, failed: 1 })
    const stale = new TelemetryStore({ day: '2000-01-01', calls: 99, succeeded: 99, failed: 0 })
    expect(stale.dailyCounters()).toEqual(emptyDaily())
  })

  it('reads a persisted file and ignores anything unusable', () => {
    const day = utcDayKey()
    const good = tempFile(JSON.stringify({ day, calls: 3, succeeded: 2, failed: 1 }))
    expect(readDailyCounters(good)).toEqual({ day, calls: 3, succeeded: 2, failed: 1 })

    expect(readDailyCounters('does-not-exist.json')).toBeUndefined()
    const broken = tempFile('{not json')
    expect(readDailyCounters(broken)).toBeUndefined()
    const wrongShape = tempFile(JSON.stringify({ day: 42 }))
    expect(readDailyCounters(wrongShape)).toBeUndefined()
    const noDay = tempFile(JSON.stringify({ calls: 1, succeeded: 1, failed: 0 }))
    expect(readDailyCounters(noDay)).toBeUndefined()
  })
})
