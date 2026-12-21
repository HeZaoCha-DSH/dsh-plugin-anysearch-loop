/**
 * Startup restore for the persisted "today" call counters.
 *
 * This is the only synchronous file read in the telemetry path, and it runs once
 * while the plugin fiber is loading (before any request can be served). The
 * request path persists through `src/telemetry-persister.ts`, which uses
 * `node:fs/promises` only.
 *
 * Only four integers are read; a missing or corrupt file simply starts the day
 * over, because the number is an operational hint rather than an account of record.
 */

import { readFileSync, statSync } from 'node:fs'
import type { DailyCounters } from './telemetry.js'
import { MAX_TELEMETRY_SNAPSHOT_BYTES } from './telemetry-persister.js'

/**
 * Restore today's call counters from disk.
 *
 * @param file - telemetry file inside `$DSH_HOME/storages/anysearch-loop`.
 * @returns the persisted counters, or `undefined` when the file is missing or unusable.
 */
export function readDailyCounters(file: string): DailyCounters | undefined {
  try {
    if (statSync(file).size > MAX_TELEMETRY_SNAPSHOT_BYTES) return undefined
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const record = parsed as Record<string, unknown>
    const day = typeof record.day === 'string' ? record.day : ''
    const calls = typeof record.calls === 'number' ? record.calls : 0
    const succeeded = typeof record.succeeded === 'number' ? record.succeeded : 0
    const failed = typeof record.failed === 'number' ? record.failed : 0
    if (day.length === 0) return undefined
    return { day, calls, succeeded, failed }
  } catch {
    return undefined
  }
}
