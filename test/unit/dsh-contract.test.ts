/**
 * CLI: scripts/test-dsh-contract.mjs negative fixtures.
 *
 * The DSH package contract is what a profile relies on at install time. These
 * tests drive the real CLI against throw-away `--root` fixtures so a broken
 * client half (missing export/metadata/bundle or a malformed bundle) fails the
 * check instead of only being covered by the happy path.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const SCRIPT = join(ROOT, 'scripts', 'test-dsh-contract.mjs')

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

interface ContractResult {
  name: string
  status: 'pass' | 'fail' | 'skip'
  detail?: string
}

interface ContractReport {
  root: string
  results: ContractResult[]
}

/** Valid bundle text with every marker the DSH shell needs. */
function validClientText(): string {
  return [
    'window.__ModuleLoader__.load({',
    "  id: '@harnessagent/anysearch-loop',",
    '  factory: require => {',
    "    const React = require('react')",
    "    return { name: 'anysearch-loop', inject: ['slots', 'locale'], apply() {}, section: 'settings.section' }",
    '  },',
    '})',
  ].join('\n')
}

/** The repository manifest, used as the base for negative mutations. */
function validManifest(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>
}

/** Base files every fixture needs so the checker can reach its JSON report. */
function baseFixtureFiles(): Record<string, string> {
  return {
    'package.json': JSON.stringify(validManifest()),
    'client.js': validClientText(),
    'cordis.patch.yml': [
      'id: web',
      'config:',
      '  searchProvider: anysearch',
      '  fetchProvider: anysearch',
      '- insert:',
      '    - id: web-search-anysearch-loop',
      "      name: '@harnessagent/anysearch-loop'",
      '      config:',
      '        apiKeyEnv: ANYSEARCH_API_KEY',
      '',
    ].join('\n'),
    'migration/disable-anysearch.patch.yml': 'web-search-anysearch\ndisabled: true\n',
    '.gitignore': 'lib/\nnative/**/*.node\nnode_modules/\n',
    'src/index.ts': [
      "export const name = 'web-search-anysearch-loop'",
      "export const inject = ['web', 'credentials', 'systemPrompt', 'tools']",
      'export function apply() {}',
      '',
    ].join('\n'),
  }
}

/** Write files under one throw-away fixture root (base files first). */
function fixtureWith(files: Record<string, string>, omit: readonly string[] = []): string {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-dsh-contract-'))
  const merged: Record<string, string> = { ...baseFixtureFiles(), ...files }
  for (const relativePath of omit) delete merged[relativePath]
  writeFixtureFiles(workspace, merged)
  return workspace
}

/** Recursively write one file map under a root. */
function writeFixtureFiles(root: string, files: Record<string, string>): void {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(root, relativePath)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
}

/** Run the contract CLI against one root and parse its JSON report. */
function runContract(root: string): { status: number; report: ContractReport } {
  const result = spawnSync(process.execPath, [SCRIPT, '--root', root, '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  })
  const report = JSON.parse(result.stdout ?? '') as ContractReport
  return { status: result.status ?? -1, report }
}

/** Find one named check result. */
function checkNamed(report: ContractReport, name: string): ContractResult | undefined {
  return report.results.find((entry) => entry.name === name)
}

const CLIENT_EXPORT_CHECK = 'package: exports["./client"] exposes the browser half'
const CLIENT_BUNDLE_CHECK = 'client: browser bundle is shipped, bounded and loadable'

describe('test-dsh-contract CLI: honest failure on a broken client half', () => {
  it('fails the client export check when exports["./client"] is missing', () => {
    const manifest = validManifest()
    delete (manifest['exports'] as Record<string, unknown>)['./client']
    const root = fixtureWith({ 'package.json': JSON.stringify(manifest), 'client.js': validClientText() })
    const { status, report } = runContract(root)
    expect(status).toBe(1)
    expect(checkNamed(report, CLIENT_EXPORT_CHECK)?.status).toBe('fail')
    expect(checkNamed(report, CLIENT_EXPORT_CHECK)?.detail).toContain('exports["./client"]')
  })

  it('fails when dsh.client metadata is missing or not web', () => {
    const manifest = validManifest()
    manifest['dsh'] = { bundle: { patch: './cordis.patch.yml' } }
    const root = fixtureWith({ 'package.json': JSON.stringify(manifest), 'client.js': validClientText() })
    const { status, report } = runContract(root)
    expect(status).toBe(1)
    expect(checkNamed(report, CLIENT_EXPORT_CHECK)?.status).toBe('fail')
    expect(checkNamed(report, CLIENT_EXPORT_CHECK)?.detail).toContain('dsh.client.platform')
  })

  it('fails when the package files whitelist drops client.js', () => {
    const manifest = validManifest()
    manifest['files'] = (manifest['files'] as string[]).filter((entry) => entry !== 'client.js')
    const root = fixtureWith({ 'package.json': JSON.stringify(manifest), 'client.js': validClientText() })
    const { status, report } = runContract(root)
    expect(status).toBe(1)
    expect(checkNamed(report, CLIENT_EXPORT_CHECK)?.status).toBe('fail')
    expect(checkNamed(report, CLIENT_EXPORT_CHECK)?.detail).toContain('client.js')
  })

  it('fails the bundle check when client.js is missing', () => {
    const root = fixtureWith({}, ['client.js'])
    const { status, report } = runContract(root)
    expect(status).toBe(1)
    expect(checkNamed(report, CLIENT_BUNDLE_CHECK)?.status).toBe('fail')
    expect(checkNamed(report, CLIENT_BUNDLE_CHECK)?.detail).toContain('client.js is missing')
  })

  it('fails the bundle check when client.js exceeds the budget', () => {
    const root = fixtureWith({
      'package.json': JSON.stringify(validManifest()),
      'client.js': `${validClientText()}\n/* ${'x'.repeat(100_000)} */`,
    })
    const { status, report } = runContract(root)
    expect(status).toBe(1)
    expect(checkNamed(report, CLIENT_BUNDLE_CHECK)?.status).toBe('fail')
    expect(checkNamed(report, CLIENT_BUNDLE_CHECK)?.detail).toContain('budget is 100000')
  })

  it('fails the bundle check when client.js is not a classic script', () => {
    const root = fixtureWith({
      'package.json': JSON.stringify(validManifest()),
      'client.js': `${validClientText()}\nconst broken = {`,
    })
    const { status, report } = runContract(root)
    expect(status).toBe(1)
    expect(checkNamed(report, CLIENT_BUNDLE_CHECK)?.status).toBe('fail')
  })

  it('fails the bundle check when a loader marker is missing', () => {
    const root = fixtureWith({
      'package.json': JSON.stringify(validManifest()),
      'client.js': validClientText().replace("'settings.section'", "'other.section'"),
    })
    const { status, report } = runContract(root)
    expect(status).toBe(1)
    expect(checkNamed(report, CLIENT_BUNDLE_CHECK)?.status).toBe('fail')
    expect(checkNamed(report, CLIENT_BUNDLE_CHECK)?.detail).toContain('missing marker')
  })
})

const builtEntry = existsSync(join(ROOT, 'lib', 'index.js')) && existsSync(join(ROOT, 'client.js'))

describe.skipIf(!builtEntry)('test-dsh-contract CLI: repository root stays green', () => {
  it('passes on the built repository (client checks included)', () => {
    const { status, report } = runContract(ROOT)
    expect(status).toBe(0)
    expect(checkNamed(report, CLIENT_EXPORT_CHECK)?.status).toBe('pass')
    expect(checkNamed(report, CLIENT_BUNDLE_CHECK)?.status).toBe('pass')
  })
})
