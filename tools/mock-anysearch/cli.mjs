#!/usr/bin/env node
/**
 * Standalone launcher for the mock AnySearch server.
 *
 * Prints one JSON line describing the listening server, then serves until
 * SIGINT/SIGTERM. Useful for manual checks and out-of-process harness runs.
 *
 * Usage:
 *   node tools/mock-anysearch/cli.mjs [--scenario success] [--port 0]
 *                                     [--host 127.0.0.1] [--base-path /anysearch]
 *                                     [--endpoint a=success --endpoint b=error-402-credentials]
 */

import { createMockServer } from './server.mjs'
import { SCENARIO_NAMES, DEFAULT_SCENARIO, getScenario } from './scenarios.mjs'

const args = process.argv.slice(2)
let scenario = DEFAULT_SCENARIO
let port = 0
let host = '127.0.0.1'
let basePath = ''
const endpoints = []

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--help' || arg === '-h') {
    process.stdout.write(
      'usage: cli.mjs [--scenario <name>] [--port <n>] [--host <addr>] [--base-path <path>] ' +
        '[--endpoint <id>=<scenario>]...\nknown scenarios: ' +
        SCENARIO_NAMES.join(', ') +
        '\n',
    )
    process.exit(0)
  }
  if (arg === '--scenario') {
    scenario = requireValue(args, (index += 1), '--scenario')
    getScenario(scenario)
    continue
  }
  if (arg === '--port') {
    port = Number(requireValue(args, (index += 1), '--port'))
    continue
  }
  if (arg === '--host') {
    host = requireValue(args, (index += 1), '--host')
    continue
  }
  if (arg === '--base-path') {
    basePath = requireValue(args, (index += 1), '--base-path')
    continue
  }
  if (arg === '--endpoint') {
    const value = requireValue(args, (index += 1), '--endpoint')
    const separator = value.indexOf('=')
    if (separator <= 0) throw new Error('--endpoint expects <id>=<scenario>')
    const endpointId = value.slice(0, separator)
    const endpointScenario = value.slice(separator + 1)
    getScenario(endpointScenario)
    endpoints.push([endpointId, endpointScenario])
    continue
  }
  throw new Error('unknown argument: ' + arg)
}

const server = await createMockServer({ scenario, port, host, basePath })
for (const [endpointId, endpointScenario] of endpoints) {
  server.setEndpointScenario(endpointId, endpointScenario)
}

process.stdout.write(
  JSON.stringify({
    url: server.url,
    origin: server.origin,
    port: server.port,
    scenario: server.scenario,
    endpoints: Object.fromEntries(endpoints.map(([id]) => [id, server.endpointURL(id)])),
    scenarios: SCENARIO_NAMES,
  }) + '\n',
)

const shutdown = async () => {
  await server.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

function requireValue(values, index, flag) {
  const value = values[index]
  if (value === undefined) throw new Error(flag + ' requires a value')
  return value
}
