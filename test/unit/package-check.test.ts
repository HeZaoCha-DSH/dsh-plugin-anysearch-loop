/**
 * Unit/CLI: scripts/check-package.mjs validators and negative fixtures.
 *
 * Pins the release-blocking browser-half rules (ARCH-6 follow-up): the pure
 * validators are exercised directly, and the CLI is driven against throw-away
 * `--root` fixtures so a regression in the checker itself is caught (the old
 * suite only ever ran it against a passing repository).
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CLIENT_BUNDLE_BUDGET,
  clientBundleBytes,
  dshEngineProblem,
  validateClientBundle,
  validateClientFreshness,
  validatePackageManifest,
} from '../../scripts/check-package.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const SCRIPT = join(ROOT, 'scripts', 'check-package.mjs')

let workspace: string | undefined

afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

/** A valid browser-half text carrying every loader marker the shell needs. */
function validClientText(): string {
  return [
    'window.__ModuleLoader__.load({',
    "  id: '@harnessagent/anysearch-loop',",
    '  factory: require => {',
    "    const React = require('react')",
    "    const plugin = { name: 'anysearch-loop', inject: ['slots', 'locale'], apply() {} }",
    "    plugin.register = { name: 'settings.section' }",
    '    return plugin',
    '  },',
    '})',
  ].join('\n')
}

/** A package.json that satisfies the manifest validator. */
function validManifest(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>
}

/** Recursively write string files under a fixture root. */
function writeFixture(root: string, files: Record<string, string>): void {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(root, relativePath)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
}

/** Create one throw-away fixture root. */
function fixtureRoot(): string {
  workspace = mkdtempSync(join(tmpdir(), 'anysearch-package-check-'))
  return workspace
}

interface CliJson {
  ok: boolean
  problems: string[]
  warnings: string[]
  notes: string[]
}

/** Run the checker CLI against one fixture and parse its JSON report. */
function runCli(root: string, ...args: string[]): { status: number; report: CliJson } {
  const result = spawnSync(process.execPath, [SCRIPT, '--root', root, '--json', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  })
  const stdout = result.stdout ?? ''
  const report = JSON.parse(stdout) as CliJson
  return { status: result.status ?? -1, report }
}

describe('check-package validators: package manifest', () => {
  it('accepts the repository manifest', () => {
    expect(validatePackageManifest(validManifest())).toEqual([])
  })

  it('rejects peers that exclude the pinned DSH prerelease under npm SemVer', () => {
    const manifest = validManifest()
    const peers = manifest['peerDependencies'] as Record<string, string>
    peers['@deepseek-ai/dsh-web'] = '*'
    expect(validatePackageManifest(manifest).join('\n')).toContain('npm SemVer')
  })

  it('keeps the host schema implementation out of runtime dependencies', () => {
    const manifest = { ...validManifest(), dependencies: { '@deepseek-ai/schemastery': '~3.20.0' } }
    expect(validatePackageManifest(manifest).join('\n')).toContain('only be a peer')
  })

  it.each([
    [{ private: true }, 'private'],
    [{ publishConfig: { access: 'restricted' } }, 'publishConfig.access'],
    [{ version: 'latest' }, 'SemVer'],
  ] as const)('rejects an unlistable public npm manifest %j', (change, reason) => {
    expect(validatePackageManifest({ ...validManifest(), ...change }).join('\n')).toContain(reason)
  })

  it('requires both settings and locale exports for the published plugin', () => {
    const manifest = validManifest()
    const exports = manifest['exports'] as Record<string, unknown>
    delete exports['./settings']
    delete exports['./locale/*.json']
    const problems = validatePackageManifest(manifest).join('\n')
    expect(problems).toContain('./settings')
    expect(problems).toContain('./locale/*.json')
  })

  it('allows targeting only the pinned DSH but still checks the actual CLI', () => {
    const manifest = validManifest()
    const dsh = (manifest['devDependencies'] as Record<string, string>)['@deepseek-ai/dsh-web']
    expect(validatePackageManifest({ ...manifest, engines: { dsh } })).toEqual([])
    expect(dshEngineProblem(dsh, '0.2.2-rc.1')).toContain('0.2.2-rc.1')
  })

  it('rejects a legacy-only range even when the local CLI is also old', () => {
    expect(dshEngineProblem('>=0.2.2-rc.1 <0.3', '0.2.2-rc.1')).toContain('engines.dsh')
  })

  it.each(['', 'invalid', '>=0.2.2-rc.1 <0.3'])('rejects incompatible DSH range %j', (dsh) => {
    const manifest = { ...validManifest(), engines: { dsh } }
    expect(validatePackageManifest(manifest).join('\n')).toContain('engines.dsh')
  })

  it('rejects a missing client export, dsh.client metadata or files entry', () => {
    const missingExport = validManifest()
    const exportsRoot = missingExport['exports'] as Record<string, unknown>
    delete exportsRoot['./client']
    expect(validatePackageManifest(missingExport).join('\n')).toContain('exports["./client"]')

    const desktopOnly = validManifest()
    const dsh = desktopOnly['dsh'] as Record<string, Record<string, unknown>>
    dsh['client'] = { platform: 'desktop' }
    expect(validatePackageManifest(desktopOnly).join('\n')).toContain('dsh.client.platform')

    const missingFiles = validManifest()
    missingFiles['files'] = (missingFiles['files'] as string[]).filter((entry) => entry !== 'client.js')
    expect(validatePackageManifest(missingFiles).join('\n')).toContain('files must include "client.js"')
  })

  it('rejects a non-ESM or unversioned package', () => {
    const noVersion = validManifest()
    delete noVersion['version']
    expect(validatePackageManifest(noVersion).join('\n')).toContain('must declare a version')

    const commonjs = validManifest()
    commonjs['type'] = 'commonjs'
    expect(validatePackageManifest(commonjs).join('\n')).toContain('"type": "module"')
  })
})

describe('check-package validators: browser bundle', () => {
  it('accepts the valid bundle text and measures UTF-8 bytes', () => {
    const text = validClientText()
    expect(validateClientBundle({ text })).toEqual([])
    expect(clientBundleBytes(text)).toBe(Buffer.byteLength(text, 'utf8'))
    expect(clientBundleBytes('任何')).toBe(6)
  })

  it('rejects an oversized bundle against the 100 KB budget', () => {
    const text = validClientText()
    const problems = validateClientBundle({ text, bytes: CLIENT_BUNDLE_BUDGET + 1 })
    expect(problems.join('\n')).toContain(`budget is ${CLIENT_BUNDLE_BUDGET}`)
  })

  it('rejects a bundle missing a loader marker', () => {
    const text = validClientText().replace('settings.section', 'other.section')
    expect(validateClientBundle({ text }).join('\n')).toContain('missing required marker: settings.section')
  })

  it('rejects a bundle that is not a classic script', () => {
    const text = validClientText() + '\nconst broken = {'
    expect(validateClientBundle({ text }).join('\n')).toContain('does not parse as a classic script')
  })

  it('rejects key material in the bundle', () => {
    // Build the vendor-shaped marker by concatenation so the repository secret
    // scanner does not flag this test file itself.
    const text = validClientText() + '\n// ' + 'as_' + 'sk_live1234567890'
    expect(validateClientBundle({ text }).join('\n')).toContain('must not carry API key material')
  })
})

describe('check-package validators: client.js freshness', () => {
  it('accepts a bundle that is at least as new as every input', () => {
    expect(
      validateClientFreshness({
        clientMtimeMs: 2_000,
        inputs: [
          { path: 'src/client/page.ts', mtimeMs: 1_000 },
          { path: 'lib/client/page.js', mtimeMs: 1_500 },
        ],
      }),
    ).toEqual([])
  })

  it('reports the newest stale input instead of shipping an old page', () => {
    const problems = validateClientFreshness({
      clientMtimeMs: 1_000,
      inputs: [
        { path: 'src/client/page.ts', mtimeMs: 3_000 },
        { path: 'lib/client/page.js', mtimeMs: 2_000 },
      ],
    })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('client.js is stale')
    expect(problems[0]).toContain('src/client/page.ts')
    expect(problems[0]).toContain('pnpm build:client')
  })
})

describe('check-package CLI: negative fixtures must fail', () => {
  it('blocks a market package with missing or empty native builds for other hosts', () => {
    const root = fixtureRoot()
    writeFixture(root, {
      'package.json': JSON.stringify(validManifest()),
      'native/darwin-arm64/anysearch_core.node': '',
    })
    const { status, report } = runCli(root, '--market')
    expect(status).toBe(1)
    for (const target of ['linux-x64', 'win32-x64', 'darwin-x64', 'darwin-arm64']) {
      expect(report.problems.join('\n')).toContain(`native/${target}/anysearch_core.node`)
    }
  })

  it('fails when client.js is missing', () => {
    const root = fixtureRoot()
    writeFixture(root, { 'package.json': JSON.stringify(validManifest()) })
    const { status, report } = runCli(root)
    expect(status).toBe(1)
    expect(report.ok).toBe(false)
    expect(report.problems.join('\n')).toContain('missing required artifact: client.js')
  })

  it('fails when client.js exceeds the budget', () => {
    const root = fixtureRoot()
    writeFixture(root, {
      'package.json': JSON.stringify(validManifest()),
      'client.js': `${validClientText()}\n/* ${'x'.repeat(CLIENT_BUNDLE_BUDGET)} */`,
    })
    const { status, report } = runCli(root)
    expect(status).toBe(1)
    expect(report.problems.join('\n')).toContain(`budget is ${CLIENT_BUNDLE_BUDGET}`)
  })

  it('fails when client.js is older than its sources', () => {
    const root = fixtureRoot()
    const clientPath = join(root, 'client.js')
    writeFixture(root, {
      'package.json': JSON.stringify(validManifest()),
      'client.js': validClientText(),
      'src/endpoint-rules.ts': '// newer source\n',
    })
    const past = new Date(Date.now() - 60_000)
    utimesSync(clientPath, past, past)
    const { status, report } = runCli(root)
    expect(status).toBe(1)
    expect(report.problems.join('\n')).toContain('client.js is stale')
  })

  it('fails when client.js misses a required marker', () => {
    const root = fixtureRoot()
    writeFixture(root, {
      'package.json': JSON.stringify(validManifest()),
      'client.js': validClientText().replace("'settings.section'", "'other.section'"),
    })
    const { status, report } = runCli(root)
    expect(status).toBe(1)
    expect(report.problems.join('\n')).toContain('missing required marker')
  })

  it('fails when package.json cannot be read', () => {
    const root = fixtureRoot()
    writeFixture(root, { 'package.json': '{not json' })
    const { status, report } = runCli(root)
    expect(status).toBe(1)
    expect(report.ok).toBe(false)
    expect(report.problems.join('\n')).toContain('package.json is missing or invalid')
  })
})
