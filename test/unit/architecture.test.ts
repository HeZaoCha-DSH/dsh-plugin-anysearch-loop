/**
 * Architecture guards (ARCH-8).
 *
 * Static, fast checks that keep the ARCH-001 convergence from regressing:
 * request-path modules must not touch the filesystem synchronously, endpoint
 * rules must stay in one module, the browser bundle must stay inside its budget
 * and build manifest, the package must publish the client half, coverage
 * thresholds must not be lowered, and the documented performance budgets must
 * stay consistent with what the tests actually assert.
 *
 * Phase-aware items: the ARCH-3 bootstrap split and the ARCH-4 async telemetry
 * wiring have landed, so the pending list is empty and every invariant below is
 * enforced strictly. `PENDING_ARCH` stays as the one place to declare a known
 * deviation with an owner; any entry must be paired with a symmetric check
 * (violation present ⇒ declared; fixed ⇒ removed), so the TODO list cannot rot.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { Engine } from '../../src/engine.js'
import { ObservableEngine } from '../../src/observable-engine.js'
import { TelemetryStore } from '../../src/telemetry.js'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** Read one repository file as text. */
function read(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), 'utf8')
}

/** Read + parse one repository JSON file. */
function readJson(relativePath: string): Record<string, unknown> {
  return JSON.parse(read(relativePath)) as Record<string, unknown>
}

/** List repository files under a directory, repository-relative POSIX paths. */
function listFiles(directory: string, extension: string): string[] {
  const found: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(join(ROOT, current), { withFileTypes: true })) {
      const next = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        walk(next)
      } else if (entry.isFile() && entry.name.endsWith(extension)) {
        found.push(next.split(sep).join('/'))
      }
    }
  }
  walk(directory)
  return found
}

/** Position of a needle in a haystack, asserting it exists first. */
function indexOfOrFail(haystack: string, needle: string, label: string): number {
  const index = haystack.indexOf(needle)
  expect(index, `${label}: missing ${JSON.stringify(needle)}`).toBeGreaterThanOrEqual(0)
  return index
}

/**
 * ARCH-001 remaining items.
 *
 * Phase 1 landed the bootstrap split and the async telemetry wiring, so this
 * list is now empty; it stays as the single place to declare a known deviation
 * with an owner instead of silently skipping a guard. Any entry here must be
 * paired with a symmetric check (violation present ⇒ declared; fixed ⇒ removed).
 */
const PENDING_ARCH = {} as Readonly<Record<string, string>>

/** Files that still duplicate the credential-reference regex after the rule move. */
const PENDING_RULE_MIGRATION_FILES: readonly string[] = []

const SYNC_FS_CALL = /(?:writeFileSync|readFileSync|statSync|renameSync|mkdirSync|unlinkSync)\s*\(/u
const SYNC_FS_WRITE_CALL = /(?:writeFileSync|renameSync|mkdirSync|unlinkSync)\s*\(/u
const CREDENTIAL_REFERENCE_LITERAL = String.raw`/^[A-Za-z_][A-Za-z0-9_]*$/`
/**
 * Modules on the request path: they may never call the synchronous `node:fs` API.
 *
 * `pool-api` is included even though it is a UI route: it answers while the app
 * is serving and must not block the event loop on disk.
 */
const REQUEST_PATH_MODULES = [
  'src/bootstrap.ts',
  'src/pool-service.ts',
  'src/pool-api.ts',
  'src/telemetry-persister.ts',
  'src/observable-engine.ts',
  'src/engine-holder.ts',
] as const
/**
 * The only module allowed a load-time synchronous read: restoring the persisted
 * daily counters once, before the fiber can serve a request. Any new entry here
 * needs the same justification and a comment in the file.
 */
const SYNC_FS_LOAD_TIME_ALLOWLIST = ['src/telemetry-file.ts'] as const

describe('architecture guard: endpoint rules stay in one module', () => {
  const rules = read('src/endpoint-rules.ts')

  it('is a dependency-free module (safe for the browser half)', () => {
    expect(rules).not.toMatch(/^import\s/mu)
    expect(rules).not.toMatch(/from 'node:/u)
  })

  it('exports the shared rule surface', () => {
    for (const constant of [
      'ENDPOINT_LIMITS',
      'ENDPOINT_PRIORITY_RANGE',
      'ENDPOINT_DAILY_QUOTA_RANGE',
      'CREDENTIAL_REFERENCE_PATTERN',
    ]) {
      expect(rules, `endpoint-rules.ts must export ${constant}`).toContain(`export const ${constant}`)
    }
    for (const exported of [
      'validateEndpointId',
      'validateCredentialReference',
      'normalizeBaseURL',
      'validatePriority',
      'validateDailyQuota',
      'parseEndpointRow',
    ]) {
      expect(rules, `endpoint-rules.ts must export ${exported}`).toContain(`export function ${exported}`)
    }
  })

  it('is the only declaration site for the shared constants', () => {
    const sources = listFiles('src', '.ts')
    const count = (needle: string): number => {
      let total = 0
      for (const file of sources) {
        if (file === 'src/endpoint-rules.ts') continue
        if (read(file).includes(needle)) total += 1
      }
      return total
    }
    expect(count('ENDPOINT_LIMITS = {')).toBe(0)
    expect(count('CREDENTIAL_REFERENCE_PATTERN =')).toBe(0)
    expect(read('src/pool-schema.ts')).toContain('ENDPOINT_LIMITS')
  })

  it('makes config/settings/pool-schema import the rule module', () => {
    for (const consumer of ['src/config.ts', 'src/settings.ts', 'src/pool-schema.ts']) {
      expect(read(consumer), `${consumer} must import endpoint-rules.js`).toContain("from './endpoint-rules.js'")
    }
  })

  it('tracks remaining duplicated credential-reference literals', () => {
    const offenders: string[] = []
    for (const file of listFiles('src', '.ts')) {
      if (file === 'src/endpoint-rules.ts') continue
      if (read(file).includes(CREDENTIAL_REFERENCE_LITERAL)) offenders.push(file)
    }
    // Symmetric: fixed → remove from the pending list; regressed → add the file.
    expect(offenders.sort()).toEqual([...PENDING_RULE_MIGRATION_FILES].sort())
  })
})

describe('architecture guard: request path has no synchronous filesystem I/O', () => {
  it('keeps every request-path module free of synchronous filesystem calls', () => {
    for (const module of REQUEST_PATH_MODULES) {
      expect(existsSync(join(ROOT, module)), `${module} is missing`).toBe(true)
      const matches = read(module).match(new RegExp(SYNC_FS_CALL.source, 'gu')) ?? []
      expect(matches, `${module} must use fs/promises on the request path`).toEqual([])
    }
  })

  it('allows the load-time counter restore only in the allow-listed module', () => {
    for (const module of SYNC_FS_LOAD_TIME_ALLOWLIST) {
      expect(existsSync(join(ROOT, module)), `${module} is missing`).toBe(true)
      const source = read(module)
      // Only a bounded read (statSync size guard + readFileSync) is allowed; writes/rename stay on fs/promises.
      const syncCalls = source.match(new RegExp(SYNC_FS_CALL.source, 'gu')) ?? []
      expect(syncCalls.sort()).toEqual(['readFileSync(', 'statSync('])
      expect(source).not.toMatch(new RegExp(SYNC_FS_WRITE_CALL.source, 'gu'))
      // The justification must be visible in the file, not just in this test.
      expect(source).toMatch(/startup|load|once|启动/iu)
    }
    // Only the bootstrap may wire the allow-listed reader; it never reads itself.
    for (const module of REQUEST_PATH_MODULES) {
      if (module === 'src/bootstrap.ts') continue
      expect(read(module), `${module} must not import the sync reader`).not.toContain("from './telemetry-file.js'")
    }
    expect(read('src/bootstrap.ts')).toContain("from './telemetry-file.js'")
  })

  it('persists telemetry through fs/promises with a temp file + rename', () => {
    const source = read('src/telemetry-persister.ts')
    expect(source).toContain("from 'node:fs/promises'")
    expect(source).toContain('await writeFile(')
    expect(source).toContain('await rename(')
    expect(source).toMatch(/\.tmp`/u)
  })

  it('keeps the telemetry write path asynchronous (persister, not bootstrap)', () => {
    const index = read('src/index.ts')
    const bootstrap = read('src/bootstrap.ts')
    expect(index.match(new RegExp(SYNC_FS_CALL.source, 'gu')) ?? []).toEqual([])
    expect(bootstrap.match(new RegExp(SYNC_FS_WRITE_CALL.source, 'gu')) ?? []).toEqual([])
    expect(bootstrap).toContain('new TelemetryPersister(')
    expect(bootstrap).toContain('persister.schedule()')
    expect(bootstrap).toContain('await persister.flush()')
  })
})

describe('architecture guard: bootstrap split (ARCH-3)', () => {
  const bootstrapPath = 'src/bootstrap.ts'
  const index = read('src/index.ts')
  const bootstrap = read(bootstrapPath)

  it('keeps index.ts as a frozen re-export entry', () => {
    // Phase 1 landed: no deviation is allowed to be declared any more.
    expect(PENDING_ARCH).toEqual({})
    expect(existsSync(join(ROOT, bootstrapPath))).toBe(true)
    expect(index).toContain("from './bootstrap.js'")
    expect(index).toContain('apply,')
    expect(index.split(/\r?\n/u).length).toBeLessThanOrEqual(120)
    expect(index).not.toContain('createNativeEngine(')
    expect(index).not.toMatch(new RegExp(SYNC_FS_CALL.source, 'gu'))
  })

  it('defines the frozen identity and registration path in bootstrap', () => {
    expect(bootstrap).toContain("export const name = 'web-search-anysearch-loop'")
    expect(bootstrap).toContain("export const inject = ['web', 'credentials', 'systemPrompt', 'tools']")
    expect(bootstrap).toContain('export function apply(')
  })

  it('registers lifecycle cleanup before provider/tool registration', () => {
    const cleanup = indexOfOrFail(bootstrap, 'registerLifecycleEffect(ctx', 'applyWithEngine cleanup')
    const providers = indexOfOrFail(bootstrap, 'registerProviders(ctx', 'provider registration')
    const tools = indexOfOrFail(bootstrap, 'registerAdvancedSearchTool(ctx', 'tool registration')
    expect(cleanup).toBeLessThan(providers)
    expect(cleanup).toBeLessThan(tools)
    // Registration failures must release the native core (the catch block awaits
    // the disposer); keep the idempotent guard visible.
    expect(bootstrap).toContain('void disposeLifecycle()')
    expect(bootstrap).toContain('if (disposed) return')
  })
})

describe('architecture guard: browser bundle budget and build manifest', () => {
  const clientBundle = read('client.js')
  const buildScript = read('scripts/build-client.mjs')

  it('ships a parseable classic-script bundle inside the 100 KB budget', () => {
    expect(clientBundle.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(clientBundle, 'utf8')).toBeLessThanOrEqual(100_000)
    expect(() => new Function(clientBundle)).not.toThrow()
  })

  it('loads through the DSH module loader and registers the settings section', () => {
    expect(clientBundle).toContain('__ModuleLoader__.load(')
    for (const marker of ["'settings.section'", "'anysearch-loop'", "require('react')", 'order: 36']) {
      expect(clientBundle, `client.js must contain ${marker}`).toContain(marker)
    }
  })

  it('has exactly one status poll timer and no event stream', () => {
    // One 60 s visibility-aware status poll is allowed; nothing else may tick.
    const intervals = clientBundle.match(/setInterval\(/gu) ?? []
    expect(intervals).toHaveLength(1)
    expect(clientBundle.match(/setTimeout\(/gu) ?? []).toHaveLength(0)
    expect(clientBundle).toContain('clearInterval(')
    expect(clientBundle).not.toContain('new EventSource')
    expect(clientBundle).not.toContain('dangerouslySetInnerHTML')
    expect(clientBundle).not.toContain('innerHTML')
    expect(clientBundle).not.toContain('eval(')
  })

  it('never carries key material or inline imagery', () => {
    expect(clientBundle).not.toMatch(/as_sk_[A-Za-z0-9]{8,}/u)
    expect(clientBundle).not.toContain('data:image/')
  })

  it('lists every client module explicitly in dependency order', () => {
    const sourceModules = listFiles('src/client', '.ts')
    expect(sourceModules.length).toBeGreaterThan(0)
    for (const module of sourceModules) {
      expect(buildScript, `scripts/build-client.mjs must list ${module}`).toContain(`'${module}'`)
    }
    // Shared rule/schema modules are concatenated before the client code.
    const rules = indexOfOrFail(buildScript, "'src/endpoint-rules.ts'", 'rule module entry')
    const schema = indexOfOrFail(buildScript, "'src/pool-schema.ts'", 'schema module entry')
    const entry = indexOfOrFail(buildScript, "'src/client/index.ts'", 'client entry')
    expect(rules).toBeLessThan(schema)
    expect(schema).toBeLessThan(entry)
    expect(buildScript).toContain('const MAX_BYTES = 100_000')
    expect(buildScript).toContain('if (bytes > MAX_BYTES)')
  })
})

describe('architecture guard: package publishes the browser half', () => {
  const pkg = readJson('package.json') as {
    type?: string
    exports?: Record<string, unknown>
    files?: string[]
    dsh?: { client?: { platform?: string; immediately?: boolean }; bundle?: { patch?: string } }
  }

  it('declares the ESM package, client export and dsh client metadata', () => {
    expect(pkg.type).toBe('module')
    expect(pkg.exports?.['./client']).toBe('./client.js')
    expect(pkg.dsh?.client?.platform).toBe('web')
    expect(pkg.dsh?.client?.immediately).toBe(true)
    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
  })

  it('ships client.js in the published file list', () => {
    expect(pkg.files).toContain('client.js')
    expect(pkg.files).toContain('lib/**/*.js')
  })
})

describe('architecture guard: coverage thresholds are not lowered', () => {
  const config = read('vitest.config.ts')

  it('keeps the documented line/branch/function/statement thresholds', () => {
    expect(config).toMatch(/lines:\s*85/u)
    expect(config).toMatch(/branches:\s*80/u)
    expect(config).toMatch(/functions:\s*85/u)
    expect(config).toMatch(/statements:\s*85/u)
  })

  it('keeps the coverage include/exclude set unchanged', () => {
    expect(config).toContain("include: ['src/**/*.ts']")
    const excludeBlock = /exclude:\s*\[([\s\S]*?)\]/u.exec(config)?.[1] ?? ''
    const entries = [...excludeBlock.matchAll(/'([^']+)'/gu)].map((match) => match[1] ?? '')
    expect(entries.sort()).toEqual(['src/**/*.d.ts', 'src/client/**'].sort())
  })
})

describe('architecture guard: documented budgets match test assertions', () => {
  const development = read('docs/AI-DEVELOPMENT.md')
  const testPlan = read('docs/TEST-PLAN.md')
  const perf = read('test/perf/perf-harness.test.ts')
  const soak = read('test/soak/soak.test.ts')

  it('documents the same performance budgets in both documents', () => {
    // Both documents use Markdown tables, so check the numeric budget tokens
    // rather than a contiguous sentence. TEST-PLAN spells the strict ratio as
    // "ratio < 1.10" while AI-DEVELOPMENT keeps the "< 10%" phrasing.
    for (const budget of ['10µs', '1ms', '< 10%', '< 10MB', 'HMR 20 次']) {
      expect(development, `AI-DEVELOPMENT.md must document ${budget}`).toContain(budget)
    }
    for (const budget of ['10µs', '< 1ms', '1.10', '< 10MB', 'HMR 20 次', '105 B/op']) {
      expect(testPlan, `TEST-PLAN.md must document ${budget}`).toContain(budget)
    }
  })

  it('asserts the documented budgets strictly (no tolerance multipliers)', () => {
    // Documented (docs/TEST-PLAN.md §8 / docs/AI-DEVELOPMENT.md §8.2):
    //   quotaSnapshot p95 < 1 ms; search ratio < 1.10; 100k heap < 10 MB;
    //   soak 0 failures, <= 105 B/op on long runs, 10 MB absolute on short runs.
    // Phase 2 removed the ×5/×4/perf-retry/5%-soak tolerances; they must not creep
    // back in. Any number change must also update the two documents above.
    expect(perf).toMatch(/quotaSnapshotP95Ms:\s*1[,}]/u)
    expect(perf).toMatch(/searchOverheadRatio:\s*1\.1[,}]/u)
    expect(perf).toContain('expect(p95).toBeLessThan(BUDGETS.quotaSnapshotP95Ms)')
    expect(perf).not.toMatch(/quotaSnapshotP95Ms \*/u)
    expect(perf).toContain('expect(ratio).toBeLessThan(BUDGETS.searchOverheadRatio)')
    expect(perf).not.toMatch(/searchOverheadRatio \*/u)
    expect(perf).toMatch(/heapGrowthBytes:\s*10 \* 1024 \* 1024/u)
    expect(perf).toContain('expect(heapGrowth).toBeLessThan(BUDGETS.heapGrowthBytes)')
    // No transient-retry tolerance machinery may come back into the harness.
    expect(perf).not.toMatch(/expect\(retries\)/u)
    expect(perf).not.toMatch(/attempt >= 3/u)
    expect(perf).not.toMatch(/code !== 'internal'/u)
    expect(perf).not.toMatch(/setTimeout\(resolve, 25\)/u)
    expect(perf).toContain("server.setScenario('success-open')")
    expect(perf).not.toMatch(/setScenario\(\s*'error/u)

    expect(soak).toContain('expect(failures).toBe(BUDGETS.failures)')
    expect(soak).not.toMatch(/maxFailureRate/u)
    expect(soak).toMatch(/bytesPerOp:\s*105/u)
    expect(soak).toMatch(/absoluteRssBytes:\s*10 \* 1024 \* 1024/u)
    expect(soak).toContain('expect(rssGrowth).toBeLessThan(BUDGETS.absoluteRssBytes)')
    expect(soak).toContain("server.setScenario('success-open')")

    for (const doc of [development, testPlan]) {
      expect(doc).toContain('< 1ms')
      expect(doc).toContain('< 10MB')
    }
    expect(testPlan).toMatch(/105 B\/op/u)
    expect(testPlan).toMatch(/0 失败|0 failures|0 panic/iu)
  })
})

describe('architecture guard: observability contract', () => {
  it('keeps async onFlush and onFailure in the type surface', () => {
    const source = read('src/observable-engine.ts')
    expect(source).toContain('onFlush?: () => void | Promise<void>')
    expect(source).toContain('onFailure?:')
    expect(source).toContain('await this.onFlush')
  })

  /** Minimal inner engine for the decorator contract checks. */
  function fakeInner(): Engine {
    return {
      async search() {
        return {
          endpointId: 'k1',
          results: [],
          metadata: { totalResults: 0, searchTimeMs: 0 },
          quota: {
            account: 'k1',
            limit: 1,
            used: 0,
            estimatedRemaining: 1,
            confidence: 'estimated',
            resetAt: '2026-11-08T00:00:00Z',
          },
        }
      },
      async extract() {
        throw new Error('unused')
      },
      async listDomains() {
        throw new Error('unused')
      },
      async getSubDomains() {
        throw new Error('unused')
      },
      async batchSearch() {
        throw new Error('unused')
      },
      async quotaSnapshot() {
        throw new Error('unused')
      },
      cancel() {},
      async flush() {},
      async shutdown() {},
    } as unknown as Engine
  }

  it('awaits an async onFlush before flush/shutdown settle', async () => {
    const order: string[] = []
    const engine = new ObservableEngine({
      inner: fakeInner(),
      telemetry: new TelemetryStore(),
      onFlush: async () => {
        order.push('start')
        await Promise.resolve()
        order.push('end')
      },
    })
    await engine.flush()
    await engine.shutdown()
    expect(order).toEqual(['start', 'end', 'start', 'end'])
  })

  it('reports a failed flush through onFailure without failing shutdown', async () => {
    const failures: { event: string; code: string; message: string }[] = []
    const engine = new ObservableEngine({
      inner: fakeInner(),
      telemetry: new TelemetryStore(),
      onFlush: async () => {
        throw new Error('disk full\nsecond line')
      },
      onFailure: (failure) => {
        failures.push({ event: failure.event, code: failure.code, message: failure.message })
      },
    })
    await expect(engine.shutdown()).resolves.toBeUndefined()
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ event: 'flush', code: 'internal' })
    expect(failures[0]?.message).not.toContain('\n')
  })
})

describe('architecture guard: file layout stays coherent', () => {
  it('keeps every documented ARCH module present in src/', () => {
    for (const module of [
      'src/index.ts',
      'src/config.ts',
      'src/endpoint-rules.ts',
      'src/pool-schema.ts',
      'src/pool-store.ts',
      'src/pool-service.ts',
      'src/pool-api.ts',
      'src/settings.ts',
      'src/observable-engine.ts',
      'src/telemetry.ts',
      'src/telemetry-persister.ts',
      'src/client/index.ts',
    ]) {
      expect(existsSync(join(ROOT, module)), `${module} is missing`).toBe(true)
    }
  })

  it('keeps the pool contract documented next to the module surface', () => {
    expect(existsSync(join(ROOT, 'docs/contracts/pool-document.md'))).toBe(true)
    expect(read('docs/contracts/module-surface.md')).toContain('PoolService')
    expect(read('docs/contracts/pool-document.md')).toContain('POOL_DOCUMENT_VERSION')
  })
})
