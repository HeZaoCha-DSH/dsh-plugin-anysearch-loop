#!/usr/bin/env node
/**
 * Live verification against the real AnySearch API.
 *
 * Opt-in by design: it spends real quota, so it runs only when a credential
 * reference is named explicitly. It prints routing facts only — never the key,
 * the query text, the response bodies or a full URL.
 *
 * Usage:
 *   node scripts/live-check.mjs --ref ANYSEARCH_ZAOCHAHE_GMAIL [--home ~/.dsh] [--rotation]
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const argv = process.argv.slice(2)
function flag(name, fallback) {
  const index = argv.indexOf('--' + name)
  if (index < 0) return fallback
  return argv[index + 1]
}
const ref = flag('ref', undefined)
if (ref === undefined) {
  console.error('live-check: pass --ref <CREDENTIAL_REF>; this spends real quota')
  process.exit(1)
}
const home = flag('home', process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const rotation = argv.includes('--rotation')

const raw = readFileSync(join(home, '.credentials.yaml'), 'utf8')
const match = new RegExp('^\\s{2}' + ref + ':\\s*(\\S+)\\s*$', 'm').exec(raw)
if (match === null) {
  console.error('live-check: reference ' + ref + ' is not in the credential store')
  process.exit(2)
}
const key = match[1]

const lib = pathToFileURL(join(root, 'lib')).href
const { resolveConfig } = await import(lib + '/config.js')
const { loadNativeEngine } = await import(lib + '/native.js')
const { TelemetryStore } = await import(lib + '/telemetry.js')
const { ObservableEngine } = await import(lib + '/observable-engine.js')

const dir = mkdtempSync(join(tmpdir(), 'anysearch-live-'))
const credentials = { 'live-1': key }
if (rotation) credentials['live-2'] = key
const endpoints = [{ id: 'live-1', apiKeyEnv: ref, account: 'live-a' }]
if (rotation) endpoints.push({ id: 'live-2', apiKeyEnv: ref, account: 'live-b' })

const config = resolveConfig({
  endpoints,
  state: { file: join(dir, 'quota-state.json'), flushIntervalMs: 200 },
  pool: { strategy: 'round-robin', maxAttempts: 2 },
})
const telemetry = new TelemetryStore()
const engine = new ObservableEngine({ inner: loadNativeEngine(config, credentials), telemetry })

let failures = 0
async function check(label, run) {
  const started = Date.now()
  try {
    const detail = await run()
    console.log('PASS  ' + label + '  ' + String(Date.now() - started) + 'ms  ' + detail)
  } catch (error) {
    failures += 1
    console.log('FAIL  ' + label + '  ' + String(Date.now() - started) + 'ms  ' + String(error?.code ?? '') + ' ' + String(error?.message ?? error))
  }
}

const context = (id) => ({ requestId: id })
let sampleUrl
await check('search', async () => {
  const result = await engine.search({ query: 'anysearch live check', maxResults: 3 }, context('live-search'))
  sampleUrl = result.results.find((item) => typeof item.url === 'string' && item.url.startsWith('http'))?.url
  return 'endpoint=' + result.endpointId + ' results=' + String(result.results.length) + ' used=' + String(result.quota.used)
})
await check('domains', async () => {
  const result = await engine.listDomains(context('live-domains'))
  return 'domains=' + String(result.domains.length)
})
await check('batch', async () => {
  const result = await engine.batchSearch(
    [
      { request: { query: 'anysearch batch one', maxResults: 1 }, includeContent: false },
      { request: { query: 'anysearch batch two', maxResults: 1 }, includeContent: false },
    ],
    context('live-batch'),
  )
  return 'ok=' + String(result.summary.succeeded) + ' failed=' + String(result.summary.failed)
})
await check('extract', async () => {
  if (sampleUrl === undefined) throw new Error('no url from search')
  const result = await engine.extract({ url: sampleUrl }, context('live-extract'))
  return 'content_len=' + String(result.content.length)
})
await check('quota', async () => {
  const snapshot = await engine.quotaSnapshot({ probe: false }, context('live-quota'))
  return 'accounts=' + String(snapshot.accounts.length) + ' used=' + String(snapshot.accounts[0]?.used) + ' qps=' + String(snapshot.endpoints[0]?.rateLimit?.limit ?? '-')
})
await check('invalid-input-is-free', async () => {
  try {
    await engine.search({ query: '  ' }, context('live-invalid'))
  } catch (error) {
    return 'code=' + String(error?.code) + ' attempts=' + String(error?.attempts ?? 0)
  }
  throw new Error('invalid query was accepted')
})
if (rotation) {
  await check('rotation-alternates', async () => {
    const order = []
    for (let index = 0; index < 4; index += 1) {
      const result = await engine.search({ query: 'anysearch rotation ' + String(index), maxResults: 1 }, context('live-rot-' + String(index)))
      order.push(result.endpointId)
    }
    const distinct = new Set(order).size
    if (distinct < 2) throw new Error('pool never rotated: ' + order.join(','))
    return 'order=' + order.join(',')
  })
}

const snapshot = telemetry.snapshot()
console.log('today=' + JSON.stringify(snapshot.today))
for (const endpoint of snapshot.endpoints) {
  console.log('  ' + endpoint.endpointId + ' calls=' + String(endpoint.total) + ' ok=' + String(endpoint.succeeded) + ' failed=' + String(endpoint.failed))
}
await engine.shutdown()
console.log(failures === 0 ? 'live-check: PASS' : 'live-check: ' + String(failures) + ' failure(s)')
process.exit(failures === 0 ? 0 : 1)
