#!/usr/bin/env node
/**
 * DSH package-contract checks that do not need a live host process.
 *
 * Verifies the rules a DSH profile relies on when it installs and composes this
 * plugin: the package manifest fields, the bundle patch layer, the migration
 * patch, locale catalogs, the frozen entry-point exports, dependency hygiene
 * (no undeclared @deepseek-ai imports, no dependency on the upstream plugin),
 * and the native artifact path convention.
 *
 * Usage: node scripts/test-dsh-contract.mjs [--json] [--root <dir>] [--strict]
 *
 * Exit codes: 0 pass (or pass with skips), 1 failure, 2 tool error.
 * --strict turns skipped checks into failures (used once a build exists).
 */

import { existsSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const results = []
let root = process.cwd()
let json = false
let strict = false

for (let index = 2; index < process.argv.length; index += 1) {
  const argument = process.argv[index]
  if (argument === '--json') json = true
  else if (argument === '--strict') strict = true
  else if (argument === '--root') {
    root = resolve(process.argv[(index += 1)] ?? '.')
  } else if (argument === '--help' || argument === '-h') {
    process.stdout.write('usage: test-dsh-contract.mjs [--json] [--root <dir>] [--strict]\n')
    process.exit(0)
  } else {
    throw new Error('unknown argument: ' + argument)
  }
}

/** Record one check outcome. */
function record(name, status, detail) {
  results.push({ name, status, detail })
}

/** Run one check, awaiting an async body so failures are recorded, not lost. */
async function check(name, body) {
  try {
    await body()
    record(name, 'pass')
  } catch (error) {
    record(name, 'fail', error instanceof Error ? error.message : String(error))
  }
}

/** Record a check that cannot run in this environment. */
function skip(name, reason) {
  record(name, 'skip', reason)
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function readJson(relativePath) {
  const text = await readFile(join(root, relativePath), 'utf8')
  return JSON.parse(text)
}

async function readText(relativePath) {
  return readFile(join(root, relativePath), 'utf8')
}

/** Collect files under a directory matching one extension. */
async function collect(directory, extension) {
  const found = []
  async function walk(current) {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        await walk(full)
      } else if (entry.isFile() && entry.name.endsWith(extension)) {
        found.push(full)
      }
    }
  }
  await walk(directory)
  return found
}

async function main() {
  const manifest = await readJson('package.json')

  await check('package: name is a non-empty string', () => {
    assert(typeof manifest.name === 'string' && manifest.name.length > 0, 'package.json name is missing')
  })

  const rootExport = manifest.exports?.['.']
  await check('package: ESM entry and type declarations', () => {
    assert(manifest.type === 'module', 'package.json type must be "module"')
    assert(typeof manifest.main === 'string', 'package.json main is missing')
    assert(typeof manifest.types === 'string', 'package.json types is missing')
    assert(rootExport !== undefined, 'package.json exports["."] is missing')
    assert(typeof rootExport.types === 'string', 'exports["."].types is missing')
    assert(typeof rootExport.import === 'string', 'exports["."].import is missing')
  })

  await check('package: exports["./client"] exposes the browser half', () => {
    assert(manifest.exports?.['./client'] === './client.js', 'exports["./client"] must be "./client.js"')
    assert(manifest.dsh?.client?.platform === 'web', 'dsh.client.platform must be "web"')
    const files = Array.isArray(manifest.files) ? manifest.files : []
    assert(files.includes('client.js'), 'package.json files must include "client.js"')
  })

  await check('client: browser bundle is shipped, bounded and loadable', async () => {
    const clientPath = join(root, 'client.js')
    assert(existsSync(clientPath), 'client.js is missing; run pnpm build:client')
    const bytes = statSync(clientPath).size
    assert(bytes <= 100_000, 'client.js is ' + String(bytes) + ' bytes; budget is 100000')
    const source = await readFile(clientPath, 'utf8')
    for (const needle of ['__ModuleLoader__.load(', 'settings.section', "'anysearch-loop'", "require('react')"]) {
      assert(source.includes(needle), 'client.js is missing marker: ' + needle)
    }
    new Function(source) // eslint-disable-line no-new-func
  })

  await check('package: engines declare node and dsh', () => {
    assert(typeof manifest.engines?.node === 'string', 'engines.node is missing')
    assert(typeof manifest.engines?.dsh === 'string', 'engines.dsh is missing')
  })

  const patchPath = manifest.dsh?.bundle?.patch
  await check('package: dsh.bundle.patch points at an existing patch layer', () => {
    assert(typeof patchPath === 'string', 'dsh.bundle.patch is missing')
    assert(existsSync(join(root, patchPath)), 'dsh.bundle.patch target does not exist: ' + String(patchPath))
  })

  await check('package: files whitelist ships native, bundle patch, locale and migration', () => {
    const files = Array.isArray(manifest.files) ? manifest.files : []
    for (const required of ['native/**/*.node', 'cordis.patch.yml', 'locale/*.json', 'migration/**']) {
      assert(files.includes(required), 'package.json files is missing "' + required + '"')
    }
  })

  await check('package: platforms declaration covers win32/linux/darwin', () => {
    const platforms = manifest.dsh?.bundle?.platforms
    assert(Array.isArray(platforms), 'dsh.bundle.platforms is missing')
    for (const platform of ['win32', 'linux', 'darwin']) {
      assert(platforms.includes(platform), 'dsh.bundle.platforms is missing ' + platform)
    }
  })

  const patchText = await readText(patchPath ?? 'cordis.patch.yml')
  await check('bundle patch: selects the anysearch providers on the web surface', () => {
    const compact = patchText.replace(/\s+/gu, ' ')
    assert(compact.includes('searchProvider: anysearch'), 'bundle patch must set web.searchProvider: anysearch')
    assert(compact.includes('fetchProvider: anysearch'), 'bundle patch must set web.fetchProvider: anysearch')
  })

  await check('bundle patch: inserts this plugin with a credential reference', () => {
    assert(patchText.includes('insert:'), 'bundle patch has no insert list')
    assert(
      patchText.includes('@harnessagent/anysearch-loop'),
      'bundle patch must insert @harnessagent/anysearch-loop',
    )
    assert(
      patchText.includes('apiKeyEnv: ANYSEARCH_API_KEY'),
      'bundle patch must configure apiKeyEnv: ANYSEARCH_API_KEY',
    )
  })

  await check('migration patch: disables the upstream plugin id', () => {
    const migrationPath = join(root, 'migration', 'disable-anysearch.patch.yml')
    assert(existsSync(migrationPath), 'migration/disable-anysearch.patch.yml is missing')
  })

  const migrationText = existsSync(join(root, 'migration', 'disable-anysearch.patch.yml'))
    ? await readText('migration/disable-anysearch.patch.yml')
    : ''
  await check('migration patch: names web-search-anysearch and disabled: true', () => {
    assert(migrationText.includes('web-search-anysearch'), 'migration patch must target the upstream plugin id')
    assert(migrationText.includes('disabled: true'), 'migration patch must set disabled: true')
  })

  for (const localePath of ['locale/en.json', 'locale/zh.json']) {
    await check('locale: ' + localePath + ' is valid JSON', async () => {
      await readJson(localePath)
    })
  }

  // Dependency hygiene over TypeScript and JavaScript sources.
  const sourceFiles = [...(await collect(join(root, 'src'), '.ts')), ...(await collect(join(root, 'lib'), '.js'))]
  const declared = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ])
  const importedPackages = new Set()
  for (const file of sourceFiles) {
    const text = await readFile(file, 'utf8')
    for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)['"](@[a-z0-9-]+\/[a-z0-9-]+)['"]/gu)) {
      const packageName = match[1]
      if (packageName !== undefined) importedPackages.add(packageName)
    }
  }

  await check('dependencies: every imported @deepseek-ai package is declared', () => {
    for (const packageName of importedPackages) {
      if (!packageName.startsWith('@deepseek-ai/')) continue
      assert(declared.has(packageName), 'undeclared dependency or peer: ' + packageName)
    }
  })

  await check('dependencies: the plugin never imports the upstream @anysearch/anysearch-dsh', () => {
    for (const packageName of importedPackages) {
      assert(packageName !== '@anysearch/anysearch-dsh', 'the fork must not depend on the upstream plugin package')
    }
  })

  await check('dependencies: runtime dependencies stay minimal (no bundled HTTP client)', () => {
    const dependencies = Object.keys(manifest.dependencies ?? {})
    for (const allowed of ['@deepseek-ai/schemastery']) {
      assert(dependencies.includes(allowed), 'expected runtime dependency ' + allowed)
    }
    assert(dependencies.length === 1, 'unexpected runtime dependencies: ' + dependencies.join(', '))
  })

  // Entry-point surface: prefer the built artifact, fall back to source assertions.
  const libEntry = join(root, 'lib', 'index.js')
  if (existsSync(libEntry)) {
    try {
      const module = await import(pathToFileURL(libEntry).href)
      await check('entry: built lib/index.js exports the frozen surface', () => {
        assert(module.name === 'web-search-anysearch-loop', 'unexpected plugin name: ' + String(module.name))
        assert(Array.isArray(module.inject), 'inject must be an array')
        for (const service of ['web', 'credentials', 'systemPrompt', 'tools']) {
          assert(module.inject.includes(service), 'inject is missing ' + service)
        }
        assert(typeof module.apply === 'function', 'apply must be a function')
        assert(module.Config !== undefined, 'Config must be exported')
      })
    } catch (error) {
      record('entry: built lib/index.js exports the frozen surface', 'fail', error instanceof Error ? error.message : String(error))
    }
  } else {
    skip('entry: built lib/index.js exports the frozen surface', 'lib/index.js is not built; run pnpm build:ts')
    const source = await readText('src/index.ts')
    await check('entry (source): declares the frozen name, inject list and apply', () => {
      assert(source.includes("export const name = 'web-search-anysearch-loop'"), 'src/index.ts name is not frozen at web-search-anysearch-loop')
      assert(source.includes('export function apply('), 'src/index.ts does not export apply')
      for (const service of ['web', 'credentials', 'systemPrompt', 'tools']) {
        assert(source.includes("'" + service + "'"), 'src/index.ts inject list is missing ' + service)
      }
    })
  }

  // Native artifact path convention.
  const platformArch = process.platform + '-' + process.arch
  const nativePath = join(root, 'native', platformArch, 'anysearch_core.node')
  await check('native: loader expects native/<platform>-<arch>/anysearch_core.node', () => {
    assert(
      existsSync(join(root, 'src', 'native.ts')),
      'src/native.ts is missing',
    )
  })
  if (existsSync(nativePath)) {
    record('native: addon present for ' + platformArch, 'pass')
  } else {
    skip('native: addon present for ' + platformArch, 'not built yet: ' + relative(root, nativePath))
  }

  // .gitignore keeps build output and native binaries out of git.
  const ignoreText = await readText('.gitignore')
  await check('git: build output and native binaries are ignored', () => {
    for (const pattern of ['lib/', 'native/**/*.node', 'node_modules/']) {
      assert(ignoreText.includes(pattern), '.gitignore is missing ' + pattern)
    }
  })

  // Secret scanner must be present and wired as part of the checks.
  await check('scripts: scan-secrets.mjs exists for the quality gate', () => {
    assert(existsSync(join(root, 'scripts', 'scan-secrets.mjs')), 'scripts/scan-secrets.mjs is missing')
  })

  report()
}

/** Print the report and set the exit code. */
function report() {
  const failures = results.filter((result) => result.status === 'fail')
  const skips = results.filter((result) => result.status === 'skip')
  if (json) {
    process.stdout.write(JSON.stringify({ root, results }, null, 2) + '\n')
  } else {
    process.stdout.write('dsh contract checks (' + String(results.length) + ')\n')
    for (const result of results) {
      const marker = result.status === 'pass' ? 'PASS' : result.status === 'skip' ? 'SKIP' : 'FAIL'
      process.stdout.write(
        '  [' + marker + '] ' + result.name + (result.detail === undefined ? '' : ': ' + result.detail) + '\n',
      )
    }
    process.stdout.write(
      '\npassed ' + String(results.length - failures.length - skips.length) + ', skipped ' + String(skips.length) + ', failed ' + String(failures.length) + '\n',
    )
  }
  const strictFailure = strict && (failures.length > 0 || skips.length > 0)
  process.exitCode = failures.length > 0 || strictFailure ? 1 : 0
  if (strictFailure && skips.length > 0 && failures.length === 0) {
    process.stderr.write('strict mode: skipped checks are treated as failures\n')
  }
}

await main().catch((error) => {
  process.stderr.write('test-dsh-contract: ' + (error instanceof Error ? error.stack ?? error.message : String(error)) + '\n')
  process.exit(2)
})
