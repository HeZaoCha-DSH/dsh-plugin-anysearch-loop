#!/usr/bin/env node
/**
 * Standalone RSS measurement for the native engine (soak harness companion).
 *
 * The vitest soak runs the same workload with the documented 10MiB/100k budget,
 * but its RSS sample is noisy because Vitest workers usually do not inherit
 * --expose-gc. This runner is the low-noise measurement: run it with
 *   node --expose-gc test/soak/measure-rss.mjs [--ops 50000] [--sample 10000]
 * It uses the built lib/native.js addon, the local mock server (recording off),
 * and reports bytes/op against the documented budget.
 */

import { createMockServer } from '../../tools/mock-anysearch/server.mjs'

const args = process.argv.slice(2)
function option(name, fallback) {
  const index = args.indexOf(name)
  if (index < 0) return fallback
  const value = args[index + 1]
  return value === undefined ? fallback : Number(value)
}

const operations = option('--ops', 50_000)
const sampleEvery = option('--sample', 10_000)
const gc = globalThis.gc
const gcState = typeof gc === 'function' ? 'available' : 'unavailable'
if (typeof gc === 'function') {
  gc()
  gc()
}

const { loadNativeEngine } = await import('../../lib/native.js')
const { resolveConfig } = await import('../../lib/config.js')

const server = await createMockServer({ recordRequests: false })
server.setScenario('success-open')
const engine = loadNativeEngine(
  resolveConfig(
    {
      baseURL: server.url,
      endpoints: [{ id: 'endpoint-1', requestsPerSecond: 100 }],
      pool: { maxAttempts: 1, requestTimeoutMs: 2000, operationBudgetMs: 5000 },
      quota: { persist: false, defaultDailyLimit: 1_000_000, anonymousDailyLimit: 1_000_000 },
      state: { file: null },
    },
    { env: {} },
  ),
  {},
)

function sample(label) {
  const memory = process.memoryUsage()
  console.log(
    label + ' rss=' + String(Math.round(memory.rss / 1024)) + 'KiB heap=' + String(Math.round(memory.heapUsed / 1024)) +
      'KiB external=' + String(Math.round(memory.external / 1024)) + 'KiB',
  )
}

sample('warmup-start')
for (let index = 0; index < 500; index += 1) {
  await engine.search({ query: 'warm' }, { requestId: 'warm-' + String(index) })
}
if (typeof gc === 'function') gc()
const baseline = process.memoryUsage().rss
sample('baseline')

let measured = 0
const started = Date.now()
while (measured < operations) {
  await engine.search({ query: 'rss ' + String(measured % 100) }, { requestId: 'rss-' + String(measured) })
  measured += 1
  if (measured % sampleEvery === 0) {
    if (typeof gc === 'function') gc()
    sample('op' + String(measured))
  }
}
if (typeof gc === 'function') gc()
const growth = process.memoryUsage().rss - baseline
const elapsed = Date.now() - started
console.log(
  'measure: ops=' + String(operations) + ' growth=' + String(Math.round(growth / 1024)) + 'KiB' +
    ' => ' + String(Math.round(growth / operations)) + ' B/op' +
    ' (' + (elapsed / 1000).toFixed(1) + 's, gc=' + gcState + ', mock recording=off)',
)
console.log('budget: 10MiB per 100k ops ~= 105 B/op')
await engine.flush()
await engine.shutdown()
await server.close()
