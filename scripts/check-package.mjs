#!/usr/bin/env node
/**
 * Validate the built package layout before publishing/packing.
 *
 * Run after `pnpm build`. Checks that:
 * - package.json metadata/exports/peer deps are coherent;
 * - every TypeScript source under src/ has matching lib/ JavaScript and declaration output;
 * - no stale compiled files remain in lib/;
 * - the browser half (`client.js`) exists, is parseable, carries its loader
 *   markers, stays inside the 100 KB budget, is shrunk-safe (no key material) and
 *   is **fresh** (not older than any of its inputs);
 * - the bundle patch, migration overlay, and locale files exist and are valid;
 * - the native addon exists for this host (warning by default; `--require-native`
 *   turns it into an error). `--market` requires every supported release target.
 *
 * Usage:
 *   node scripts/check-package.mjs [--root <dir>] [--require-native] [--market] [--json]
 *
 * The pure validators below are exported so `test/unit/package-check.test.ts`
 * can pin the rules and drive negative fixtures without depending on a build.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import dshWeb from '@deepseek-ai/dsh-web/package.json' with { type: 'json' }
import semver from 'semver'

/** Browser-half size budget; mirrored by scripts/build-client.mjs. */
export const CLIENT_BUNDLE_BUDGET = 100_000

/** Markers the DSH shell needs to load the settings section. */
export const CLIENT_BUNDLE_MARKERS = [
  '__ModuleLoader__.load(',
  'settings.section',
  "'anysearch-loop'",
  "require('react')",
]

const marketTargets = ['win32-x64', 'linux-x64', 'darwin-x64', 'darwin-arm64']

/** Byte size of one client bundle text in UTF-8. */
export function clientBundleBytes(text) {
  return Buffer.byteLength(text, 'utf8')
}

/** DSH checks its own version, including prereleases, before loading any bundle patches. */
export function dshEngineProblem(range, runtimeVersion = dshWeb.version) {
  if (typeof range !== 'string' || !range.trim()) return 'package.json engines.dsh must be declared'
  if (!semver.valid(runtimeVersion)) return 'invalid DSH runtime version'
  for (const version of new Set([dshWeb.version, runtimeVersion])) {
    if (!semver.satisfies(version, range, { includePrerelease: true })) {
      return `package.json engines.dsh excludes supported DSH ${version}`
    }
  }
}

/**
 * Validate package.json for the DSH package contract.
 *
 * @param {Record<string, any>} pkg - parsed package.json.
 * @returns {string[]} problems (empty means valid).
 */
export function validatePackageManifest(pkg) {
  const problems = []
  const fail = (message) => problems.push(message)

  if (pkg?.name !== '@harnessagent/anysearch-loop') fail(`package.json name must be "@harnessagent/anysearch-loop" (got "${pkg?.name}")`)
  if (pkg?.type !== 'module') fail('package.json must declare "type": "module"')
  if (typeof pkg?.version !== 'string' || pkg.version.length === 0) fail('package.json must declare a version')
  else if (semver.valid(pkg.version) !== pkg.version) fail('package.json version must be an exact SemVer')
  if (pkg?.private === true) fail('DSH market indexing excludes private packages')
  if (pkg?.publishConfig?.access !== 'public') fail('package.json publishConfig.access must be public for this scoped package')

  const expectedExports = {
    types: './lib/index.d.ts',
    import: './lib/index.js',
    default: './lib/index.js',
  }
  for (const [key, expected] of Object.entries(expectedExports)) {
    const actual = pkg?.exports?.['.']?.[key]
    if (actual !== expected) fail(`package.json exports["."].${key} must be "${expected}" (got "${String(actual)}")`)
  }
  if (pkg?.main !== 'lib/index.js') fail(`package.json main must be "lib/index.js" (got "${String(pkg?.main)}")`)
  if (pkg?.types !== 'lib/index.d.ts') fail(`package.json types must be "lib/index.d.ts" (got "${String(pkg?.types)}")`)

  if (pkg?.exports?.['./settings']?.import !== './lib/settings.js') fail('package.json must export ./settings')
  if (pkg?.exports?.['./locale/*.json'] !== './locale/*.json') fail('package.json must export ./locale/*.json')

  // Browser half: the settings page disappears silently when this export or the
  // dsh.client declaration is missing, so both are release-blocking.
  if (pkg?.exports?.['./client'] !== './client.js') {
    fail(`package.json exports["./client"] must be "./client.js" (got "${String(pkg?.exports?.['./client'])}")`)
  }
  if (pkg?.dsh?.client?.platform !== 'web') {
    fail(`package.json dsh.client.platform must be "web" (got "${String(pkg?.dsh?.client?.platform)}")`)
  }

  const requiredFilesEntries = [
    'lib/**/*.js',
    'lib/**/*.d.ts',
    'native/**/*.node',
    'cordis.patch.yml',
    'migration/**',
    'locale/*.json',
    'client.js',
  ]
  const filesEntries = Array.isArray(pkg?.files) ? pkg.files : []
  if (filesEntries.length === 0) fail('package.json files must be a non-empty array')
  for (const required of requiredFilesEntries) {
    if (!filesEntries.includes(required)) fail(`package.json files must include "${required}"`)
  }

  const expectedPeers = [
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-credentials',
    '@deepseek-ai/dsh-system-prompt',
    '@deepseek-ai/dsh-tool-web',
    '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-web',
    '@deepseek-ai/schemastery',
  ]
  for (const peer of expectedPeers) {
    const range = pkg?.peerDependencies?.[peer]
    if (typeof range !== 'string' || !range.trim()) fail(`package.json peerDependencies must declare "${peer}"`)
    else if (peer.startsWith('@deepseek-ai/dsh-') && !semver.satisfies(dshWeb.version, range)) {
      fail(`package.json peerDependencies for ${peer} must accept DSH ${dshWeb.version} with npm SemVer`)
    }
    if (pkg?.dependencies?.[peer] !== undefined) fail(`host package ${peer} must only be a peer dependency at runtime`)
  }
  const engineProblem = dshEngineProblem(pkg?.engines?.dsh)
  if (engineProblem) fail(engineProblem)
  if (pkg?.dsh?.bundle?.patch !== './cordis.patch.yml') fail('package.json dsh.bundle.patch must be "./cordis.patch.yml"')

  for (const script of ['build', 'build:ts', 'build:native', 'typecheck', 'package:check']) {
    if (typeof pkg?.scripts?.[script] !== 'string') fail(`package.json scripts must declare "${script}"`)
  }
  return problems
}

/**
 * Validate the emitted browser bundle: budget, loader markers, parseability and
 * the absence of API-key shaped strings.
 *
 * @param {{ text: string, bytes?: number, maxBytes?: number }} input
 * @returns {string[]} problems (empty means valid).
 */
export function validateClientBundle(input) {
  const problems = []
  const maxBytes = input.maxBytes ?? CLIENT_BUNDLE_BUDGET
  const bytes = input.bytes ?? clientBundleBytes(input.text)
  if (bytes > maxBytes) problems.push(`client.js is ${bytes} bytes; budget is ${maxBytes}`)
  for (const needle of CLIENT_BUNDLE_MARKERS) {
    if (!input.text.includes(needle)) problems.push(`client.js is missing required marker: ${needle}`)
  }
  try {
    // The shell evaluates this file as one classic script, not a module.
    new Function(input.text) // eslint-disable-line no-new-func
  } catch (error) {
    problems.push(`client.js does not parse as a classic script: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (/as_sk_[A-Za-z0-9]{8,}/u.test(input.text)) problems.push('client.js must not carry API key material')
  return problems
}

/**
 * Freshness rule: client.js must be at least as new as every input that is
 * concatenated into it. A stale bundle ships an old settings page while the
 * package check stays green otherwise, so this is a failure, not a warning.
 *
 * @param {{ clientMtimeMs: number, inputs: Array<{ path: string, mtimeMs: number }> }} input
 * @returns {string[]} problems (empty means fresh).
 */
export function validateClientFreshness(input) {
  const stale = input.inputs
    .filter((entry) => entry.mtimeMs > input.clientMtimeMs)
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
  if (stale.length === 0) return []
  const newest = stale[0]
  const extra = stale.length > 1 ? ` (+${stale.length - 1} more)` : ''
  return [
    `client.js is stale: ${newest.path} is newer than client.js${extra}; run pnpm build:client`,
  ]
}

/**
 * Collect the files concatenated into the browser half: the shared rule/schema
 * modules plus every client source, with their compiled counterparts.
 *
 * @param {(path: string) => number | undefined} mtime - mtime lookup (undefined = missing).
 * @returns {Array<{ path: string, mtimeMs: number }>}
 */
export function collectClientInputs(mtime) {
  const candidates = ['src/endpoint-rules.ts', 'src/pool-schema.ts']
  for (const directory of ['src/client']) {
    const walk = (current) => {
      let entries
      try {
        entries = readdirSync(join(ROOT, current), { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const next = join(current, entry.name).split('\\').join('/')
        if (entry.isDirectory()) walk(next)
        else if (entry.isFile() && entry.name.endsWith('.ts')) candidates.push(next)
      }
    }
    walk(directory)
  }
  const inputs = []
  for (const candidate of candidates) {
    const mtimeMs = mtime(candidate)
    if (mtimeMs !== undefined) inputs.push({ path: candidate, mtimeMs })
    // The compiled sibling is what build-client actually concatenates.
    const compiled = candidate.startsWith('src/client/')
      ? candidate.replace(/^src\/client\//u, 'lib/client/').replace(/\.ts$/u, '.js')
      : candidate.replace(/^src\//u, 'lib/').replace(/\.ts$/u, '.js')
    const compiledMtime = mtime(compiled)
    if (compiledMtime !== undefined) inputs.push({ path: compiled, mtimeMs: compiledMtime })
  }
  return inputs
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const ROOT = resolveRoot()

/** Resolve `--root`, defaulting to the repository root containing this script. */
function resolveRoot() {
  const index = process.argv.indexOf('--root')
  const value = index >= 0 ? process.argv[index + 1] : undefined
  return value === undefined ? fileURLToPath(new URL('..', import.meta.url)) : resolve(value)
}

/** Run the full package check. Exported for tests; stops on fatal I/O errors. */
export function main() {
  const requireNative = process.argv.includes('--require-native')
  const market = process.argv.includes('--market')
  const json = process.argv.includes('--json')
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write('usage: check-package.mjs [--root <dir>] [--require-native] [--market] [--json]\n')
    return 0
  }
  const problems = []
  const warnings = []
  const notes = []

  const fail = (message) => problems.push(message)
  const warn = (message) => warnings.push(message)
  const readText = (relativePath) => readFileSync(join(ROOT, relativePath), 'utf8')
  const fileExists = (relativePath) => {
    try {
      return statSync(join(ROOT, relativePath)).isFile()
    } catch {
      return false
    }
  }
  const mtimeOf = (relativePath) => {
    try {
      return statSync(join(ROOT, relativePath)).mtimeMs
    } catch {
      return undefined
    }
  }
  const listFiles = (relativeDir, predicate = () => true) => {
    const absoluteDir = join(ROOT, relativeDir)
    if (!existsSync(absoluteDir)) return []
    // ROOT is module-level so `collectClientInputs` can read it; both share one
    // resolved root for the duration of one CLI run.
    const found = []
    const walk = (current) => {
      for (const entry of readdirSync(join(ROOT, current), { withFileTypes: true })) {
        const entryRelative = join(current, entry.name).split('\\').join('/')
        if (entry.isDirectory()) walk(entryRelative)
        else if (entry.isFile() && predicate(entryRelative)) found.push(entryRelative)
      }
    }
    walk(relativeDir)
    return found
  }

  // package.json
  let pkg
  try {
    pkg = JSON.parse(readText('package.json'))
  } catch (error) {
    const message = `package:check failed: package.json is missing or invalid: ${error.message}`
    if (json) process.stdout.write(JSON.stringify({ ok: false, problems: [message], warnings, notes }, null, 2) + '\n')
    else process.stderr.write(message + '\n')
    return 1
  }
  for (const problem of validatePackageManifest(pkg)) fail(problem)

  // Required shipped files
  const requiredArtifacts = [
    'lib/index.js',
    'lib/index.d.ts',
    'lib/settings.js',
    'client.js',
    'cordis.patch.yml',
    'migration/disable-anysearch.patch.yml',
    'locale/en.json',
    'locale/zh.json',
    'README.md',
    'LICENSE',
    'NOTICE',
  ]
  for (const artifact of requiredArtifacts) {
    if (!fileExists(artifact)) fail(`missing required artifact: ${artifact} (run pnpm build)`)
  }

  // Browser half
  if (fileExists('client.js')) {
    const clientBundle = readText('client.js')
    const clientBytes = statSync(join(ROOT, 'client.js')).size
    for (const problem of validateClientBundle({ text: clientBundle, bytes: clientBytes })) fail(problem)
    const clientMtime = mtimeOf('client.js')
    if (clientMtime !== undefined) {
      const inputs = collectClientInputs(mtimeOf)
      if (inputs.length === 0) notes.push('client bundle freshness: no client inputs found to compare')
      else for (const problem of validateClientFreshness({ clientMtimeMs: clientMtime, inputs })) fail(problem)
    }
    notes.push(`client bundle: client.js (${clientBytes} bytes)`)
  }

  // Build completeness / stale output
  const sourceFiles = listFiles('src', (file) => file.endsWith('.ts'))
  if (sourceFiles.length === 0) fail('src/ contains no TypeScript sources')
  for (const source of sourceFiles) {
    const relativeSource = source.replace(/^src\//u, '')
    const compiledJs = `lib/${relativeSource.replace(/\.ts$/u, '.js')}`
    const compiledDts = `lib/${relativeSource.replace(/\.ts$/u, '.d.ts')}`
    if (!fileExists(compiledJs)) fail(`missing compiled output ${compiledJs} for ${source}`)
    if (!fileExists(compiledDts)) fail(`missing declaration output ${compiledDts} for ${source}`)
  }
  const compiledFiles = listFiles('lib')
  const expectedCompiled = new Set()
  for (const source of sourceFiles) {
    const relativeSource = source.replace(/^src\//u, '')
    expectedCompiled.add(`lib/${relativeSource.replace(/\.ts$/u, '.js')}`)
    expectedCompiled.add(`lib/${relativeSource.replace(/\.ts$/u, '.d.ts')}`)
  }
  for (const compiled of compiledFiles) {
    if (!expectedCompiled.has(compiled)) fail(`stale compiled artifact with no source counterpart: ${compiled}`)
    if ((compiled.endsWith('.ts') && !compiled.endsWith('.d.ts')) || compiled.endsWith('.map')) {
      fail(`unexpected build artifact: ${compiled}`)
    }
  }
  notes.push(`${sourceFiles.length} source file(s), ${compiledFiles.length} compiled artifact(s)`)

  // Bundle patch / migration overlay
  if (fileExists('cordis.patch.yml')) {
    const patch = readText('cordis.patch.yml')
    for (const expected of ['id: web', 'searchProvider: anysearch', 'fetchProvider: anysearch', 'web-search-anysearch-loop', pkg.name]) {
      if (!patch.includes(expected)) fail(`cordis.patch.yml must reference "${expected}"`)
    }
  }
  if (fileExists('migration/disable-anysearch.patch.yml')) {
    const migration = readText('migration/disable-anysearch.patch.yml')
    for (const expected of ['web-search-anysearch', 'disabled: true']) {
      if (!migration.includes(expected)) fail(`migration/disable-anysearch.patch.yml must reference "${expected}"`)
    }
  }

  // Locale files
  for (const localeFile of ['locale/en.json', 'locale/zh.json']) {
    if (!fileExists(localeFile)) continue
    try {
      const locale = JSON.parse(readText(localeFile))
      if (typeof locale?.meta?.title !== 'string' || locale.meta.title.length === 0) {
        fail(`${localeFile} must contain a non-empty meta.title`)
      }
      if (typeof locale?.meta?.description !== 'string' || locale.meta.description.length === 0) {
        fail(`${localeFile} must contain a non-empty meta.description`)
      }
    } catch (error) {
      fail(`${localeFile} is not valid JSON: ${error.message}`)
    }
  }

  // Native addon
  const nativeFiles = listFiles('native')
  for (const target of market ? marketTargets : [`${process.platform}-${process.arch}`]) {
    const file = `native/${target}/anysearch_core.node`
    if (!nativeFiles.includes(file)) {
      const message = `native addon for ${target} is not built: expected ${file}`
      if (market || requireNative) fail(message)
      else warn(message)
      continue
    }
    const size = statSync(join(ROOT, file)).size
    if (size === 0) fail(`native addon ${file} is empty`)
    notes.push(`native addon: ${file} (${size} bytes)`)
  }
  for (const file of nativeFiles) {
    if (!file.endsWith('.node')) fail(`unexpected file under native/: ${file}`)
  }

  // Report
  if (json) {
    process.stdout.write(JSON.stringify({ ok: problems.length === 0, problems, warnings, notes }, null, 2) + '\n')
  } else {
    for (const note of notes) console.log(`package:check note: ${note}`)
    for (const warning of warnings) console.warn(`package:check warning: ${warning}`)
    for (const problem of problems) console.error(`package:check error: ${problem}`)
    if (problems.length > 0) console.error(`package:check failed with ${problems.length} problem(s).`)
    else console.log(`package:check ok (${warnings.length} warning(s))`)
  }
  return problems.length > 0 ? 1 : 0
}

/** Execute the CLI only when this module is the process entry point. */
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  process.exitCode = main()
}
