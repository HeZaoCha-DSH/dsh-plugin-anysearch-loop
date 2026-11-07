/**
 * Integration: CLI ↔ host pool lock (S1).
 *
 * The CLI (`scripts/anysearch-keys.mjs`) is a second writer of the same
 * `pool.json`. These tests drive the real script and pin the cross-process
 * contract: CLI writes are v2 documents, the lock is released afterwards, and a
 * concurrent host lock makes the CLI fail with an actionable message instead of
 * corrupting or silently losing the host save.
 *
 * Skipped when the compiled adapter is absent (`pnpm build:ts` not run): the CLI
 * intentionally requires the built modules so the browser half and the CLI share
 * one validator.
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { poolLockFile, withPoolLock } from '../../src/pool-lock.js'

const execFileAsync = promisify(execFile)
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CLI = join(ROOT, 'scripts', 'anysearch-keys.mjs')
const BUILT = existsSync(join(ROOT, 'lib', 'pool-schema.js')) && existsSync(join(ROOT, 'lib', 'pool-lock.js'))

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

function tempHome(): string {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-cli-'))
  return workspace
}

function poolFile(home: string): string {
  return join(home, 'storages', 'anysearch-loop', 'pool.json')
}

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

async function cli(home: string, ...args: string[]): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args, '--home', home], { cwd: ROOT })
    return { code: 0, stdout: String(stdout), stderr: String(stderr) }
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown }
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: String(failure.stdout ?? ''),
      stderr: String(failure.stderr ?? ''),
    }
  }
}

async function waitForFile(file: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (existsSync(file)) return
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10)
    })
  }
  throw new Error('timed out waiting for ' + file)
}

describe.skipIf(!BUILT)('CLI pool lock', () => {
  it('adds an endpoint as a v2 document and releases the lock', async () => {
    const home = tempHome()
    const result = await cli(home, 'add', 'ANYSEARCH_KEY_1', '--id', 'key-1')
    expect(result.code).toBe(0)
    const disk = JSON.parse(readFileSync(poolFile(home), 'utf8')) as {
      version: number
      revision: number
      strategy: string
      endpoints: Array<{ id: string; apiKeyEnv: string }>
    }
    expect(disk).toMatchObject({ version: 2, revision: 1, strategy: 'round-robin' })
    expect(disk.endpoints[0]).toMatchObject({ id: 'key-1', apiKeyEnv: 'ANYSEARCH_KEY_1' })
    expect(existsSync(poolLockFile(poolFile(home)))).toBe(false)
  })

  it('writes a strategy-only v2 document when only the strategy changes', async () => {
    const home = tempHome()
    const result = await cli(home, 'strategy', 'latency')
    expect(result.code).toBe(0)
    const disk = JSON.parse(readFileSync(poolFile(home), 'utf8')) as Record<string, unknown>
    expect(disk).toMatchObject({ version: 2, revision: 1, strategy: 'latency', endpoints: [] })
    expect(existsSync(poolLockFile(poolFile(home)))).toBe(false)
  })

  it('refuses to write while the host holds the lock, then succeeds after release', async () => {
    const home = tempHome()
    expect((await cli(home, 'add', 'ANYSEARCH_KEY_1', '--id', 'key-1')).code).toBe(0)
    const file = poolFile(home)
    let release: (() => void) | undefined
    const holder = withPoolLock(file, () => new Promise<void>((resolve) => {
      release = resolve
    }), { timeoutMs: 10_000 })
    await waitForFile(poolLockFile(file))
    try {
      const blocked = await cli(home, 'strategy', 'least-used')
      expect(blocked.code).not.toBe(0)
      expect(blocked.stderr + blocked.stdout).toContain('locked by another process')
      // The host's document is untouched by the refused write.
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ revision: 1, strategy: 'round-robin' })
    } finally {
      release?.()
      await holder
    }
    const retried = await cli(home, 'strategy', 'least-used')
    expect(retried.code).toBe(0)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ revision: 2, strategy: 'least-used' })
    expect(existsSync(poolLockFile(file))).toBe(false)
  })
})
