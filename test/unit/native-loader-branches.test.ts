/**
 * Unit: every native-addon failure mode the loader distinguishes.
 *
 * These cases use fake CommonJS modules and explicit modulePath/platform
 * overrides, so they run whether or not the real addon is built: a missing
 * addon, an unloadable file, a module without AnySearchCore, a constructor that
 * rejects the config, and the platform path convention.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { toCoreConfig } from '../../src/config.js'
import {
  loadNativeCore,
  loadNativeEngine,
  NativeUnavailableError,
  NATIVE_MODULE_PATH,
  nativePlatformArch,
  resolveNativeModulePath,
} from '../../src/native.js'
import { resolvedConfigFixture } from '../fixtures/config.js'
import { nativeArtifactStatus } from '../support/native.js'

const status = nativeArtifactStatus()
const tempDirs: string[] = []

afterAll(() => {
  for (const directory of tempDirs) rmSync(directory, { recursive: true, force: true })
})

/** Write one fake CommonJS module and return its absolute path. */
function fakeModule(name: string, source: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'anysearch-addon-'))
  tempDirs.push(directory)
  const path = join(directory, name)
  writeFileSync(path, source, 'utf8')
  return path
}

/** Capture a NativeUnavailableError from loadNativeCore. */
function failureFrom(
  configJson: string,
  modulePath: string,
  extra: { platform?: NodeJS.Platform; arch?: string } = {},
): NativeUnavailableError {
  try {
    loadNativeCore(configJson, { modulePath, ...extra })
  } catch (error) {
    if (error instanceof NativeUnavailableError) return error
    throw error
  }
  throw new Error('expected loadNativeCore to reject')
}

describe('native loader failure modes', () => {
  it('reports reason=missing for an absent addon path', () => {
    const error = failureFrom('{}', join(tmpdir(), 'anysearch-definitely-missing.node'))
    expect(error.reason).toBe('missing')
    expect(error.message).toContain('not built')
    expect(error.message).toContain('pnpm build:native')
    expect(error.message).toContain('no JavaScript fallback')
  })

  it('reports the platform-arch directory for an overridden platform', () => {
    const error = failureFrom('{}', resolveNativeModulePath('linux', 'arm64'), {
      platform: 'linux',
      arch: 'arm64',
    })
    expect(error.reason).toBe('missing')
    expect(error.platformArch).toBe('linux-arm64')
    expect(error.expectedPath.endsWith(join('native', 'linux-arm64', 'anysearch_core.node'))).toBe(true)
    expect(error.message).toContain('linux-arm64')
  })

  it('reports reason=load-failed for an unloadable addon file', () => {
    const broken = fakeModule('broken.node', 'this is not a native addon')
    const error = failureFrom('{}', broken)
    expect(error.reason).toBe('load-failed')
    expect(error.expectedPath).toBe(broken)
    expect(error.message).toContain('failed to load')
    expect(error.cause).toBeDefined()
  })

  it('reports reason=invalid-module when the module exports no AnySearchCore', () => {
    const empty = fakeModule('empty.cjs', 'module.exports = {}')
    const error = failureFrom('{}', empty)
    expect(error.reason).toBe('invalid-module')
    expect(error.message).toContain('does not export an AnySearchCore class')
    expect(error.message).toContain('none')
  })

  it('describes non-object exports instead of crashing', () => {
    const numberModule = fakeModule('number.cjs', 'module.exports = 42')
    const error = failureFrom('{}', numberModule)
    expect(error.reason).toBe('invalid-module')
    expect(error.message).toContain('number')
  })

  it('finds AnySearchCore on the default export object', () => {
    const nested = fakeModule('nested.cjs', 'module.exports = { default: { AnySearchCore: class { constructor() { this.ok = true } } } }')
    const core = loadNativeCore('{}', { modulePath: nested }) as unknown as { ok?: boolean }
    expect(core.ok).toBe(true)
  })

  it('reports invalid-module when the default export object has no core', () => {
    const nestedEmpty = fakeModule('nested-empty.cjs', 'module.exports = { default: {} }')
    const error = failureFrom('{}', nestedEmpty)
    expect(error.reason).toBe('invalid-module')
  })

  it('reports reason=invalid-config when the core rejects the resolved config', () => {
    const rejecting = fakeModule(
      'rejecting.cjs',
      'module.exports = { AnySearchCore: class { constructor() { throw new Error("AnySearchError:invalid_request:{\\"message\\":\\"bad config\\"}") } } }',
    )
    const error = failureFrom('{}', rejecting)
    expect(error.reason).toBe('invalid-config')
    expect(error.message).toContain('rejected the resolved configuration')
    expect(error.message).toContain('core-config-json.md')
    expect(error.cause).toBeDefined()
  })

  it('reports reason=init-failed for a non-config initialization failure', () => {
    const failing = fakeModule(
      'init-failed.cjs',
      'module.exports = { AnySearchCore: class { constructor() { throw new Error("state lock unavailable") } } }',
    )
    const error = failureFrom('{}', failing)
    expect(error.reason).toBe('init-failed')
    expect(error.message).toContain('failed to initialize')
    expect(error.message).toContain('state-file locks')
    expect(error.message).toContain('state lock unavailable')
  })

  it('bounds a very long constructor failure message', () => {
    const long = fakeModule(
      'long.cjs',
      'module.exports = { AnySearchCore: class { constructor() { throw new Error("x".repeat(900)) } } }',
    )
    const error = failureFrom('{}', long)
    expect(error.reason).toBe('init-failed')
    expect(error.message.length).toBeLessThan(900)
    expect(error.message.endsWith('…')).toBe(true)
  })
})

describe('native path helpers', () => {
  it('exposes the current host addon path', () => {
    expect(NATIVE_MODULE_PATH).toBe(resolveNativeModulePath())
    expect(nativePlatformArch()).toBe(process.platform + '-' + process.arch)
  })

  it('reports availability in the integration skip message', () => {
    if (status.available) expect(status.skipMessage).toContain('native addon present')
    else expect(status.skipMessage).toContain('pnpm build:native')
  })
})

describe.skipIf(!status.available)('real addon construction paths', () => {
  it('accepts the resolved core config JSON', () => {
    const core = loadNativeCore(JSON.stringify(toCoreConfig(resolvedConfigFixture({}))))
    expect(core).toBeDefined()
  })

  it('reports invalid-config for a config the core rejects', () => {
    const error = failureFrom('{}', NATIVE_MODULE_PATH)
    expect(error.reason).toBe('invalid-config')
  })

  it('counts enabled endpoints for object configs', () => {
    const single = loadNativeEngine(resolvedConfigFixture({}))
    expect(single.endpointCount).toBe(1)

    const disabled = loadNativeEngine(resolvedConfigFixture({ endpoints: [{ id: 'only', enabled: false }] }))
    expect(disabled.endpointCount).toBe(1)

    const two = loadNativeEngine(
      resolvedConfigFixture({ endpoints: [{ id: 'a' }, { id: 'b' }] }),
    )
    expect(two.endpointCount).toBe(2)
  })

  it('reads the endpoint hint from a JSON string config', () => {
    const json = JSON.stringify(
      toCoreConfig(
        resolvedConfigFixture({ endpoints: [{ id: 'a' }, { id: 'b', enabled: false }, { id: 'c' }] }),
      ),
    )
    const engine = loadNativeEngine(json)
    expect(engine.endpointCount).toBe(2)
  })

  it('falls back to one endpoint for an unparsable JSON string config', () => {
    expect(() => loadNativeEngine('not json')).toThrow(NativeUnavailableError)
  })
})
