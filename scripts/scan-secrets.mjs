#!/usr/bin/env node
/**
 * Secret scanner for the anysearch-loop repository.
 *
 * Scans text files for credential-shaped strings (provider API keys, private
 * keys, bearer tokens, credential assignments) and exits non-zero when a
 * non-placeholder match is found. Findings are printed REDACTED: only the first
 * few characters and the length are shown, so the scanner can never become the
 * leak it is looking for.
 *
 * Placeholder-aware: values containing mock/test/example/dummy/fake/placeholder
 * markers (or the repository's explicit 'must_never_surface' fixtures) are
 * allowed. Add more with --allow <substring>.
 *
 * Usage:
 *   node scripts/scan-secrets.mjs [--root <dir>] [--json] [--quiet]
 *                                 [--allow <substring>]... [--list-patterns]
 *
 * Exit codes: 0 clean, 1 findings, 2 scanner error.
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.pnpm-store',
  '.git',
  'target',
  'lib',
  'native',
  'coverage',
  '.tmp',
  '.worktrees',
  'test-output',
  '.ci-reports',
  '.vscode',
  '.idea',
])

const EXCLUDED_FILES = new Set(['pnpm-lock.yaml', 'Cargo.lock'])

const TEXT_EXTENSIONS = new Set([
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.yml',
  '.yaml',
  '.md',
  '.toml',
  '.rs',
  '.txt',
  '.patch',
  '.html',
  '.css',
])

const MAX_FILE_BYTES = 2 * 1024 * 1024

/** Credential-shaped patterns. */
const PATTERNS = [
  { name: 'anysearch-api-key', pattern: /\bas_sk_[A-Za-z0-9_-]{12,}/gu },
  { name: 'openai-style-key', pattern: /\bsk-[A-Za-z0-9_-]{20,}/gu },
  { name: 'aws-access-key-id', pattern: /\bAKIA[0-9A-Z]{16}\b/gu },
  { name: 'private-key-block', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/gu },
  { name: 'bearer-token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/gu },
  { name: 'slack-token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/gu },
  { name: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/gu },
  {
    name: 'credential-assignment',
    pattern: /\b(?:api[_-]?key|apikey|password|passwd|secret|client_secret|access_token)\b\s*[=:]\s*["']([^"'\s]{12,})["']/giu,
    captureGroup: 1,
  },
]

/** Placeholder markers that make a match obviously fake. */
const PLACEHOLDER_MARKERS = [
  'mock',
  'test',
  'example',
  'dummy',
  'fake',
  'placeholder',
  'must_never_surface',
  'redacted',
  'your_',
  'your-',
  'xxxxxxxx',
  'changeme',
  'not-a-real',
  'sample',
  '<',
  '$',
  '{',
]

/** Parse CLI arguments. */
function parseArguments(argv) {
  const options = { root: process.cwd(), json: false, quiet: false, allow: [], listPatterns: false }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--root') {
      options.root = resolve(requireValue(argv, (index += 1), '--root'))
    } else if (argument === '--json') {
      options.json = true
    } else if (argument === '--quiet') {
      options.quiet = true
    } else if (argument === '--allow') {
      options.allow.push(requireValue(argv, (index += 1), '--allow'))
    } else if (argument === '--list-patterns') {
      options.listPatterns = true
    } else if (argument === '--help' || argument === '-h') {
      process.stdout.write(
        'usage: scan-secrets.mjs [--root <dir>] [--json] [--quiet] [--allow <substring>] [--list-patterns]\n',
      )
      process.exit(0)
    } else {
      throw new Error('unknown argument: ' + argument)
    }
  }
  return options
}

function requireValue(argv, index, flag) {
  const value = argv[index]
  if (value === undefined) throw new Error(flag + ' requires a value')
  return value
}

/** Whether a matched value is an accepted placeholder. */
function isPlaceholder(value, extraAllows) {
  const lowered = value.toLowerCase()
  for (const marker of PLACEHOLDER_MARKERS) {
    if (lowered.includes(marker)) return true
  }
  for (const allowed of extraAllows) {
    if (allowed.length > 0 && value.includes(allowed)) return true
  }
  // A value that is entirely punctuation or a single repeated character is not a secret.
  if (/^([^\p{L}\p{N}])\1*$/u.test(value)) return true
  if (/^(.)\1{7,}$/u.test(value)) return true
  return false
}

/** Render a redacted description of a matched secret. */
function redact(value) {
  const head = value.slice(0, 4)
  return head + '… (len ' + String(value.length) + ')'
}

/** Recursively collect scannable files. */
async function collectFiles(root) {
  const files = []
  async function walk(directory) {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue
        await walk(fullPath)
        continue
      }
      if (!entry.isFile()) continue
      if (EXCLUDED_FILES.has(entry.name)) continue
      if (!TEXT_EXTENSIONS.has(extensionOf(entry.name))) continue
      try {
        const info = await stat(fullPath)
        if (info.size > MAX_FILE_BYTES) continue
      } catch {
        continue
      }
      files.push(fullPath)
    }
  }
  await walk(root)
  return files
}

function extensionOf(name) {
  const index = name.lastIndexOf('.')
  return index < 0 ? '' : name.slice(index).toLowerCase()
}

/** Scan one file for every pattern. */
async function scanFile(fullPath, options) {
  let text
  try {
    text = await readFile(fullPath, 'utf8')
  } catch {
    return []
  }
  const findings = []
  const lines = text.split('\n')
  for (const entry of PATTERNS) {
    entry.pattern.lastIndex = 0
    for (const match of text.matchAll(entry.pattern)) {
      const value = entry.captureGroup === undefined ? match[0] : match[entry.captureGroup]
      if (value === undefined || value.length === 0) continue
      if (isPlaceholder(value, options.allow)) continue
      const offset = match.index ?? 0
      const line = lineNumberAt(text, offset)
      findings.push({
        pattern: entry.name,
        file: fullPath,
        line,
        preview: redact(value),
        linePreview: safeLinePreview(lines[line - 1] ?? '', value),
      })
    }
  }
  return findings
}

/** 1-based line number of a character offset. */
function lineNumberAt(text, offset) {
  let line = 1
  for (let index = 0; index < offset; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1
  }
  return line
}

/** Bounded line preview with the matched value redacted. */
function safeLinePreview(line, value) {
  const trimmed = line.trim().slice(0, 200)
  return trimmed.split(value).join('[REDACTED]')
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  if (options.listPatterns) {
    process.stdout.write(PATTERNS.map((entry) => entry.name).join('\n') + '\n')
    return
  }
  const files = await collectFiles(options.root)
  const findings = []
  for (const file of files) {
    const hits = await scanFile(file, options)
    for (const hit of hits) findings.push(hit)
  }

  const relativeFindings = findings.map((finding) => ({
    ...finding,
    file: relative(options.root, finding.file).replaceAll('\\', '/'),
  }))

  if (options.json) {
    process.stdout.write(
      JSON.stringify(
        {
          root: options.root,
          scannedFiles: files.length,
          patterns: PATTERNS.length,
          findings: relativeFindings,
        },
        null,
        2,
      ) + '\n',
    )
  } else if (!options.quiet) {
    process.stdout.write('scan-secrets: scanned ' + String(files.length) + ' file(s) for ' + String(PATTERNS.length) + ' pattern(s)\n')
    for (const finding of relativeFindings) {
      process.stdout.write(
        '  ' +
          finding.file +
          ':' +
          String(finding.line) +
          '  ' +
          finding.pattern +
          '  ' +
          finding.preview +
          '\n    ' +
          finding.linePreview +
          '\n',
      )
    }
    process.stdout.write(
      relativeFindings.length === 0
        ? 'scan-secrets: no credential-shaped strings found\n'
        : 'scan-secrets: ' + String(relativeFindings.length) + ' potential secret(s) found\n',
    )
  }

  process.exitCode = findings.length === 0 ? 0 : 1
}

await main().catch((error) => {
  process.stderr.write('scan-secrets: ' + (error instanceof Error ? error.message : String(error)) + '\n')
  process.exit(2)
})
