/**
 * Unit: cross-process pool lock (S1).
 *
 * The lock is the only thing that makes the pool revision CAS strict across the
 * host and the CLI, so these tests pin the whole lifecycle: atomic creation,
 * owner record, release on success/failure, bounded waiting, stale-lock
 * recovery, and the fact that another *process* is actually excluded (not just
 * another promise in the same process).
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  POOL_LOCK_STALE_MS,
  POOL_LOCK_TIMEOUT_MS,
  PoolLockTimeoutError,
  poolLockFile,
  withPoolLock,
} from '../../src/pool-lock.js'

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

function tempFile(): string {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-lock-'))
  return join(workspace, 'pool.json')
}

/** Poll a predicate until it is true (bounded). */
async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (predicate()) return
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10)
    })
  }
  throw new Error('timed out waiting for ' + label)
}

describe('withPoolLock', () => {
  it('creates the lock with an owner record and releases it afterwards', async () => {
    const file = tempFile()
    const lockFile = poolLockFile(file)
    let observed = false
    const result = await withPoolLock(file, async () => {
      expect(existsSync(lockFile)).toBe(true)
      const record = JSON.parse(readFileSync(lockFile, 'utf8')) as { pid?: unknown; startedAt?: unknown }
      expect(record.pid).toBe(process.pid)
      expect(typeof record.startedAt).toBe('number')
      observed = true
      return 'done'
    })
    expect(result).toBe('done')
    expect(observed).toBe(true)
    expect(existsSync(lockFile)).toBe(false)
  })

  it('releases the lock when the critical section throws', async () => {
    const file = tempFile()
    const lockFile = poolLockFile(file)
    await expect(
      withPoolLock(file, async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(existsSync(lockFile)).toBe(false)
  })

  it('times out a second waiter while the lock is held, then admits it after release', async () => {
    const file = tempFile()
    const lockFile = poolLockFile(file)
    let release: (() => void) | undefined
    const holder = withPoolLock(file, () => new Promise<void>((resolve) => {
      release = resolve
    }))
    await waitFor(() => existsSync(lockFile), 'lock creation')
    await expect(withPoolLock(file, async () => 'never', { timeoutMs: 80 })).rejects.toBeInstanceOf(
      PoolLockTimeoutError,
    )
    release?.()
    await holder
    await expect(withPoolLock(file, async () => 'second', { timeoutMs: 500 })).resolves.toBe('second')
  })

  it('steals an abandoned lock after the stale budget', async () => {
    const file = tempFile()
    const lockFile = poolLockFile(file)
    writeFileSync(lockFile, JSON.stringify({ pid: 999_999, startedAt: Date.now() - POOL_LOCK_STALE_MS - 1_000 }), 'utf8')
    await expect(withPoolLock(file, async () => 'recovered', { timeoutMs: 1_000 })).resolves.toBe('recovered')
    expect(existsSync(lockFile)).toBe(false)
  })

  it('recovers a malformed old lock from its mtime', async () => {
    const file = tempFile()
    const lockFile = poolLockFile(file)
    writeFileSync(lockFile, 'not json', 'utf8')
    const old = new Date(Date.now() - POOL_LOCK_STALE_MS - 1_000)
    utimesSync(lockFile, old, old)
    await expect(withPoolLock(file, async () => 'recovered', { timeoutMs: 1_000 })).resolves.toBe('recovered')
  })

  it('does not steal a lock whose start time is in the future (clock skew)', async () => {
    const file = tempFile()
    const lockFile = poolLockFile(file)
    writeFileSync(lockFile, JSON.stringify({ pid: 999_999, startedAt: Date.now() + 60_000 }), 'utf8')
    await expect(withPoolLock(file, async () => 'never', { timeoutMs: 80 })).rejects.toBeInstanceOf(
      PoolLockTimeoutError,
    )
    expect(existsSync(lockFile)).toBe(true)
  })

  it('keeps the documented budget defaults', () => {
    expect(POOL_LOCK_TIMEOUT_MS).toBe(2_000)
    expect(POOL_LOCK_STALE_MS).toBe(30_000)
  })

  it('excludes another process, not merely another promise', async () => {
    const file = tempFile()
    const lockFile = poolLockFile(file)
    const moduleUrl = new URL('../../src/pool-lock.ts', import.meta.url).href
    const script = `
      const { withPoolLock } = await import(${JSON.stringify(moduleUrl)})
      await withPoolLock(${JSON.stringify(file)}, async () => {
        process.stdout.write('locked\\n')
        await new Promise((resolve) => setTimeout(resolve, 600))
      })
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stderr: Buffer[] = []
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
    try {
      await new Promise<void>((resolve, reject) => {
        let seen = ''
        child.stdout.on('data', (chunk: Buffer) => {
          seen += chunk.toString('utf8')
          if (seen.includes('locked')) resolve()
        })
        child.on('exit', (code) => {
          if (code !== 0) reject(new Error('child exited early: ' + Buffer.concat(stderr).toString('utf8')))
        })
      })
      await expect(withPoolLock(file, async () => 'same-process', { timeoutMs: 100 })).rejects.toBeInstanceOf(
        PoolLockTimeoutError,
      )
      await new Promise<void>((resolve, reject) => {
        child.on('exit', (code) => {
          if (code === 0) resolve()
          else reject(new Error('child failed: ' + Buffer.concat(stderr).toString('utf8')))
        })
      })
    } finally {
      if (child.exitCode === null) child.kill()
    }
    expect(existsSync(lockFile)).toBe(false)
  })
})
