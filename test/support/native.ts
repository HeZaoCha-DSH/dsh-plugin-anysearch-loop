/**
 * Native addon availability detection for integration tests.
 *
 * Integration suites skip (with the expected path in the skip name) until the
 * platform addon was produced by pnpm build:native.
 *
 * @module test/support/native
 */

import { existsSync } from 'node:fs'
import { NATIVE_MODULE_PATH, nativePlatformArch } from '../../src/native.js'

/** One native-artifact probe result. */
export interface NativeArtifactStatus {
  /** True when the addon file exists for this host. */
  readonly available: boolean
  /** Absolute path the loader expects. */
  readonly path: string
  /** Platform-arch directory name, for example win32-x64. */
  readonly platformArch: string
  /** Human-readable skip reason shown in the skipped test name. */
  readonly skipMessage: string
}

/** Probe the platform addon without loading it. */
export function nativeArtifactStatus(): NativeArtifactStatus {
  const available = existsSync(NATIVE_MODULE_PATH)
  const platformArch = nativePlatformArch()
  const skipMessage = available
    ? 'native addon present: ' + NATIVE_MODULE_PATH
    : 'SKIPPED: native addon not built for ' +
      platformArch +
      ' (expected ' +
      NATIVE_MODULE_PATH +
      '); run pnpm build:native to enable this integration suite'
  return { available, path: NATIVE_MODULE_PATH, platformArch, skipMessage }
}

/** Short skip reason for describe.skipIf conditions. */
export function nativeSkipReason(): string | undefined {
  const status = nativeArtifactStatus()
  return status.available ? undefined : status.skipMessage
}
