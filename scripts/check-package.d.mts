/** Type declarations for scripts/check-package.mjs (Node ESM, no build step). */

export const CLIENT_BUNDLE_BUDGET: number
export const CLIENT_BUNDLE_MARKERS: readonly string[]

export function clientBundleBytes(text: string): number

export function dshEngineProblem(range: unknown, runtimeVersion?: string): string | undefined

export function validatePackageManifest(pkg: Record<string, any>): string[]

export function validateClientBundle(input: {
  text: string
  bytes?: number
  maxBytes?: number
}): string[]

export function validateClientFreshness(input: {
  clientMtimeMs: number
  inputs: ReadonlyArray<{ path: string; mtimeMs: number }>
}): string[]

export function collectClientInputs(
  mtime: (path: string) => number | undefined,
): Array<{ path: string; mtimeMs: number }>

export function main(): number
