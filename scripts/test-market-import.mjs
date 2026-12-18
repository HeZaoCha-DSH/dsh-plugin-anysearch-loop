/** Load both installed entry points through the pinned DSH runtime, not through the build checkout. */
import { join, resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
const dir = process.argv[2]
const ns = resolve(dirname(process.env.DSH_BIN), '..', '@deepseek-ai')
const boot = await import(pathToFileURL(join(ns, 'dsh-app-boot/lib/index.js')).href)
const { Context } = await import(pathToFileURL(join(ns, 'cordis/lib/index.js')).href)
const installAnchor = join(ns, 'dsh/package.json')
const profile = boot.loadProfileDirectory('dsh', dir, installAnchor, { userLayer: false })
assert.equal(profile.skippedBundles.length, 0)
const resolution = await boot.createRuntimeResolution({ installAnchor, profile, home: process.env.DSH_HOME })
const context = new Context()
try {
  new boot.PluginPackages(context, { resolution })
  const lib = join(dir, 'node_modules', '@harnessagent', 'anysearch-loop', 'lib')
  const plugin = await import(pathToFileURL(join(lib, 'index.js')).href)
  const settings = await import(pathToFileURL(join(lib, 'settings.js')).href)
  assert.equal(typeof plugin.apply, 'function')
  assert(settings.default)
} finally {
  await context.fiber.dispose()
}
