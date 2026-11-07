/**
 * Model-facing quota/health report for the AnySearch endpoint pool.
 *
 * AnySearch does not expose account usage; daily remaining is a local estimate
 * and HTTP 402 is the only authoritative exhaustion signal. The renderer states
 * this limitation verbatim and never claims exact account usage.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  ANYSEARCH_ERROR_CODES,
  type AccountQuota,
  type EndpointQuota,
  type Engine,
  type ProbeResult,
  type QuotaSnapshot,
} from '../engine.js'
import { ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS } from '../limits.js'
import { toolEngineContext } from './shared.js'

/** Stable model-facing name for quota and endpoint health reporting. */
export const ANYSEARCH_QUOTA_TOOL_NAME = 'anysearch_quota'

/** Final render note required by the tool-surface contract. */
export const QUOTA_ESTIMATE_NOTE =
  'AnySearch does not expose account usage; this is local metering. HTTP 402 is authoritative exhaustion.'

/** Renderer-only primary confidence of one snapshot. */
export type QuotaConfidence = 'estimated' | 'authoritative' | 'mixed'

/**
 * Primary confidence for the first render line.
 *
 * `authoritative` requires *every* reported account to be 402-authoritative;
 * a mix of authoritative exhaustion and local estimates is rendered as `mixed`
 * so the first line can never overstate the daily number.
 */
export function quotaConfidence(snapshot: QuotaSnapshot): QuotaConfidence {
  if (snapshot.accounts.length === 0) return 'estimated'
  const authoritative = snapshot.accounts.filter((account) => account.confidence === 'authoritative').length
  if (authoritative === 0) return 'estimated'
  return authoritative === snapshot.accounts.length ? 'authoritative' : 'mixed'
}

const accountSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    account: { type: 'string', required: true },
    limit: { type: 'integer', required: true },
    used: { type: 'integer', required: true },
    estimatedRemaining: { type: 'integer', required: true },
    confidence: { type: 'string', enum: ['estimated', 'authoritative'], required: true },
    exhausted: { type: 'boolean', required: true },
    exhaustedAt: { type: 'string' },
    last402At: { type: 'string' },
    resetAt: { type: 'string', required: true },
  },
} as const

const rateLimitSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: { type: 'integer', required: true },
    remaining: { type: 'integer', required: true },
    resetAt: { type: 'string', required: true },
  },
} as const

const endpointSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    host: { type: 'string', required: true },
    account: { type: 'string', required: true },
    auth: { type: 'string', enum: ['anonymous', 'credential', 'unavailable'], required: true },
    enabled: { type: 'boolean', required: true },
    priority: { type: 'integer', required: true },
    health: {
      type: 'string',
      enum: ['healthy', 'cooldown', 'circuit-open', 'auth-failed', 'exhausted'],
      required: true,
    },
    cooldownUntil: { type: 'string' },
    consecutiveFailures: { type: 'integer', required: true },
    lastSuccessAt: { type: 'string' },
    lastErrorKind: { type: 'string', enum: ANYSEARCH_ERROR_CODES },
    lastErrorAt: { type: 'string' },
    latencyEwmaMs: { type: 'number' },
    rateLimit: rateLimitSchema,
  },
} as const

const probeSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    endpointId: { type: 'string', required: true },
    recovered: { type: 'boolean', required: true },
    errorCode: { type: 'string', enum: ANYSEARCH_ERROR_CODES },
    message: { type: 'string', required: true },
    consumedQuota: { type: 'boolean', required: true },
  },
} as const

const quotaOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    generatedAt: { type: 'string', required: true },
    day: { type: 'string', required: true },
    resetAt: { type: 'string', required: true },
    accounts: { type: 'array', required: true, items: accountSchema },
    endpoints: { type: 'array', required: true, items: endpointSchema },
    summary: {
      type: 'object',
      required: true,
      additionalProperties: false,
      properties: {
        accounts: { type: 'integer', required: true },
        endpoints: { type: 'integer', required: true },
        totalLimit: { type: 'integer', required: true },
        totalUsed: { type: 'integer', required: true },
        totalEstimatedRemaining: { type: 'integer', required: true },
        exhaustedAccounts: { type: 'integer', required: true },
        healthyEndpoints: { type: 'integer', required: true },
      },
    },
    probe: { type: 'array', items: probeSchema },
    warnings: { type: 'array', items: { type: 'string' } },
    stateMode: { type: 'string', enum: ['file', 'memory'] },
  },
} as const

/**
 * Render a quota snapshot for the model.
 *
 * Formatting rules (docs/contracts/tool-surface.md):
 * 1. First line states `estimated` or `authoritative` and the UTC reset time.
 * 2. Per account: used/limit, estimated remaining, confidence.
 * 3. Per endpoint: health, QPS remaining, cooldown, last error code.
 * 4. A final honest note about local metering and 402 authority.
 *
 * Never prints keys, query text, response bodies, or full URLs; endpoint host only.
 *
 * @param snapshot - canonical snapshot from the engine.
 * @returns model-facing text.
 */
export function formatQuotaSnapshot(snapshot: QuotaSnapshot): string {
  const lines: string[] = []
  const confidence = quotaConfidence(snapshot)
  const firstLine =
    confidence === 'authoritative'
      ? `AnySearch quota: authoritative exhaustion (HTTP 402, not account usage); UTC reset at ${snapshot.resetAt}.`
      : confidence === 'mixed'
        ? `AnySearch quota: mixed confidence (some accounts are authoritative via HTTP 402 exhaustion, the rest are local estimates); UTC reset at ${snapshot.resetAt}.`
        : `AnySearch quota: estimated (local metering); UTC reset at ${snapshot.resetAt}.`
  lines.push(firstLine)
  lines.push(`Generated at ${snapshot.generatedAt} for UTC day ${snapshot.day}.`)
  if (snapshot.stateMode === 'memory') {
    lines.push(
      'Storage: memory (degraded) - the state-file lock was unavailable or persistence is disabled, so the local daily count is not persisted and can reset; the estimate may overstate the remaining quota.',
    )
  }

  if (snapshot.accounts.length === 0) {
    lines.push('No account quota state is available.')
  } else {
    lines.push('Accounts:')
    for (const account of snapshot.accounts) lines.push(formatAccount(account))
  }

  lines.push('Endpoints:')
  if (snapshot.endpoints.length === 0) lines.push('- none configured')
  for (const endpoint of snapshot.endpoints) lines.push(formatEndpoint(endpoint))

  lines.push(
    `Summary: ${snapshot.summary.accounts} account(s), ${snapshot.summary.endpoints} endpoint(s), ` +
      `${snapshot.summary.totalUsed}/${snapshot.summary.totalLimit} used, ` +
      `${snapshot.summary.totalEstimatedRemaining} estimated remaining, ` +
      `${snapshot.summary.exhaustedAccounts} exhausted account(s), ` +
      `${snapshot.summary.healthyEndpoints} healthy endpoint(s).`,
  )

  if (snapshot.warnings !== undefined && snapshot.warnings.length > 0) {
    lines.push('Warnings:')
    for (const warning of snapshot.warnings) lines.push(`- ${warning}`)
  }

  if (snapshot.probe !== undefined && snapshot.probe.length > 0) {
    lines.push('Probe results:')
    for (const probe of snapshot.probe) lines.push(formatProbe(probe))
    lines.push('A probe is a real search call; its network time is bounded by the operation budget.')
  }

  lines.push(QUOTA_ESTIMATE_NOTE)
  return lines.join('\n')
}

function formatAccount(account: AccountQuota): string {
  const details = [`used ${account.used}/${account.limit}`, `estimated remaining ${account.estimatedRemaining}`]
  details.push(account.confidence)
  if (account.exhausted) {
    details.push(account.last402At === undefined ? 'exhausted (HTTP 402)' : `exhausted since ${account.last402At} (HTTP 402)`)
  }
  if (account.exhaustedAt !== undefined) details.push(`exhausted at ${account.exhaustedAt}`)
  details.push(`reset ${account.resetAt}`)
  return `- ${account.account}: ${details.join(', ')}`
}

function formatEndpoint(endpoint: EndpointQuota): string {
  const details = [`health=${endpoint.health}`, `auth=${endpoint.auth}`]
  if (!endpoint.enabled) details.push('disabled')
  if (endpoint.rateLimit !== undefined) {
    // `rateLimit` exists only after an `X-Ratelimit-*` sample; even then it is a
    // derived observation, never authoritative live QPS.
    details.push(
      `QPS remaining ${endpoint.rateLimit.remaining}/${endpoint.rateLimit.limit} (derived from the last X-Ratelimit-* response header, reset ${endpoint.rateLimit.resetAt})`,
    )
  }
  if (endpoint.cooldownUntil !== undefined) details.push(`cooldown until ${endpoint.cooldownUntil}`)
  if (endpoint.lastErrorKind !== undefined) {
    details.push(
      endpoint.lastErrorAt === undefined
        ? `last error ${endpoint.lastErrorKind}`
        : `last error ${endpoint.lastErrorKind} at ${endpoint.lastErrorAt}`,
    )
  }
  if (endpoint.consecutiveFailures > 0) details.push(`${endpoint.consecutiveFailures} consecutive failure(s)`)
  if (endpoint.latencyEwmaMs !== undefined) details.push(`latency ${Math.round(endpoint.latencyEwmaMs)} ms`)
  return `- ${endpoint.id} (${endpoint.host}): ${details.join(', ')}`
}

function formatProbe(probe: ProbeResult): string {
  const outcome = probe.recovered ? 'recovered' : `failed${probe.errorCode === undefined ? '' : ` (${probe.errorCode})`}`
  return `- ${probe.endpointId}: ${outcome} - ${probe.message} (consumed quota: ${probe.consumedQuota ? 'yes' : 'no'})`
}

/**
 * Register the quota/health report tool.
 *
 * @param ctx - Cordis context whose `tools` registry receives the tool.
 * @param engine - AnySearch engine.
 */
export function registerQuotaTool(ctx: Context, engine: Engine): void {
  ctx.tools.register(
    defineTool({
      name: ANYSEARCH_QUOTA_TOOL_NAME,
      timeoutMs: ANYSEARCH_QUOTA_TOOL_TIMEOUT_MS,
      description:
        'Report estimated AnySearch daily quota, authoritative QPS remaining, endpoint health, and recovery state. Daily remaining is locally estimated; HTTP 402 is authoritative exhaustion.',
      parameters: {
        endpointId: { type: 'string', description: 'Restrict the snapshot to one endpoint.' },
        probe: {
          type: 'boolean',
          description: 'Actively probe exhausted endpoints; a successful probe consumes one search call.',
        },
      },
      output: {
        schema: quotaOutputSchema,
        render: (_args, value) => [{ type: 'text', text: formatQuotaSnapshot(value) }],
      },
      async execute(args, exec) {
        const endpointId = args.endpointId?.trim()
        if (endpointId !== undefined && endpointId.length === 0) {
          throw new Error('endpointId must be a non-empty string when provided')
        }
        return engine.quotaSnapshot(
          {
            probe: args.probe === true,
            ...endpointId === undefined ? {} : { endpointId },
          },
          toolEngineContext(exec),
        )
      },
      presentCall: (args) => ({
        card: 'generic' as const,
        title: 'AnySearch quota',
        kind: 'other' as const,
        rawInput: args.endpointId ?? 'all endpoints',
      }),
    }),
  )
}
