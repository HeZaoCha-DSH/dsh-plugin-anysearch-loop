/**
 * Unit: native addon path resolution and actionable load failures.
 *
 * The loader must never silently degrade: a missing, unloadable, or malformed
 * addon raises NativeUnavailableError carrying the expected path and reason, so
 * the integration suites can skip and operators know what to build.
 *
 * When the addon is present the negative cases are skipped (they assert the
 * absence path), and the real config-rejection path stays covered by the
 * integration suite.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  loadNativeCore,
  loadNativeEngine,
  NativeUnavailableError,
  nativePlatformArch,
  NATIVE_MODULE_PATH,
  resolveNativeModulePath,
} from '../../src/native.js'
import { resolvedConfigFixture } from '../fixtures/config.js'
import { nativeArtifactStatus } from '../support/native.js'

const status = nativeArtifactStatus()
const tempDirs: string[] = []

afterAll(() => {
  for (const directory of tempDirs) rmSync(directory, { recursive: true, force: true })
})

/** Create a throw-away directory with one file. */
function tempFile(name: string, content: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'anysearch-native-'))
  tempDirs.push(directory)
  const path = join(directory, name)
  writeFileSync(path, content, 'utf8')
  return path
}

describe('native path resolution', () => {
  it('derives the platform-arch directory name', () => {
    expect(nativePlatformArch('win32', 'x64')).toBe('win32-x64')
    expect(nativePlatformArch('linux', 'arm64')).toBe('linux-arm64')
    expect(nativePlatformArch('darwin', 'x64')).toBe('darwin-x64')
  })

  it('resolves native/<platform>-<arch>/anysearch_core.node', () => {
    const path = resolveNativeModulePath('win32', 'x64')
    expect(path.endsWith(join('native', 'win32-x64', 'anysearch_core.node'))).toBe(true)
    expect(path.includes(sep + 'native' + sep)).toBe(true)
  })

  it('exposes the current host path as NATIVE_MODULE_PATH', () => {
    expect(NATIVE_MODULE_PATH).toBe(resolveNativeModulePath())
    expect(NATIVE_MODULE_PATH.endsWith(join(nativePlatformArch(), 'anysearch_core.node'))).toBe(true)
  })

  it('reports a skip message that names the expected artifact', () => {
    if (status.available) {
      expect(status.skipMessage).toContain('native addon present')
    } else {
      expect(status.skipMessage).toContain(status.path)
      expect(status.skipMessage).toContain('pnpm build:native')
    }
  })
})

describe.skipIf(status.available)('native load failures (addon absent)', () => {
  it('raises NativeUnavailableError with reason=missing for the default path', () => {
    try {
      loadNativeCore('{}')
      throw new Error('expected the loader to reject the missing addon')
    } catch (error) {
      expect(error).toBeInstanceOf(NativeUnavailableError)
      const typed = error as NativeUnavailableError
      expect(typed.reason).toBe('missing')
      expect(typed.expectedPath).toBe(NATIVE_MODULE_PATH)
      expect(typed.platformArch).toBe(nativePlatformArch())
      expect(typed.message).toContain('not built')
      expect(typed.message).toContain(NATIVE_MODULE_PATH)
    }
  })

  it('raises NativeUnavailableError from loadNativeEngine too', () => {
    expect(() => loadNativeEngine(resolvedConfigFixture({}))).toThrow(NativeUnavailableError)
    expect(() => loadNativeEngine(resolvedConfigFixture({}), { 'endpoint-1': 'key' })).toThrow(
      NativeUnavailableError,
    )
  })

  it('honours an explicit modulePath override in the failure detail', () => {
    const explicitPath = join(tmpdir(), 'definitely-missing-anysearch.node')
    try {
      loadNativeCore('{}', { modulePath: explicitPath })
      throw new Error('expected the loader to reject the missing addon')
    } catch (error) {
      const typed = error as NativeUnavailableError
      expect(typed).toBeInstanceOf(NativeUnavailableError)
      expect(typed.reason).toBe('missing')
      expect(typed.expectedPath).toBe(explicitPath)
    }
  })

  it('maps an unloadable addon to reason=load-failed', () => {
    const broken = tempFile('broken.node', 'this is not a native addon')
    try {
      loadNativeCore('{}', { modulePath: broken })
      throw new Error('expected the loader to reject the broken addon')
    } catch (error) {
      expect(error).toBeInstanceOf(NativeUnavailableError)
      const typed = error as NativeUnavailableError
      expect(['load-failed', 'invalid-module']).toContain(typed.reason)
      expect(typed.expectedPath).toBe(broken)
    }
  })
})
