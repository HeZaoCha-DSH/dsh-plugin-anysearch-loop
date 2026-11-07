#!/usr/bin/env node
/**
 * Key-pool manager for the AnySearch plugin.
 *
 * Edits the same document the settings page edits
 * ($DSH_HOME/storages/anysearch-loop/pool.json), so the CLI and the UI can never
 * disagree about what the pool is. The tool only ever writes credential
 * *references*; key material lives in the DSH credential store.
 *
 * Usage:
 *   node scripts/anysearch-keys.mjs list
 *   node scripts/anysearch-keys.mjs add ANYSEARCH_KEY_2 [--id key-2] [--account acct-b] [--quota 1000] [--label LABEL] [--note NOTE]
 *   node scripts/anysearch-keys.mjs remove key-2
 *   node scripts/anysearch-keys.mjs strategy least-used
 *   node scripts/anysearch-keys.mjs check
 *
 * Options:
 *   --home <path>   DSH home (default: $DSH_HOME or ~/.dsh)
 *   --dry-run       print the resulting document without writing
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const STRATEGIES = ['round-robin', 'least-used', 'latency']

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')

/** Positional words in argv, with flag/value pairs removed. */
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

function flag(name, fallback) {
  const index = argv.indexOf('--' + name)
  if (index < 0) return fallback
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) fail('--' + name + ' needs a value')
  return value
}

function fail(message) {
  console.error('anysearch-keys: ' + message)
  process.exit(1)
}

const home = flag('home', process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const poolFile = join(home, 'storages', 'anysearch-loop', 'pool.json')

let schema
try {
  schema = await import(pathToFileURL(join(root, 'lib', 'pool-schema.js')).href)
} catch {
  fail('built adapter missing; run pnpm build:ts first')
}

function readDocument() {
  if (!existsSync(poolFile)) return schema.emptyPoolDocument()
  try {
    const parsed = JSON.parse(readFileSync(poolFile, 'utf8'))
    const result = schema.validatePoolDocument(parsed)
    if (!result.ok) fail('pool document at ' + poolFile + ' is invalid; fix it in the settings page')
    return result.document
  } catch (error) {
    fail('pool document at ' + poolFile + ' could not be parsed: ' + (error instanceof Error ? error.message : error))
  }
}

function save(document, summary) {
  const result = schema.validatePoolDocument({ ...document, revision: document.revision })
  if (!result.ok) {
    fail('invalid configuration: ' + result.fields.map((field) => field.path + ': ' + field.message).join('; '))
  }
  const next = {
    revision: document.revision + 1,
    strategy: result.document.strategy,
    endpoints: result.document.endpoints,
  }
  if (dryRun) {
    console.log(JSON.stringify(next, null, 2))
    return next
  }
  mkdirSync(dirname(poolFile), { recursive: true })
  if (existsSync(poolFile)) {
    copyFileSync(poolFile, poolFile + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-'))
  }
  const temp = poolFile + '.tmp'
  writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  renameSync(temp, poolFile)
  console.log(summary)
  console.log('wrote ' + poolFile)
  console.log('the settings page and the plugin pick this up on the next request.')
  return next
}

const document = readDocument()

if (command === 'list') {
  if (document.endpoints.length === 0) {
    console.log('(no endpoints configured; the plugin uses the composition entry)')
  } else {
    for (const endpoint of document.endpoints) {
      const quota = endpoint.dailyQuota === undefined ? 'default' : endpoint.dailyQuota
      const state = endpoint.enabled === false ? 'disabled' : 'enabled'
      console.log(
        [endpoint.id, endpoint.apiKeyEnv, 'account=' + (endpoint.account ?? endpoint.id), 'quota=' + quota, state, endpoint.label ?? '']
          .join('\t')
          .trimEnd(),
      )
    }
  }
  console.log('strategy=' + document.strategy + ' (revision ' + document.revision + ')')
  process.exit(0)
}

if (command === 'add') {
  const reference = rest[0]
  if (reference === undefined) {
    fail('usage: add <credential-ref> [--id ID] [--account A] [--quota N] [--label TEXT] [--note TEXT]')
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(reference)) {
    fail('"' + reference + '" is not a credential reference name; use letters, digits and underscores')
  }
  const id = flag('id', reference.toLowerCase().replace(/_/g, '-'))
  const entry = { id, apiKeyEnv: reference }
  const account = flag('account', undefined)
  if (account !== undefined) entry.account = account
  const quota = flag('quota', undefined)
  if (quota !== undefined) entry.dailyQuota = Number(quota)
  const label = flag('label', undefined)
  if (label !== undefined) entry.label = label
  const note = flag('note', undefined)
  if (note !== undefined) entry.note = note
  const endpoints = document.endpoints.filter((endpoint) => endpoint.id !== id)
  if (endpoints.length >= schema.POOL_LIMITS.maxEndpoints) {
    fail('a pool holds at most ' + String(schema.POOL_LIMITS.maxEndpoints) + ' endpoints')
  }
  endpoints.push(entry)
  save({ ...document, endpoints }, (endpoints.length > document.endpoints.length ? 'added ' : 'updated ') + id + ' -> ' + reference)
  process.exit(0)
}

if (command === 'remove') {
  const id = rest[0]
  if (id === undefined) fail('usage: remove <endpoint-id>')
  const endpoints = document.endpoints.filter((endpoint) => endpoint.id !== id)
  if (endpoints.length === document.endpoints.length) fail('no endpoint with id "' + id + '"')
  save({ ...document, endpoints }, 'removed ' + id)
  process.exit(0)
}

if (command === 'strategy') {
  const strategy = rest[0]
  if (!STRATEGIES.includes(strategy)) fail('strategy must be one of: ' + STRATEGIES.join(', '))
  save({ ...document, strategy }, 'strategy=' + strategy)
  process.exit(0)
}

if (command === 'check') {
  const result = schema.validatePoolDocument(document)
  if (!result.ok) fail('invalid: ' + result.fields.map((field) => field.path + ': ' + field.message).join('; '))
  console.log('ok: ' + String(document.endpoints.length) + ' endpoint(s), strategy=' + document.strategy)
  for (const endpoint of document.endpoints) {
    console.log('  ' + endpoint.id + ' -> ' + endpoint.apiKeyEnv + ' (account ' + (endpoint.account ?? endpoint.id) + ', quota ' + String(endpoint.dailyQuota ?? 'default') + ')')
  }
  process.exit(0)
}

fail('unknown command "' + (command ?? '') + '"; use list|add|remove|strategy|check')
