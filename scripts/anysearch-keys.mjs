#!/usr/bin/env node
/**
 * Key-pool manager for the AnySearch plugin.
 *
 * Edits the `endpoints` list of this plugin inside a DSH profile patch, so a
 * pool of API keys can be maintained without hand-writing YAML. The tool only
 * ever writes credential *references* (`apiKeyEnv`); the key material stays in
 * the DSH credential store.
 *
 * Usage:
 *   node scripts/anysearch-keys.mjs list
 *   node scripts/anysearch-keys.mjs add ANYSEARCH_KEY_2 [--id key-2] [--account acct-b] [--quota 1000]
 *   node scripts/anysearch-keys.mjs remove key-2
 *   node scripts/anysearch-keys.mjs strategy least-used
 *   node scripts/anysearch-keys.mjs check
 *
 * Options:
 *   --profile <name>   DSH profile name (default: desktop)
 *   --home <path>      DSH home (default: $DSH_HOME or ~/.dsh)
 *   --dry-run          print the resulting entry without writing
 */

import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const ENTRY_ID = 'web-search-anysearch-loop'
const PLUGIN_NAME = '@harnessagent/anysearch-loop'
const STRATEGIES = ['round-robin', 'least-used', 'latency']

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')

/** Read one `--flag value` pair. */
function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) fail(`--${name} needs a value`)
  return value
}

function fail(message) {
  console.error(`anysearch-keys: ${message}`)
  process.exit(1)
}

/** Load js-yaml from the profile (DSH ships it) or from this package. */
function loadYaml(home) {
  const require = createRequire(import.meta.url)
  const candidates = [
    join(home, 'profiles', 'web', 'node_modules', 'js-yaml'),
    'js-yaml',
  ]
  for (const candidate of candidates) {
    try {
      return require(candidate)
    } catch {
      // try the next location
    }
  }
  fail('js-yaml is not available; run from a DSH installation or `pnpm add -D js-yaml`')
}

const home = flag('home', process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const profile = flag('profile', 'desktop')
const patchPath = join(home, 'profiles', profile, 'cordis.patch.yml')
if (!existsSync(patchPath)) fail(`profile patch not found: ${patchPath}`)

const yaml = loadYaml(home)
const patch = yaml.load(readFileSync(patchPath, 'utf8')) ?? []
if (!Array.isArray(patch)) fail(`${patchPath} is not a YAML list`)

/**
 * Find (or create) the override layer for this plugin.
 *
 * The plugin is normally shipped as a bundle, so its entry comes from the
 * package patch layer. A `- id: ... config:` layer in the user profile patch
 * is the supported way to override that entry without touching the bundle.
 */
let layer = patch.find((candidate) => candidate?.id === ENTRY_ID)
if (layer === undefined) {
  layer = { id: ENTRY_ID, config: {} }
  patch.push(layer)
}
if (layer.config === null || typeof layer.config !== 'object') layer.config = {}
const config = layer.config
const endpoints = Array.isArray(config.endpoints) ? config.endpoints : []
config.endpoints = endpoints

/** Validate the pool before writing anything. */
async function validate(nextConfig) {
  let resolveConfig
  try {
    ({ resolveConfig } = await import(pathToFileURL(join(root, 'lib', 'config.js')).href))
  } catch {
    fail('built adapter missing; run `pnpm build:ts` first')
  }
  try {
    const resolved = resolveConfig(nextConfig, { warn: (message) => console.warn(`warning: ${message}`) })
    return resolved
  } catch (error) {
    fail(`invalid configuration: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function save(nextConfig, summary) {
  const backup = `${patchPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
  copyFileSync(patchPath, backup)
  writeFileSync(patchPath, yaml.dump(patch, { lineWidth: 200, noRefs: true }), 'utf8')
  console.log(`${summary}`)
  console.log(`patched ${patchPath}`)
  console.log(`backup  ${backup}`)
  console.log('restart DeepSeek Harness (or reload the plugin) to apply.')
}

/** Positional words in argv, with `--flag value` pairs removed. */
const positional = []
for (let index = 0; index < argv.length; index += 1) {
  const value = argv[index]
  if (value.startsWith('--')) {
    if (argv[index + 1] !== undefined && !argv[index + 1].startsWith('--')) index += 1
    continue
  }
  positional.push(value)
}
const [command, ...rest] = positional

if (command === 'list') {
  if (endpoints.length === 0) {
    console.log('(no endpoints configured; the plugin uses the top-level apiKeyEnv)')
  } else {
    for (const endpoint of endpoints) {
      const quota = endpoint.dailyQuota === undefined ? 'default' : endpoint.dailyQuota
      console.log(`${endpoint.id}\t${endpoint.apiKeyEnv}\taccount=${endpoint.account ?? endpoint.id}\tquota=${quota}`)
    }
  }
  console.log(`strategy=${config.pool?.strategy ?? 'round-robin'}`)
  process.exit(0)
}

if (command === 'add') {
  const reference = rest[0]
  if (reference === undefined) fail('usage: add <credential-ref> [--id ID] [--account A] [--quota N]')
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(reference)) {
    const suggestion = reference.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase()
    fail(
      `"${reference}" is not a credential reference name.` +
        ' References are POSIX-style environment variable names: letters, digits and' +
        ' underscores only, not starting with a digit.' +
        ` Try: ${suggestion}`
    )
  }
  const id = flag('id', reference.toLowerCase().replace(/_/g, '-'))
  if (endpoints.length >= 32) fail('a pool holds at most 32 endpoints')
  const existing = endpoints.findIndex((endpoint) => endpoint.id === id)
  const entry = { id, apiKeyEnv: reference }
  const account = flag('account', undefined)
  if (account !== undefined) entry.account = account
  const quota = flag('quota', undefined)
  if (quota !== undefined) entry.dailyQuota = Number(quota)
  if (existing >= 0) endpoints[existing] = entry
  else endpoints.push(entry)
  await validate(config)
  if (dryRun) {
    console.log(yaml.dump({ [ENTRY_ID]: config }))
    process.exit(0)
  }
  save(config, `${existing >= 0 ? 'updated' : 'added'} endpoint ${id} -> ${reference}`)
  process.exit(0)
}

if (command === 'remove') {
  const id = rest[0]
  if (id === undefined) fail('usage: remove <endpoint-id>')
  const index = endpoints.findIndex((endpoint) => endpoint.id === id)
  if (index < 0) fail(`no endpoint with id "${id}"`)
  endpoints.splice(index, 1)
  await validate(config)
  save(config, `removed endpoint ${id}`)
  process.exit(0)
}

if (command === 'strategy') {
  const strategy = rest[0]
  if (!STRATEGIES.includes(strategy)) fail(`strategy must be one of: ${STRATEGIES.join(', ')}`)
  config.pool = { ...config.pool ?? {}, strategy }
  await validate(config)
  save(config, `strategy=${strategy}`)
  process.exit(0)
}

if (command === 'check') {
  const resolved = await validate(config)
  console.log(`ok: ${resolved.endpoints.length} endpoint(s), strategy=${resolved.pool.strategy}`)
  for (const endpoint of resolved.endpoints) {
    console.log(`  ${endpoint.id} -> ${endpoint.apiKeyEnv} (account ${endpoint.account}, quota ${endpoint.dailyQuota})`)
  }
  process.exit(0)
}

fail(`unknown command "${command ?? ''}"; use list|add|remove|strategy|check`)
