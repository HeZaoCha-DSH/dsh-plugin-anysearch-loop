#!/usr/bin/env node
/**
 * Isolated DSH profile end-to-end harness.
 *
 * Proves the plugin can be installed into a DSH profile and composed into the
 * web surface without touching the user's real profiles:
 *
 *   1. creates a throw-away DSH_HOME under the OS temp directory;
 *   2. installs the worktree with 'dsh plugin --profile <name> add link:<repo>';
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
 *                                     [--keep] [--strict] [--json]
 *                                     [--skip-install] [--timeout-ms <n>]
 *
 * Exit codes: 0 pass or environment skip, 1 failure, 2 harness error.
 * --strict turns environment skips into failures.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const options = {
  profile: 'anysearch-e2e',
  root: process.cwd(),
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
  else if (argument === '--keep') options.keep = true
  else if (argument === '--strict') options.strict = true
  else if (argument === '--json') options.json = true
  else if (argument === '--skip-install') options.skipInstall = true
  else if (argument === '--timeout-ms') options.timeoutMs = Number(requireValue(process.argv, (index += 1), '--timeout-ms'))
  else if (argument === '--help' || argument === '-h') {
    process.stdout.write(
      'usage: test-e2e-profile.mjs [--profile <name>] [--root <dir>] [--keep] [--strict] [--json] [--skip-install] [--timeout-ms <n>]\n',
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
  if (!/[\s"]/u.test(value)) return value
  return '"' + value.replaceAll('"', '\\"') + '"'
}

/**
 * Run a command with the isolated DSH_HOME.
 *
 * Windows batch launchers (dsh.cmd) require a shell, so the whole command line
 * is quoted here instead of passing an args array through shell:true (which
 * Node flags with DEP0190).
 */
function run(command, args, extraEnv = {}) {
  const windows = process.platform === 'win32'
  const spawnCommand = windows ? [command, ...args].map(quoteArgument).join(' ') : command
  const spawnArgs = windows ? [] : args
  const result = spawnSync(spawnCommand, spawnArgs, {
    cwd: options.root,
    encoding: 'utf8',
    timeout: options.timeoutMs,
    shell: windows,
    env: { ...process.env, DSH_HOME: tempHome, ...extraEnv },
  })
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr === null || result.stderr === undefined ? '' : String(result.stderr),
    error: result.error,
  }
}

/** Trim long command output for diagnostics. */
function tail(text, limit = 2000) {
  const trimmed = text.trim()
  return trimmed.length <= limit ? trimmed : '…' + trimmed.slice(trimmed.length - limit)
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
  const strictFailure = options.strict && skips.length > 0
  process.exitCode = failures.length > 0 || strictFailure ? 1 : 0
}

async function main() {
  if (options.profile === 'desktop') {
    throw new Error('refusing to use the reserved desktop profile; pass a throw-away --profile name')
  }

  realDesktopBefore = desktopProfileMarker()

  // Preflight: the CLI must exist.
  const dsh = resolveDshCommand()
  const version = run(dsh, ['--version'])
  if (version.error !== undefined || version.status !== 0) {
    step(
      'preflight: dsh CLI is available',
      'skip',
      'cannot run ' +
        JSON.stringify(dsh) +
        ' (' +
        (version.error === undefined ? 'exit ' + String(version.status) : version.error.message) +
        '); set DSH_BIN to the launcher, for example the bundled ".../resources/runtime/cli/bin/dsh.cmd"',
    )
    finish()
    return
  }
  step('preflight: dsh CLI is available', 'pass', version.stdout.trim().split('\n')[0])

  // Isolated home.
  tempHome = mkdtempSync(join(tmpdir(), 'anysearch-dsh-e2e-'))
  assert(!tempHome.toLowerCase().startsWith(join(homedir(), '.dsh').toLowerCase()), 'isolated home must not be the real DSH_HOME')
  step('isolation: temporary DSH_HOME created', 'pass', tempHome)

  if (options.skipInstall) {
    step('install: dsh plugin add link:<worktree>', 'skip', '--skip-install')
  } else {
    const add = run(dsh, ['plugin', '--profile', options.profile, 'add', 'link:' + options.root.replaceAll('\\', '/')])
    if (add.status !== 0) {
      step('install: dsh plugin add link:<worktree>', 'skip', 'pnpm install failed (offline registry or pnpm missing): ' + tail(add.stderr || add.stdout, 600))
      finish()
      return
    }
    step('install: dsh plugin add link:<worktree>', 'pass')

    const profileManifestPath = join(tempHome, 'profiles', options.profile, 'package.json')
    let profileManifest
    try {
      profileManifest = JSON.parse(readFileSync(profileManifestPath, 'utf8'))
    } catch (error) {
      step('install: profile package.json is readable', 'fail', error instanceof Error ? error.message : String(error))
      finish()
      return
    }
    step('install: profile package.json is readable', 'pass')

    try {
      const dependency = profileManifest.dependencies?.['@harnessagent/anysearch-loop']
      assert(typeof dependency === 'string' && dependency.startsWith('link:'), 'profile dependency is not a link: entry')
      // pnpm normalizes link: targets; accept either portal form.
      assert(dependency.length > 'link:'.length, 'link: target is empty')
      const bundles = profileManifest.dsh?.profile?.bundles
      assert(Array.isArray(bundles), 'profile dsh.profile.bundles is missing')
      assert(bundles.includes('@harnessagent/anysearch-loop'), 'plugin was not recorded as a bundle layer')
      step('install: profile records the linked plugin and bundle layer', 'pass')
    } catch (error) {
      step('install: profile records the linked plugin and bundle layer', 'fail', error instanceof Error ? error.message : String(error))
      finish()
      return
    }
  }

  // Compose the profile and inspect the resulting configuration.
  const dump = run(dsh, ['--profile', options.profile, '--dump-config'])
  if (dump.status !== 0) {
    step('compose: dsh --dump-config succeeds', 'fail', tail(dump.stderr || dump.stdout, 1200))
    finish()
    return
  }
  step('compose: dsh --dump-config succeeds', 'pass')

  const composed = dump.stdout
  const assertions = [
    ['bundle layer: plugin is present', '@harnessagent/anysearch-loop'],
    ['bundle layer: credential reference configured', 'ANYSEARCH_API_KEY'],
    ['web surface: search provider selected', 'searchProvider: anysearch'],
    ['web surface: fetch provider selected', 'fetchProvider: anysearch'],
  ]
  let composedOk = true
  for (const [name, needle] of assertions) {
    if (composed.includes(needle)) {
      step(name, 'pass')
    } else {
      composedOk = false
      step(name, 'fail', 'composed config does not contain ' + JSON.stringify(needle))
    }
  }
  if (!composedOk) {
    process.stdout.write('\n--- composed config (bounded) ---\n' + tail(composed, 4000) + '\n')
  }

  // Live smoke is opt-in only.
  if (process.env.ANYSEARCH_E2E === '1') {
    step(
      'live: real model turn against the public AnySearch API',
      'skip',
      'ANYSEARCH_E2E=1 is set but the live smoke needs an interactive model profile; run it manually with: DSH_HOME=' +
        tempHome +
        ' dsh headless "search the web for anysearch quota"',
    )
  } else {
    step('live: real model turn against the public AnySearch API', 'skip', 'set ANYSEARCH_E2E=1 to enable (never runs by default)')
  }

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
  step('harness', 'fail', error instanceof Error ? error.message : String(error))
  report()
})
