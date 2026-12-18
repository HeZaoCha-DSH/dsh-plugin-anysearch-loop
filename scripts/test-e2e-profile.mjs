#!/usr/bin/env node
/**
 * Isolated DSH profile end-to-end harness.
 *
 * Proves the plugin can be installed into a DSH profile and composed into the
 * web surface without touching the user's real profiles:
 *
 *   1. creates a throw-away DSH_HOME under the OS temp directory;
 *   2. installs a local or market release, or links the worktree;
 *   3. verifies the profile records the dependency and the bundle layer;
 *   4. composes the profile with 'dsh --profile <name> --dump-config' and
 *      asserts the AnySearch providers are selected and the plugin is inserted;
 *   5. proves the real desktop profile was not modified.
 *
 * The live smoke test (a real model turn against the real AnySearch API) is
 * deliberately gated: it requires ANYSEARCH_E2E=1 plus a configured model and
 * credential, and is skipped by default so automated runs never call the public
 * API (AGENTS.md rule 12).
 *
 * Usage:
 *   node scripts/test-e2e-profile.mjs [--profile <name>] [--root <dir>]
 *                                     [--tarball <file.tgz> [--market <target-json>]] [--keep] [--strict] [--json]
 *                                     [--skip-install] [--timeout-ms <n>]
 *
 * Exit codes: 0 pass or environment skip, 1 failure, 2 harness error.
 * --strict requires the pinned CLI and fails on skipped checks except disabled live access.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshEngineProblem } from './check-package.mjs'

const options = {
  profile: 'anysearch-e2e',
  root: process.cwd(),
  tarball: undefined,
  market: undefined,
  keep: false,
  strict: false,
  json: false,
  skipInstall: false,
  timeoutMs: 180_000,
}

for (let index = 2; index < process.argv.length; index += 1) {
  const argument = process.argv[index]
  if (argument === '--profile') options.profile = requireValue(process.argv, (index += 1), '--profile')
  else if (argument === '--root') options.root = resolve(requireValue(process.argv, (index += 1), '--root'))
  else if (argument === '--tarball') options.tarball = resolve(requireValue(process.argv, (index += 1), '--tarball'))
  else if (argument === '--market') options.market = requireValue(process.argv, (index += 1), '--market')
  else if (argument === '--keep') options.keep = true
  else if (argument === '--strict') options.strict = true
  else if (argument === '--json') options.json = true
  else if (argument === '--skip-install') options.skipInstall = true
  else if (argument === '--timeout-ms') options.timeoutMs = Number(requireValue(process.argv, (index += 1), '--timeout-ms'))
  else if (argument === '--help' || argument === '-h') {
    process.stdout.write(
      'usage: test-e2e-profile.mjs [--profile <name>] [--root <dir>] [--tarball <file.tgz> [--market <target-json>]] [--keep] [--strict] [--json] [--skip-install] [--timeout-ms <n>]\n',
    )
    process.exit(0)
  } else {
    throw new Error('unknown argument: ' + argument)
  }
}

function requireValue(argv, index, flag) {
  const value = argv[index]
  if (value === undefined) throw new Error(flag + ' requires a value')
  return value
}

const liveCheck = 'live: real model turn against the public AnySearch API'
const liveRequested = process.env.ANYSEARCH_E2E === '1'
const steps = []
let tempHome
let realDesktopBefore

/** Record one harness step outcome. */
function step(name, status, detail) {
  steps.push({ name, status, detail })
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

/** Locate the dsh CLI. */
function resolveDshCommand() {
  if (process.env.DSH_BIN !== undefined && process.env.DSH_BIN.length > 0) return process.env.DSH_BIN
  return 'dsh'
}

/** Quote one argument for a Windows command line. */
function quoteArgument(value) {
  if (/["%!\r\n]/u.test(value)) throw new Error('unsupported character in Windows launcher argument')
  return /[\s&|<>()^]/u.test(value) ? '"' + value + '"' : value
}

/**
 * Run a command with the isolated DSH_HOME.
 *
 * Windows batch launchers (dsh.cmd) require a shell, so the whole command line
 * is quoted here instead of passing an args array through shell:true (which
 * Node flags with DEP0190).
 */
function run(command, args) {
  const windows = process.platform === 'win32'
  const spawnCommand = windows ? [command, ...args].map(quoteArgument).join(' ') : command
  const spawnArgs = windows ? [] : args
  const result = spawnSync(spawnCommand, spawnArgs, {
    cwd: options.root,
    encoding: 'utf8',
    timeout: options.timeoutMs,
    shell: windows,
    env: { ...process.env, DSH_HOME: tempHome },
  })
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error?.code,
  }
}

/** mtime of the real desktop profile, if it exists. */
function desktopProfileMarker() {
  const path = join(homedir(), '.dsh', 'profiles', 'desktop')
  if (!existsSync(path)) return undefined
  try {
    return statSync(path).mtimeMs
  } catch {
    return undefined
  }
}

function report() {
  const failures = steps.filter((entry) => entry.status === 'fail')
  const skips = steps.filter((entry) => entry.status === 'skip')
  if (options.json) {
    process.stdout.write(JSON.stringify({ profile: options.profile, tempHome, steps }, null, 2) + '\n')
  } else {
    process.stdout.write('dsh isolated-profile E2E (' + String(steps.length) + ' step(s))\n')
    for (const entry of steps) {
      const marker = entry.status === 'pass' ? 'PASS' : entry.status === 'skip' ? 'SKIP' : 'FAIL'
      process.stdout.write(
        '  [' + marker + '] ' + entry.name + (entry.detail === undefined ? '' : ': ' + entry.detail) + '\n',
      )
    }
    process.stdout.write(
      '\npassed ' + String(steps.length - failures.length - skips.length) + ', skipped ' + String(skips.length) + ', failed ' + String(failures.length) + '\n',
    )
  }
  const strictFailure = options.strict && skips.some(({ name }) => name !== liveCheck || liveRequested)
  process.exitCode = failures.length > 0 || strictFailure ? 1 : 0
}

async function main() {
  assert(
    !['desktop', 'node_modules', '.', '..'].includes(options.profile.toLowerCase()) &&
      !/^(?:-|$)|[\\/:*?"<>|\r\n]|[. ]$/u.test(options.profile),
    'pass a throw-away --profile name, excluding desktop',
  )
  assert(Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0, 'invalid --timeout-ms')

  realDesktopBefore = desktopProfileMarker()
  const prefix = resolve(tmpdir(), 'anysearch-dsh-e2e-')
  assert(!prefix.toLowerCase().startsWith(join(homedir(), '.dsh').toLowerCase()), 'isolated home must not be the real DSH_HOME')
  tempHome = mkdtempSync(prefix)
  step('isolation: temporary DSH_HOME created', 'pass', tempHome)

  const manifest = JSON.parse(readFileSync(join(options.root, 'package.json'), 'utf8'))
  let market
  if (options.market !== undefined) {
    assert(options.tarball && options.strict, '--market requires --strict and a reference --tarball')
    market = JSON.parse(options.market)
    assert(market?.spec === '@harnessagent/anysearch-loop@' + manifest.version && /^\d+\.\d+\.\d+$/u.test(manifest.version), 'unexpected market target')
    const registry = market.registry ?? 'https://registry.npmjs.org/'
    assert(typeof registry === 'string' && (registry === 'https://registry.npmjs.org/' ||
      (/^http:\/\/127\.0\.0\.1:\d{4,5}\/$/u.test(registry) && URL.canParse(registry))), 'unexpected market registry')
    market.registry = registry
  }
  if (options.tarball) {
    assert(!options.skipInstall, '--tarball requires installation')
    const file = statSync(options.tarball, { throwIfNoEntry: false })
    assert(options.tarball.endsWith('.tgz') && file?.isFile() && file.size > 0, '--tarball requires a nonempty local .tgz')
  }

  // Preflight: the CLI must exist.
  const dsh = resolveDshCommand()
  const version = run(dsh, ['--version'])
  if (version.error !== undefined || version.status !== 0) {
    step(
      'preflight: dsh CLI is available',
      'skip',
      'cannot run DSH (' + (version.error ?? 'exit ' + version.status) + '); set DSH_BIN to the launcher',
    )
    finish()
    return
  }
  const runtimeVersion = version.stdout.trim().split(/\r?\n/u)[0]
  const problem = dshEngineProblem(manifest.engines?.dsh, runtimeVersion)
  step('preflight: engines.dsh supports the CLI', problem ? 'fail' : 'pass', problem ?? runtimeVersion)
  if (problem) return finish()
  if (options.strict && runtimeVersion !== manifest.devDependencies?.['@deepseek-ai/dsh-web']) {
    step('preflight: CLI matches the pinned DSH Web version', 'fail', runtimeVersion)
    return finish()
  }

  if (options.skipInstall) {
    step('install: dsh plugin add link:<worktree>', 'skip', '--skip-install')
  } else {
    const protocol = options.tarball ? 'file:' : 'link:'
    const source = market?.spec ?? protocol + (options.tarball ?? options.root).replaceAll('\\', '/')
    const installStep = market ? 'install: dsh plugin add from market' :
      options.tarball ? 'install: dsh plugin add file:<tarball>' : 'install: dsh plugin add link:<worktree>'
    const add = run(dsh, ['plugin', '--profile', options.profile, 'add', source, ...(market ? ['--registry=' + market.registry] : [])])
    if (add.status !== 0) {
      // Only confirmed environment failures may skip. Never echo the installer's output.
      const unavailable = /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|ETIMEDOUT|ERR_PNPM_NO_OFFLINE_(?:META|TARBALL))\b|pnpm (?:ENOENT|not found)/iu
      const skip = unavailable.test(add.stderr) || unavailable.test(add.stdout)
      step(installStep, skip ? 'skip' : 'fail', add.error ?? 'exit ' + add.status)
      finish()
      return
    }
    step(installStep, 'pass')

    const profileManifestPath = join(tempHome, 'profiles', options.profile, 'package.json')
    let profileManifest
    try {
      profileManifest = JSON.parse(readFileSync(profileManifestPath, 'utf8'))
    } catch {
      step('install: profile package.json is readable', 'fail', 'missing or invalid manifest')
      finish()
      return
    }
    step('install: profile package.json is readable', 'pass')

    try {
      const dependency = profileManifest.dependencies?.['@harnessagent/anysearch-loop']
      if (market) assert(dependency === manifest.version, 'profile does not pin the market version')
      else assert(typeof dependency === 'string' && dependency.startsWith(protocol) && dependency.length > protocol.length, 'unexpected profile dependency')
      if (options.tarball) {
        const dir = join(tempHome, 'profiles', options.profile, 'node_modules', '@harnessagent', 'anysearch-loop')
        const installed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
        assert(installed.name === manifest.name && installed.version === manifest.version, 'installed package name or version mismatch')
        const addon = `native/${process.platform}-${process.arch}/anysearch_core.node`
        for (const file of ['lib/index.js', 'lib/settings.js', 'cordis.patch.yml', 'client.js', addon]) {
          const path = join(dir, file)
          assert(statSync(path, { throwIfNoEntry: false })?.isFile(), `installed package missing ${file}`)
          if (market) {
            const entry = spawnSync('tar', ['-xOf', './' + basename(options.tarball), 'package/' + file], {
              cwd: dirname(options.tarball),
              timeout: 15_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
            })
            assert(entry.status === 0 && entry.stdout.equals(readFileSync(path)), `market payload mismatch: ${file}`)
          }
        }
        // A child process releases the loaded DLL before the temporary profile is removed on Windows.
        const probe = spawnSync(process.execPath, [
          '-e', "if (typeof require(process.argv[1]).AnySearchCore !== 'function') process.exitCode = 1",
          join(dir, addon),
        ], { timeout: options.timeoutMs, windowsHide: true, stdio: 'ignore', env: { ...process.env, DSH_HOME: tempHome } })
        assert(probe.status === 0, `cannot load AnySearchCore from installed ${addon}`)
        step('install: native AnySearchCore loads', 'pass', `${process.platform}-${process.arch}`)
        if (market) {
          const script = fileURLToPath(new URL('./test-market-import.mjs', import.meta.url))
          const loaded = spawnSync(process.execPath, [script, join(tempHome, 'profiles', options.profile)], {
            timeout: options.timeoutMs, windowsHide: true, stdio: 'ignore', env: { ...process.env, DSH_HOME: tempHome },
          })
          assert(loaded.status === 0, 'DSH cannot resolve the installed plugin and settings')
          step('install: DSH imports plugin and settings with host peers', 'pass')
        }
      }
      const bundles = profileManifest.dsh?.profile?.bundles
      assert(Array.isArray(bundles), 'profile dsh.profile.bundles is missing')
      assert(bundles.includes('@harnessagent/anysearch-loop'), 'plugin was not recorded as a bundle layer')
      step('install: profile records the plugin and bundle layer', 'pass')
    } catch (error) {
      step('install: profile records the plugin and bundle layer', 'fail', error instanceof SyntaxError ? 'invalid package metadata' : error.message)
      finish()
      return
    }
  }

  // Compose the profile and inspect the resulting configuration.
  const dump = run(dsh, ['--profile', options.profile, '--dump-config'])
  if (dump.status !== 0) {
    step('compose: dsh --dump-config succeeds', 'fail', dump.error ?? 'exit ' + dump.status)
    finish()
    return
  }
  step('compose: dsh --dump-config succeeds', 'pass')

  const composed = new Set(dump.stdout.split(/\r?\n/u).map((line) => line.trim().replace(/^-\s+/u, '')))
  const assertions = [
    ['bundle layer: plugin is present', 'id: web-search-anysearch-loop'],
    ['bundle layer: settings are present', 'id: web-search-anysearch-loop-settings'],
    ['bundle layer: credential reference configured', 'apiKeyEnv: ANYSEARCH_API_KEY'],
    ['web surface: search provider selected', 'searchProvider: anysearch'],
    ['web surface: fetch provider selected', 'fetchProvider: anysearch'],
  ]
  for (const [name, needle] of assertions) {
    if (composed.has(needle)) {
      step(name, 'pass')
    } else {
      step(name, 'fail', 'composed config does not contain ' + JSON.stringify(needle))
    }
  }

  step(liveCheck, 'skip', liveRequested ? 'requires a manual run with an interactive model profile' : 'disabled by default')

  finish()
}

/** Cleanup plus the desktop-profile invariant, then report. */
function finish() {
  const realDesktopAfter = desktopProfileMarker()
  if (realDesktopBefore !== undefined || realDesktopAfter !== undefined) {
    if (realDesktopBefore === realDesktopAfter) {
      step('safety: the real desktop profile was not modified', 'pass')
    } else {
      step('safety: the real desktop profile was not modified', 'fail', 'desktop profile mtime changed')
    }
  } else {
    step('safety: the real desktop profile was not modified', 'pass', 'no desktop profile on this machine')
  }

  if (tempHome !== undefined && !options.keep) {
    try {
      rmSync(tempHome, { recursive: true, force: true })
      step('cleanup: temporary DSH_HOME removed', 'pass')
    } catch (error) {
      step('cleanup: temporary DSH_HOME removed', 'fail', error instanceof Error ? error.message : String(error))
    }
  } else if (tempHome !== undefined) {
    step('cleanup: temporary DSH_HOME removed', 'skip', '--keep left ' + tempHome)
  }

  report()
}

await main().catch((error) => {
  step('harness', 'fail', error instanceof SyntaxError ? 'invalid JSON' : error.message)
  if (tempHome) finish()
  else report()
})
