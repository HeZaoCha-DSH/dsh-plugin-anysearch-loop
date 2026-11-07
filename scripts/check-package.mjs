#!/usr/bin/env node
/**
 * Validate the built package layout before publishing/packing.
 *
 * Run after `pnpm build`. Checks that:
 * - package.json metadata/exports/peer deps are coherent;
 * - every TypeScript source under src/ has matching lib/ JavaScript and declaration output;
 * - no stale compiled files remain in lib/;
 * - the bundle patch, migration overlay, and locale files exist and are valid;
 * - the native addon exists for this host (warning by default; `--require-native`
 *   turns it into an error for release verification).
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const requireNative = process.argv.includes('--require-native')
const problems = []
const warnings = []
const notes = []

function fail(message) {
  problems.push(message)
}
function warn(message) {
  warnings.push(message)
}
function readText(relativePath) {
  return readFileSync(join(root, relativePath), 'utf8')
}
function fileExists(relativePath) {
  try {
    return statSync(join(root, relativePath)).isFile()
  } catch {
    return false
  }
}
function listFiles(relativeDir, predicate = () => true) {
  const absoluteDir = join(root, relativeDir)
  if (!existsSync(absoluteDir)) return []
  const found = []
  for (const entry of readdirSync(absoluteDir, { withFileTypes: true })) {
    const entryRelative = join(relativeDir, entry.name)
    if (entry.isDirectory()) found.push(...listFiles(entryRelative, predicate))
    else if (entry.isFile() && predicate(entryRelative)) found.push(entryRelative)
  }
  return found
}

// ---------------------------------------------------------------------------
// package.json
// ---------------------------------------------------------------------------
let pkg
try {
  pkg = JSON.parse(readText('package.json'))
} catch (error) {
  console.error(`package:check failed: package.json is missing or invalid: ${error.message}`)
  process.exit(1)
}

if (pkg.name !== '@harnessagent/anysearch-loop') fail(`package.json name must be "@harnessagent/anysearch-loop" (got "${pkg.name}")`)
if (pkg.type !== 'module') fail('package.json must declare "type": "module"')
if (typeof pkg.version !== 'string' || pkg.version.length === 0) fail('package.json must declare a version')

const expectedExports = {
  types: './lib/index.d.ts',
  import: './lib/index.js',
  default: './lib/index.js',
}
for (const [key, expected] of Object.entries(expectedExports)) {
  const actual = pkg.exports?.['.']?.[key]
  if (actual !== expected) fail(`package.json exports["."].${key} must be "${expected}" (got "${String(actual)}")`)
}
if (pkg.main !== 'lib/index.js') fail(`package.json main must be "lib/index.js" (got "${String(pkg.main)}")`)
if (pkg.types !== 'lib/index.d.ts') fail(`package.json types must be "lib/index.d.ts" (got "${String(pkg.types)}")`)

// Browser half: the settings page disappears silently when this export or the
// dsh.client declaration is missing, so both are release-blocking.
if (pkg.exports?.['./client'] !== './client.js') {
  fail(`package.json exports["./client"] must be "./client.js" (got "${String(pkg.exports?.['./client'])}")`)
}
if (pkg.dsh?.client?.platform !== 'web') {
  fail(`package.json dsh.client.platform must be "web" (got "${String(pkg.dsh?.client?.platform)}")`)
}

const requiredFilesEntries = ['lib/**/*.js', 'lib/**/*.d.ts', 'native/**/*.node', 'cordis.patch.yml', 'migration/**', 'locale/*.json', 'client.js']
const filesEntries = Array.isArray(pkg.files) ? pkg.files : []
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
]
for (const peer of expectedPeers) {
  if (typeof pkg.peerDependencies?.[peer] !== 'string') fail(`package.json peerDependencies must declare "${peer}"`)
}
if (typeof pkg.dependencies?.['@deepseek-ai/schemastery'] !== 'string') {
  fail('package.json dependencies must declare "@deepseek-ai/schemastery"')
}
if (typeof pkg.engines?.dsh !== 'string') fail('package.json engines.dsh must be declared')
if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') fail('package.json dsh.bundle.patch must be "./cordis.patch.yml"')

for (const script of ['build', 'build:ts', 'build:native', 'typecheck', 'package:check']) {
  if (typeof pkg.scripts?.[script] !== 'string') fail(`package.json scripts must declare "${script}"`)
}

// ---------------------------------------------------------------------------
// Required shipped files
// ---------------------------------------------------------------------------
const requiredArtifacts = [
  'lib/index.js',
  'lib/index.d.ts',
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

// ---------------------------------------------------------------------------
// Browser half (client.js)
// ---------------------------------------------------------------------------
const CLIENT_BUNDLE_BUDGET = 64_000
if (fileExists('client.js')) {
  const clientBundle = readText('client.js')
  const clientBytes = statSync(join(root, 'client.js')).size
  if (clientBytes > CLIENT_BUNDLE_BUDGET) {
    fail(`client.js is ${clientBytes} bytes; budget is ${CLIENT_BUNDLE_BUDGET}`)
  }
  for (const needle of ['__ModuleLoader__.load(', 'settings.section', "'anysearch-loop'", "require('react')"]) {
    if (!clientBundle.includes(needle)) fail(`client.js is missing required marker: ${needle}`)
  }
  try {
    // The shell evaluates this file as one classic script, not a module.
    new Function(clientBundle) // eslint-disable-line no-new-func
  } catch (error) {
    fail(`client.js does not parse as a classic script: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (/as_sk_[A-Za-z0-9]{8,}/u.test(clientBundle)) fail('client.js must not carry API key material')
  notes.push(`client bundle: client.js (${clientBytes} bytes)`)
}

// ---------------------------------------------------------------------------
// Build completeness / stale output
// ---------------------------------------------------------------------------
const sourceFiles = listFiles('src', (file) => file.endsWith('.ts'))
if (sourceFiles.length === 0) fail('src/ contains no TypeScript sources')
for (const source of sourceFiles) {
  const relativeSource = relative('src', source)
  const compiledJs = join('lib', relativeSource.replace(/\.ts$/u, '.js'))
  const compiledDts = join('lib', relativeSource.replace(/\.ts$/u, '.d.ts'))
  if (!fileExists(compiledJs)) fail(`missing compiled output ${compiledJs} for ${source}`)
  if (!fileExists(compiledDts)) fail(`missing declaration output ${compiledDts} for ${source}`)
}
const compiledFiles = listFiles('lib')
const expectedCompiled = new Set()
for (const source of sourceFiles) {
  const relativeSource = relative('src', source)
  expectedCompiled.add(join('lib', relativeSource.replace(/\.ts$/u, '.js')))
  expectedCompiled.add(join('lib', relativeSource.replace(/\.ts$/u, '.d.ts')))
}
for (const compiled of compiledFiles) {
  if (!expectedCompiled.has(compiled)) fail(`stale compiled artifact with no source counterpart: ${compiled}`)
  if ((compiled.endsWith('.ts') && !compiled.endsWith('.d.ts')) || compiled.endsWith('.map')) {
    fail(`unexpected build artifact: ${compiled}`)
  }
}
notes.push(`${sourceFiles.length} source file(s), ${compiledFiles.length} compiled artifact(s)`)

// ---------------------------------------------------------------------------
// Bundle patch, migration overlay
// ---------------------------------------------------------------------------
if (fileExists('cordis.patch.yml')) {
  const patch = readText('cordis.patch.yml')
  for (const expected of [
    'id: web',
    'searchProvider: anysearch',
    'fetchProvider: anysearch',
    'web-search-anysearch-loop',
    pkg.name,
  ]) {
    if (!patch.includes(expected)) fail(`cordis.patch.yml must reference "${expected}"`)
  }
}
if (fileExists('migration/disable-anysearch.patch.yml')) {
  const migration = readText('migration/disable-anysearch.patch.yml')
  for (const expected of ['web-search-anysearch', 'disabled: true']) {
    if (!migration.includes(expected)) fail(`migration/disable-anysearch.patch.yml must reference "${expected}"`)
  }
}

// ---------------------------------------------------------------------------
// Locale files
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// Native addon
// ---------------------------------------------------------------------------
const platformArch = `${process.platform}-${process.arch}`
const addonRelative = join('native', platformArch, 'anysearch_core.node')
const addonPath = join(root, addonRelative)
if (!existsSync(addonPath)) {
  const message = `native addon for ${platformArch} is not built: expected ${addonRelative} (run pnpm build:native)`
  if (requireNative) fail(message)
  else warn(message)
} else {
  const size = statSync(addonPath).size
  if (size === 0) fail(`native addon ${addonRelative} is empty`)
  notes.push(`native addon: ${addonRelative} (${size} bytes)`)
  const nativeFiles = listFiles('native')
  for (const file of nativeFiles) {
    if (!file.endsWith('.node')) fail(`unexpected file under native/: ${file}`)
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
for (const note of notes) console.log(`package:check note: ${note}`)
for (const warning of warnings) console.warn(`package:check warning: ${warning}`)
if (problems.length > 0) {
  for (const problem of problems) console.error(`package:check error: ${problem}`)
  console.error(`package:check failed with ${problems.length} problem(s).`)
  process.exit(1)
}
console.log(`package:check ok (${warnings.length} warning(s))`)
