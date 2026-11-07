/**
 * Model-facing discovery tool for AnySearch's dynamic capability catalog.
 *
 * Preserves the upstream `anysearch_capabilities` parameters, output shape,
 * render text, and presentation. Discovery never consumes search quota; the
 * Rust pool may route it through quota-exhausted endpoints.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {
  DomainSummary,
  DomainsResult,
  Engine,
  JsonValue,
  SubDomainsResult,
} from '../engine.js'
import { ANYSEARCH_TOOL_TIMEOUT_MS, MAX_CAPABILITY_DOMAINS } from '../limits.js'
import { toolEngineContext } from './shared.js'

/** Stable model-facing name for dynamic AnySearch capability discovery. */
export const ANYSEARCH_CAPABILITIES_TOOL_NAME = 'anysearch_capabilities'

/** Top-level domain catalog rendered value. */
export interface DomainsOutput {
  kind: 'domains'
  requestId?: string
  domains: DomainSummary[]
}

/** One dynamic parameter as projected through the JSON tool-output schema. */
export interface SubDomainParamView {
  description: string
  required: boolean
  sortOrder?: number
}

/** One vertical capability as projected through the JSON tool-output schema. */
export interface SubDomainView {
  subDomain: string
  description: string
  params: Record<string, JsonValue>
}

/** One domain and its vertical capabilities. */
export interface DomainCapabilityView {
  domain: string
  description: string
  subDomains: SubDomainView[]
}

/** Detailed capability catalog rendered value. */
export interface SubDomainsOutput {
  kind: 'sub_domains'
  requestId?: string
  domains: DomainCapabilityView[]
}

const domainSummarySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    domain: { type: 'string', required: true },
    description: { type: 'string', required: true },
    subDomainCount: { type: 'integer', required: true },
  },
} as const

const subDomainSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    subDomain: { type: 'string', required: true },
    description: { type: 'string', required: true },
    params: { type: 'object', required: true, additionalProperties: true },
  },
} as const

const domainCapabilitySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    domain: { type: 'string', required: true },
    description: { type: 'string', required: true },
    subDomains: { type: 'array', required: true, items: subDomainSchema },
  },
} as const

const capabilitiesOutputSchema = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', const: 'domains', required: true },
        requestId: { type: 'string' },
        domains: { type: 'array', required: true, items: domainSummarySchema },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', const: 'sub_domains', required: true },
        requestId: { type: 'string' },
        domains: { type: 'array', required: true, items: domainCapabilitySchema },
      },
    },
  ],
} as const

/**
 * Validate, trim, and deduplicate a model-supplied domain list.
 *
 * @param domains - schema-validated domain names.
 * @returns trimmed unique domain names in first-occurrence order.
 */
export function parseCapabilityDomains(domains: readonly string[]): string[] {
  if (domains.length === 0) throw new Error('domains must contain at least one domain')
  if (domains.length > MAX_CAPABILITY_DOMAINS) {
    throw new Error(`domains must contain at most ${MAX_CAPABILITY_DOMAINS} domains`)
  }
  const seen = new Set<string>()
  const parsed: string[] = []
  for (const raw of domains) {
    const domain = raw.trim()
    if (domain.length === 0) throw new Error('domains must not contain blank values')
    if (seen.has(domain)) continue
    seen.add(domain)
    parsed.push(domain)
  }
  return parsed
}

/**
 * Render the top-level domain catalog for the model.
 *
 * @param result - canonical domains result.
 * @returns model-facing text.
 */
export function formatDomains(result: { domains: readonly DomainSummary[]; requestId?: string }): string {
  const lines = [
    result.domains.length === 0 ? 'No AnySearch domains are currently available.' : 'Available AnySearch domains:',
  ]
  if (result.requestId !== undefined) lines.push(`Request ID: ${result.requestId}`)
  lines.push(
    ...result.domains.map(
      (domain) => `- ${domain.domain} (${domain.subDomainCount} sub-domains): ${domain.description}`,
    ),
  )
  return lines.join('\n')
}

/**
 * Render detailed dynamic parameters without guessing undeclared fields.
 *
 * @param result - canonical sub-domains result.
 * @returns model-facing text.
 */
export function formatSubDomains(result: { domains: readonly DomainCapabilityView[]; requestId?: string }): string {
  const lines = [
    result.domains.length === 0 ? 'No matching AnySearch domains were found.' : 'AnySearch vertical capabilities:',
  ]
  if (result.requestId !== undefined) lines.push(`Request ID: ${result.requestId}`)
  for (const domain of result.domains) {
    lines.push(`- ${domain.domain}: ${domain.description}`)
    for (const subDomain of domain.subDomains) {
      lines.push(`  - ${subDomain.subDomain}: ${subDomain.description}`)
      const params = Object.entries(subDomain.params)
        .map(([name, value]): [string, SubDomainParamView] => [name, paramInfoView(value)])
        .sort(
          (left, right) =>
            (left[1].sortOrder ?? Number.MAX_SAFE_INTEGER) - (right[1].sortOrder ?? Number.MAX_SAFE_INTEGER),
        )
      for (const [name, info] of params) {
        lines.push(`    - ${name}${info.required ? ' (required)' : ''}: ${info.description}`)
      }
    }
  }
  if (result.domains.length > 0) {
    lines.push('Use the exact sub-domain as anysearch_search.tag and pass only declared params.')
  }
  return lines.join('\n')
}

function paramInfoView(value: JsonValue): SubDomainParamView {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { description: '', required: false }
  }
  const description = typeof value.description === 'string' ? value.description : ''
  const required = value.required === true
  const sortOrder = typeof value.sortOrder === 'number' && Number.isFinite(value.sortOrder) ? value.sortOrder : undefined
  return sortOrder === undefined ? { description, required } : { description, required, sortOrder }
}

/**
 * Register dynamic capability discovery on the Harness tool registry.
 *
 * @param ctx - Cordis context whose `tools` registry receives the tool.
 * @param engine - AnySearch engine.
 */
export function registerCapabilitiesTool(ctx: Context, engine: Engine): void {
  ctx.tools.register(
    defineTool({
      name: ANYSEARCH_CAPABILITIES_TOOL_NAME,
      timeoutMs: ANYSEARCH_TOOL_TIMEOUT_MS,
      description:
        'Discover current AnySearch domains, vertical tags, and parameter definitions. Call without domains for the top-level catalog, then with up to five selected domains before using a vertical tag.',
      parameters: {
        domains: {
          type: 'array',
          items: { type: 'string' },
          description: 'Up to five top-level domain names. Omit to list all top-level domains.',
        },
      },
      output: {
        schema: capabilitiesOutputSchema,
        render: (_args, value) => [
          {
            type: 'text',
            text: value.kind === 'domains' ? formatDomains(value) : formatSubDomains(value),
          },
        ],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const context = toolEngineContext(exec)
        if (args.domains === undefined) {
          const result: DomainsResult = await engine.listDomains(context)
          return {
            kind: 'domains' as const,
            ...result.requestId === undefined ? {} : { requestId: result.requestId },
            domains: result.domains,
          }
        }
        const result: SubDomainsResult = await engine.getSubDomains(parseCapabilityDomains(args.domains), context)
        return {
          kind: 'sub_domains' as const,
          ...result.requestId === undefined ? {} : { requestId: result.requestId },
          domains: result.domains.map((domain) => ({
            domain: domain.domain,
            description: domain.description,
            subDomains: domain.subDomains.map((subDomain) => ({
              subDomain: subDomain.subDomain,
              description: subDomain.description,
              params: Object.fromEntries(
                Object.entries(subDomain.params).map(([param, info]) => [
                  param,
                  {
                    description: info.description,
                    required: info.required,
                    ...info.sortOrder === undefined ? {} : { sortOrder: info.sortOrder },
                  },
                ]),
              ),
            })),
          })),
        }
      },
      presentCall: (args) => ({
        card: 'generic' as const,
        title: args.domains === undefined ? 'AnySearch domains' : `AnySearch: ${args.domains.join(', ')}`,
        kind: 'search' as const,
        rawInput: args.domains?.join(', ') ?? 'all domains',
      }),
    }),
  )
}
