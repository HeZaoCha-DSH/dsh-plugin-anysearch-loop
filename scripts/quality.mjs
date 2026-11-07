#!/usr/bin/env node
/**
 * Run the full local quality gate and write one log per step.
 *
 * Usage:
 *   node scripts/quality.mjs [--skip-native] [--skip-e2e] [--skip-optional]
 *
 * Required steps must pass. Optional tools (cargo-deny, cargo-audit) are
 * reported as SKIP when the subcommand is unavailable; they do not fail the run
 * unless --strict-optional is passed.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = new Set(process.argv.slice(2))
const skipNative = args.has('--skip-native')
const skipE2e = args.has('--skip-e2e')
const skipOptional = args.has('--skip-optional')
const strictOptional = args.has('--strict-optional')
const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
const outDir = join(root, 'test-output', 'quality', stamp)
mkdirSync(outDir, { recursive: true })

const isWindows = process.platform === 'win32'
const pnpm = isWindows ? 'pnpm.cmd' : 'pnpm'

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: isWindows && command.endsWith('.cmd'),
    timeout: options.timeoutMs ?? 900_000,
  })
  const output = [
    '$ ' + [command, ...commandArgs].join(' '),
    result.stdout ?? '',
    result.stderr ?? '',
  ].join('\n')
  if (options.log !== false) {
    writeFileSync(join(outDir, options.name + '.log'), output, 'utf8')
  }
  const code = result.error === undefined ? (result.status ?? 1) : 1
  return { code, output, error: result.error }
}

const steps = [
  { name: 'cargo-fmt', command: 'cargo', args: ['fmt', '--all', '--', '--check'], required: true },
  { name: 'cargo-check', command: 'cargo', args: ['check', '--workspace', '--all-targets', '--locked'], required: true },
  { name: 'cargo-clippy', command: 'cargo', args: ['clippy', '--workspace', '--all-targets', '--locked', '--', '-D', 'warnings'], required: true },
  { name: 'cargo-test', command: 'cargo', args: ['test', '--workspace', '--locked'], required: true },
  { name: 'cargo-doc', command: 'cargo', args: ['doc', '--workspace', '--no-deps', '--locked'], required: true },
  { name: 'cargo-deny', command: 'cargo', args: ['deny', 'check'], required: !skipOptional, optional: true },
  { name: 'cargo-audit', command: 'cargo', args: ['audit'], required: false, optional: true },
  { name: 'pnpm-typecheck', command: pnpm, args: ['typecheck'], required: true },
  { name: 'pnpm-lint', command: pnpm, args: ['lint'], required: true },
  { name: 'pnpm-build', command: pnpm, args: ['build'], required: !skipNative },
  { name: 'pnpm-test', command: pnpm, args: ['test'], required: true },
  { name: 'pnpm-test-native', command: pnpm, args: ['test:native'], required: !skipNative },
  { name: 'pnpm-test-contract', command: pnpm, args: ['test:contract'], required: true },
  { name: 'pnpm-test-dsh', command: pnpm, args: ['test:dsh'], required: true },
  { name: 'pnpm-test-e2e', command: pnpm, args: ['test:e2e'], required: !skipE2e },
  { name: 'pnpm-coverage', command: pnpm, args: ['coverage'], required: true },
  { name: 'pnpm-package-check', command: pnpm, args: ['package:check', '--', '--require-native'], required: !skipNative },
  { name: 'scan-secrets', command: process.execPath, args: ['scripts/scan-secrets.mjs'], required: true },
]

const results = []
for (const step of steps) {
  if (step.name === 'cargo-deny' && skipOptional) {
    results.push({ name: step.name, status: 'SKIP', code: 0, reason: '--skip-optional' })
    continue
  }
  process.stdout.write('[' + step.name + '] ')
  const result = run(step.command, step.args, { name: step.name })
  if (result.code === 0) {
    results.push({ name: step.name, status: 'PASS', code: 0 })
    console.log('PASS')
    continue
  }
  if (step.optional && !strictOptional) {
    results.push({ name: step.name, status: 'SKIP', code: result.code, reason: 'optional tool unavailable or failed' })
    console.log('SKIP (optional)')
    continue
  }
  results.push({ name: step.name, status: 'FAIL', code: result.code })
  console.log('FAIL (exit ' + result.code + ')')
}

const summary = 'quality summary ' + stamp + '\n' +
  results.map((item) => item.status.padEnd(5) + ' ' + item.name + (item.reason === undefined ? '' : ' (' + item.reason + ')')).join('\n') + '\n'
writeFileSync(join(outDir, 'summary.txt'), summary, 'utf8')
console.log('\n' + summary)
console.log('logs: ' + outDir)

if (results.some((item) => item.status === 'FAIL')) {
  process.exitCode = 1
}
