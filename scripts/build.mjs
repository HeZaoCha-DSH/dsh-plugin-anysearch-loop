#!/usr/bin/env node
/**
 * Full build: TypeScript adapter first, then the native addon.
 *
 * `pnpm build` intentionally fails when the Rust toolchain is missing; the
 * plugin has no JavaScript fallback. Use `--ts-only` only for local TypeScript
 * iteration (CI and packaging must run the full build).
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const tsOnly = process.argv.includes('--ts-only')
const steps = tsOnly
  ? ['scripts/build-ts.mjs', 'scripts/build-client.mjs']
  : ['scripts/build-ts.mjs', 'scripts/build-client.mjs', 'scripts/build-native.mjs']

for (const step of steps) {
  const result = spawnSync(process.execPath, [step], { cwd: root, stdio: 'inherit' })
  if (result.error !== undefined) {
    console.error(`build failed to start ${step}: ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) process.exit(result.status ?? 1)
}

console.log(tsOnly ? 'build ok (TypeScript only; native addon not built)' : 'build ok (TypeScript + native addon)')
