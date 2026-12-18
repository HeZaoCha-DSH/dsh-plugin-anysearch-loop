#!/usr/bin/env node
/** Verify the npm install target selected by the matching DSH market parser. */
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { basename, dirname, resolve } from 'node:path'
import { promisify } from 'node:util'
import manifest from '../package.json' with { type: 'json' }
import { dshEngineProblem } from './check-package.mjs'

const [archive, target, publishedIndex] = process.argv.slice(2)
assert.equal(target, `${process.platform}-${process.arch}`, 'unexpected runner architecture')
assert(archive?.endsWith('.tgz') && statSync(archive).size <= 64 * 1024 ** 2, 'expected a bounded release archive')
const { parseMarketIndex, marketInstallTarget } = createRequire(resolve(process.env.DSH_BIN))('@deepseek-ai/dsh-plugin-market-index')
const { name, version } = manifest
const bytes = readFileSync(archive)
const sha256 = createHash('sha256').update(bytes).digest('hex')
if (process.env.EXPECTED_SHA256 !== undefined) assert.equal(sha256, process.env.EXPECTED_SHA256, 'different candidate archive')
const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
const npm = 'https://registry.npmjs.org/'
let downloads = 0

function entry(file) {
  // Git Bash's GNU tar treats a drive letter followed by a colon as a remote host.
  return JSON.parse(execFileSync('tar', ['-xOf', './' + basename(archive), 'package/' + file], {
    cwd: dirname(resolve(archive)),
    encoding: 'utf8', timeout: 15_000, maxBuffer: 256 * 1024, windowsHide: true,
  }))
}

const pkg = entry('package.json')
assert(pkg.name === name && pkg.version === version && !pkg.private && pkg.dsh?.bundle?.patch === './cordis.patch.yml')
assert.equal(pkg.engines.dsh, manifest.engines.dsh)
const en = entry('locale/en.json').meta
const zh = entry('locale/zh.json').meta
const published = new Date(Date.now() - 60_000)
let registry = npm

// Serve only the prebuilt candidate. DSH supplies its host packages.
const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
  res.setHeader('Connection', 'close')
  if (req.method !== 'GET') return res.writeHead(405).end()
  let path
  try {
    path = decodeURIComponent(req.url.slice(1))
  } catch {
    return res.writeHead(400).end()
  }
  if (path === name) {
    const dist = { tarball: registry + 'candidate.tgz', integrity }
    res.setHeader('Content-Type', 'application/json')
    return res.end(JSON.stringify({
      name, 'dist-tags': { latest: version }, time: { [version]: published, modified: published },
      versions: { [version]: { ...pkg, dist } },
    }))
  }
  if (path === 'candidate.tgz') {
    downloads++
    return res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length }).end(bytes)
  }
  res.writeHead(404).end()
})
server.maxConnections = 10

try {
  let index
  if (publishedIndex) {
    const file = statSync(publishedIndex)
    assert(file.isFile() && file.size <= 128 * 1024 ** 2, 'oversized market index')
    index = JSON.parse(readFileSync(publishedIndex, 'utf8'))
  } else {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    registry = 'http://127.0.0.1:' + server.address().port + '/'
    index = {
      format: 1, title: { en: 'Candidate' }, plugins: [{
        name, title: { en: en.title, zh: zh.title }, description: { en: en.description, zh: zh.description },
        versions: [{ version, publishTimestamp: Math.floor(published.getTime() / 1000), engines: { dsh: pkg.engines.dsh }, source: { type: 'npm', registry } }],
      }],
    }
  }

  const plugin = parseMarketIndex(index, registry + 'index.json').plugins.find((item) => item.name === name)
  const release = plugin?.versions.find((item) => item.version === version)
  assert(release?.source.type === 'npm' && release.engines?.dsh === pkg.engines.dsh, 'missing or incompatible market version')
  assert.equal(dshEngineProblem(release.engines.dsh), undefined)
  const install = marketInstallTarget(name, release)
  assert(install.spec === name + '@' + version && (install.registry ?? npm) === registry, 'unexpected npm installation target')
  const args = ['scripts/test-e2e-profile.mjs', '--strict', '--tarball', resolve(archive), '--market', JSON.stringify(install)]
  try {
    const { stdout } = await promisify(execFile)(process.execPath, args, { timeout: 360_000, windowsHide: true })
    process.stdout.write(stdout)
  } catch (error) {
    process.stderr.write(error.stdout ?? '')
    throw new Error('strict DSH market installation failed')
  }
  if (!publishedIndex) assert(downloads > 0, 'DSH did not download the staged archive')
  console.log('DSH market', publishedIndex ? 'npm' : 'loopback', install.spec, target, 'sha256', sha256)
} finally {
  server.close()
  server.closeAllConnections()
}
