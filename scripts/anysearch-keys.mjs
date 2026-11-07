#!/usr/bin/env node
/**
 * Key-pool manager for the AnySearch plugin.
 *
 * Edits the same document the settings page edits
 * ($DSH_HOME/storages/anysearch-loop/pool.json), so the CLI and the UI can never
 * disagree about what the pool is. The tool only ever writes credential
 * *references*; key material lives in the DSH credential store.
 *
 * Mutating commands hold the same cross-process lock as the host
 * (`<pool.json>.lock`): a CLI write can no longer interleave with a settings
 * page save. The lock is created atomically, released in `finally`, and a stale
 * lock (crashed writer) is recovered after 30 s. A busy pool fails with an
 * actionable message instead of corrupting or silently losing the other write.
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
let rules
let lock
try {
  schema = await import(pathToFileURL(join(root, 'lib', 'pool-schema.js')).href)
  rules = await import(pathToFileURL(join(root, 'lib', 'endpoint-rules.js')).href)
  lock = await import(pathToFileURL(join(root, 'lib', 'pool-lock.js')).href)
} catch {
  fail('built adapter missing; run pnpm build:ts first')
}

/** Monotonic suffix so two CLI runs never share a temp file. */
let tempCounter = 0

/** Read and validate the current document; throws on a broken file. */
function readDocument() {
  if (!existsSync(poolFile)) return schema.emptyPoolDocument()
  let parsed
  try {
    parsed = JSON.parse(readFileSync(poolFile, 'utf8'))
  } catch (error) {
    throw new Error('pool document at ' + poolFile + ' could not be parsed: ' + (error instanceof Error ? error.message : error))
  }
  const result = schema.validatePoolDocument(parsed)
  if (!result.ok) {
    throw new Error('pool document at ' + poolFile + ' is invalid (' + result.fields.map((field) => field.path).join(', ') + '); fix it in the settings page')
  }
  return result.document
}

/** Validate one candidate document and build the v2 document to persist. */
function buildNext(document) {
  const result = schema.validatePoolDocument({ ...document, revision: document.revision })
  if (!result.ok) {
    throw new Error('invalid configuration: ' + result.fields.map((field) => field.path + ': ' + field.message).join('; '))
  }
  return {
    version: schema.POOL_DOCUMENT_VERSION,
    revision: document.revision + 1,
    strategy: result.document.strategy,
    endpoints: result.document.endpoints,
  }
}

/** Atomic write: unique temp file, then rename over the target. */
function writeAtomic(next) {
  mkdirSync(dirname(poolFile), { recursive: true })
  const temp = poolFile + '.' + String(process.pid) + '.' + String((tempCounter += 1)) + '.tmp'
  writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  renameSync(temp, poolFile)
}

/**
 * Read-modify-write one document while holding the cross-process lock.
 *
 * @param change - pure-ish transform from the current document to
 *   `{ document, summary }`; presentation-only failures must throw a message.
 */
async function saveChange(change) {
  if (dryRun) {
    const candidate = change(readDocument()).document
    console.log(JSON.stringify(buildNext(candidate), null, 2))
    return undefined
  }
  let result
  try {
    result = await lock.withPoolLock(poolFile, async () => {
      const current = readDocument()
      const { document: candidate, summary } = change(current)
      const next = buildNext(candidate)
      if (existsSync(poolFile)) {
        copyFileSync(poolFile, poolFile + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-'))
      }
      writeAtomic(next)
      return { next, summary }
    })
  } catch (error) {
    if (error instanceof lock.PoolLockTimeoutError) {
      fail('the key pool is locked by another process (settings page save or another CLI run); retry in a moment')
    }
    fail(error instanceof Error ? error.message : String(error))
  }
  console.log(result.summary)
  console.log('wrote ' + poolFile)
  console.log('the settings page and the plugin pick this up on the next request.')
  return result.next
}

function printDocument(document) {
  if (document.endpoints.length === 0) {
    console.log('(no endpoints configured; the plugin uses the composition/strategy-only entry)')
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
}

if (command === 'list') {
  let document
  try {
    document = readDocument()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  printDocument(document)
  process.exit(0)
}

if (command === 'add') {
  const reference = rest[0]
  if (reference === undefined) {
    fail('usage: add <credential-ref> [--id ID] [--account A] [--quota N] [--label TEXT] [--note NOTE]')
  }
  if (!rules.CREDENTIAL_REFERENCE_PATTERN.test(reference)) {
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
  await saveChange((current) => {
    const endpoints = current.endpoints.filter((endpoint) => endpoint.id !== id)
    if (endpoints.length >= schema.POOL_LIMITS.maxEndpoints) {
      throw new Error('a pool holds at most ' + String(schema.POOL_LIMITS.maxEndpoints) + ' endpoints')
    }
    endpoints.push(entry)
    return {
      document: { ...current, endpoints },
      summary: (endpoints.length > current.endpoints.length ? 'added ' : 'updated ') + id + ' -> ' + reference,
    }
  })
  process.exit(0)
}

if (command === 'remove') {
  const id = rest[0]
  if (id === undefined) fail('usage: remove <endpoint-id>')
  await saveChange((current) => {
    const endpoints = current.endpoints.filter((endpoint) => endpoint.id !== id)
    if (endpoints.length === current.endpoints.length) throw new Error('no endpoint with id "' + id + '"')
    return { document: { ...current, endpoints }, summary: 'removed ' + id }
  })
  process.exit(0)
}

if (command === 'strategy') {
  const strategy = rest[0]
  if (!STRATEGIES.includes(strategy)) fail('strategy must be one of: ' + STRATEGIES.join(', '))
  await saveChange((current) => ({
    document: { ...current, strategy },
    summary: 'strategy=' + strategy,
  }))
  process.exit(0)
}

if (command === 'check') {
  let document
  try {
    document = readDocument()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  console.log('ok: ' + String(document.endpoints.length) + ' endpoint(s), strategy=' + document.strategy)
  for (const endpoint of document.endpoints) {
    console.log('  ' + endpoint.id + ' -> ' + endpoint.apiKeyEnv + ' (account ' + (endpoint.account ?? endpoint.id) + ', quota ' + String(endpoint.dailyQuota ?? 'default') + ')')
  }
  process.exit(0)
}

fail('unknown command "' + (command ?? '') + '"; use list|add|remove|strategy|check')
