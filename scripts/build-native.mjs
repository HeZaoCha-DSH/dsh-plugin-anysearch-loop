#!/usr/bin/env node
/**
 * Build the napi-rs addon and copy it to
 * native/<platform>-<arch>/anysearch_core.node.
 *
 * The artifact name is normalized here (instead of relying on the napi CLI
 * naming convention) because the plugin loads one fixed path per platform.
 *
 * Options:
 *   --debug      build the debug profile (default: release)
 *   --no-locked  do not pass --locked to cargo (default: locked)
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const profile = args.includes('--debug') ? 'debug' : 'release'
const locked = !args.includes('--no-locked')
const platformArch = `${process.platform}-${process.arch}`

const crateManifest = join(root, 'crates', 'anysearch-napi', 'Cargo.toml')
if (!existsSync(crateManifest)) {
  console.error(`build:native failed: missing ${crateManifest}`)
  process.exit(1)
}

const targetDir = process.env.CARGO_TARGET_DIR
  ? resolve(root, process.env.CARGO_TARGET_DIR)
  : join(root, 'target')

const cargoArgs = [
  'build',
  '--manifest-path',
  crateManifest,
  '--package',
  'anysearch-napi',
  ...profile === 'release' ? ['--release'] : [],
  ...locked ? ['--locked'] : [],
]

const cargo = process.env.CARGO ?? 'cargo'
const env = { ...process.env }
if (profile === 'release') {
  // Panic locations in prebuilt addons otherwise expose the builder's local paths.
  const cargoHome = resolve(root, env.CARGO_HOME || join(homedir(), '.cargo'))
  const flags = env.CARGO_ENCODED_RUSTFLAGS?.split('\x1f') ?? (env.RUSTFLAGS ?? '').split(' ')
  flags.push(`--remap-path-prefix=${cargoHome}=/cargo`, `--remap-path-prefix=${root}=/anysearch-loop`)
  env.CARGO_ENCODED_RUSTFLAGS = flags.filter(Boolean).join('\x1f')
}
const build = spawnSync(cargo, cargoArgs, { cwd: root, stdio: 'inherit', env })
if (build.error !== undefined) {
  console.error(
    `build:native failed to start cargo: ${build.error.message}. ` +
      'Install the Rust toolchain pinned by rust-toolchain.toml (rustup) and retry.',
  )
  process.exit(1)
}
if (build.status !== 0) {
  process.exit(build.status ?? 1)
}

const artifactByPlatform = {
  win32: 'anysearch_napi.dll',
  linux: 'libanysearch_napi.so',
  darwin: 'libanysearch_napi.dylib',
}
const artifactName = artifactByPlatform[process.platform]
if (artifactName === undefined) {
  console.error(`build:native failed: unsupported host platform "${process.platform}".`)
  process.exit(1)
}

// napi-rs tooling may emit either the platform cdylib name or
// `anysearch_napi.node`; copy whichever cargo/napi produced most recently.
const candidatePaths = [artifactName, 'anysearch_napi.node']
  .map((name) => join(targetDir, profile, name))
  .filter((candidate) => existsSync(candidate))
if (candidatePaths.length === 0) {
  console.error(
    `build:native failed: cargo reported success but neither ${join(targetDir, profile, artifactName)} ` +
      `nor ${join(targetDir, profile, 'anysearch_napi.node')} exists. ` +
      'Check the crate lib name (anysearch-napi) and CARGO_TARGET_DIR.',
  )
  process.exit(1)
}
const builtPath = candidatePaths.sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)[0]

const destinationDir = join(root, 'native', platformArch)
const destinationPath = join(destinationDir, 'anysearch_core.node')
mkdirSync(destinationDir, { recursive: true })
copyFileSync(builtPath, destinationPath)

const bytes = statSync(destinationPath).size
if (bytes === 0) {
  console.error(`build:native failed: wrote an empty addon at ${destinationPath}`)
  process.exit(1)
}
console.log(`build:native ok -> native/${platformArch}/anysearch_core.node (${bytes} bytes)`)
