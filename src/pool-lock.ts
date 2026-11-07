/**
 * Cross-process advisory lock for one on-disk document (the key pool).
 *
 * `pool.json` has two kinds of writers: the host process (settings page save)
 * and the CLI (`scripts/anysearch-keys.mjs`). The in-process write queue in
 * `PoolStore` cannot serialize another process, so two writers could both pass
 * the revision CAS and silently lose one edit (see
 * `docs/contracts/pool-document.md` §6). This module adds the missing
 * cross-process exclusivity:
 *
 * - the lock is a sibling file (`<file>.lock`) created with `open(..., 'wx')`,
 *   so exactly one process wins the creation race;
 * - the winner writes `{ pid, startedAt }` and runs the critical section;
 * - the lock is released in `finally`, including when the section throws;
 * - a lock older than {@link POOL_LOCK_STALE_MS} is considered abandoned (a
 *   crashed writer, or a killed `pnpm` run) and is removed by the next waiter;
 * - a waiter gives up after {@link POOL_LOCK_TIMEOUT_MS} with
 *   {@link PoolLockTimeoutError}, which the save route maps to a 409.
 *
 * The lock is advisory: a writer that does not participate (another tool
 * editing the file directly) is not blocked. That is acceptable because the
 * document is validated on read and the revision CAS still detects concurrent
 * changes from participating writers.
 *
 * The lock file lives next to the document on purpose: it travels with
 * `$DSH_HOME` and needs no global path, and a deleted/renamed directory takes
 * the lock with it.
 */

import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

/** How long a waiter keeps trying before reporting a conflict. */
export const POOL_LOCK_TIMEOUT_MS = 2_000

/** Age after which a lock is treated as abandoned by a crashed writer. */
export const POOL_LOCK_STALE_MS = 30_000

/** Minimum delay between two acquisition attempts. */
const LOCK_RETRY_MIN_MS = 20

/** Extra random delay so two waiters do not retry in lockstep. */
const LOCK_RETRY_JITTER_MS = 30

/** Raised when the lock cannot be acquired within {@link POOL_LOCK_TIMEOUT_MS}. */
export class PoolLockTimeoutError extends Error {
  /** Lock file that stayed busy. */
  readonly lockFile: string

  constructor(lockFile: string, timeoutMs: number) {
    super(
      `pool document is locked by another process (waited ${timeoutMs} ms); retry the save`,
    )
    this.name = 'PoolLockTimeoutError'
    this.lockFile = lockFile
  }
}

/** Test seams for the lock; production uses the defaults. */
export interface PoolLockOptions {
  /** Acquisition budget in milliseconds; defaults to {@link POOL_LOCK_TIMEOUT_MS}. */
  timeoutMs?: number
  /** Age after which an existing lock is stolen; defaults to {@link POOL_LOCK_STALE_MS}. */
  staleMs?: number
  /** Millisecond clock, injectable for tests. */
  now?: () => number
  /** Sleep function, injectable for tests. */
  sleep?: (ms: number) => Promise<void>
}

/** Owner record written into the lock file (safe: pid and timestamp only). */
interface LockRecord {
  pid: number
  startedAt: number
}

/** Path of the lock file belonging to one document. */
export function poolLockFile(file: string): string {
  return `${file}.lock`
}

/**
 * Run `task` while holding the cross-process lock for `file`.
 *
 * @param file - document being written (the lock is `<file>.lock`).
 * @param task - critical section; its result is returned unchanged.
 * @param options - test seams for clock/sleep/budgets.
 * @returns the task result.
 * @throws PoolLockTimeoutError when the lock is still held at the deadline.
 */
export async function withPoolLock<T>(
  file: string,
  task: () => Promise<T>,
  options: PoolLockOptions = {},
): Promise<T> {
  const lockFile = poolLockFile(file)
  await mkdir(dirname(lockFile), { recursive: true })
  const timeoutMs = options.timeoutMs ?? POOL_LOCK_TIMEOUT_MS
  const staleMs = options.staleMs ?? POOL_LOCK_STALE_MS
  const now = options.now ?? ((): number => Date.now())
  const sleep = options.sleep ?? defaultSleep
  const deadline = now() + timeoutMs

  for (;;) {
    if (await tryCreateLock(lockFile, now())) {
      try {
        return await task()
      } finally {
        await removeLock(lockFile)
      }
    }
    if (await isStaleLock(lockFile, now(), staleMs)) {
      // Best effort: if another waiter steals it first, the next create attempt
      // reports EEXIST and the loop continues with a smaller wait budget.
      await removeLock(lockFile)
      continue
    }
    if (now() >= deadline) throw new PoolLockTimeoutError(lockFile, timeoutMs)
    await sleep(LOCK_RETRY_MIN_MS + Math.floor(Math.random() * LOCK_RETRY_JITTER_MS))
  }
}

/**
 * Try to create the lock atomically.
 *
 * @returns `true` when this process created the lock, `false` when it already exists.
 */
async function tryCreateLock(lockFile: string, startedAt: number): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(lockFile, 'wx')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  const record: LockRecord = { pid: process.pid, startedAt }
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8')
  } catch (error) {
    // A lock we cannot describe must not block every other writer.
    try {
      await handle.close()
    } catch {
      // The write error is the actionable failure.
    }
    await removeLock(lockFile)
    throw error
  }
  await handle.close()
  return true
}

/** Whether an existing lock is older than the stale budget. */
async function isStaleLock(lockFile: string, now: number, staleMs: number): Promise<boolean> {
  let startedAt: number | undefined
  try {
    const raw = await readFile(lockFile, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (typeof record.startedAt === 'number' && Number.isFinite(record.startedAt)) {
        startedAt = record.startedAt
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    // Unreadable/malformed lock: fall back to the file mtime below.
  }
  if (startedAt === undefined) {
    try {
      const info = await stat(lockFile)
      startedAt = info.mtimeMs
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      return false
    }
  }
  // A start time in the future (clock skew) must not be treated as stale: that
  // would steal a lock a live writer is holding.
  const age = now - startedAt
  return age >= staleMs
}

/** Remove the lock file, ignoring a concurrent unlink. */
async function removeLock(lockFile: string): Promise<void> {
  try {
    await unlink(lockFile)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      // Best effort: the waiter retries until the timeout, which is actionable.
    }
  }
}

/** Default sleep used between acquisition attempts. */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}
