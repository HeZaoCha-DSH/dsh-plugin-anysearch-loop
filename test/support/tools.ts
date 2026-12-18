/**
 * Tool invocation and schema helpers for unit and contract tests.
 *
 * Runs a registered ToolDefinition exactly as the executor would for the parts
 * tests care about (argument validation, execute, declared output schema) and
 * renders its model-facing content, without needing an agent loop.
 *
 * @module test/support/tools
 */

import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'

/** Minimal tool-registry view shared by ToolsService and plain maps. */
export interface ToolLookup {
  get(name: string): ToolDefinition | undefined
}

/** Content block shape used for rendering assertions. */
export interface TextBlockLike {
  readonly type: string
  readonly text?: string
}

/** Options for invokeTool. */
export interface InvokeOptions {
  /** Caller cancellation forwarded to the tool. */
  readonly signal?: AbortSignal
  /** Call id for diagnostic correlation. */
  readonly callId?: string
}

/** Tool names currently registered in a registry view. */
export function registeredToolNames(lookup: { definitions?(): readonly ToolDefinition[] }): string[] {
  if (lookup.definitions === undefined) return []
  return lookup.definitions().map((definition) => definition.name)
}

/** Resolve one tool definition, failing with an actionable message when absent. */
export function requireTool(lookup: ToolLookup, name: string): ToolDefinition {
  const definition = lookup.get(name)
  if (definition === undefined) {
    throw new Error('tool is not registered: ' + name)
  }
  return definition
}

/**
 * Execute one tool body with a synthesized run context.
 *
 * Argument validation performed by defineTool still runs, so invalid model
 * input fails here exactly as it would in production.
 */
export async function invokeTool(
  lookup: ToolLookup,
  name: string,
  args: unknown,
  options: InvokeOptions = {},
): Promise<unknown> {
  const definition = requireTool(lookup, name)
  return executeDefinition(definition, name, args, options)
}

/** Execute an already-resolved definition. */
export async function executeDefinition(
  definition: ToolDefinition,
  name: string,
  args: unknown,
  options: InvokeOptions = {},
): Promise<unknown> {
  const callId = options.callId ?? 'call_test_0001'
  const exec = {
    callId,
    rootCallId: callId,
    name,
    arguments: args,
    signal: options.signal ?? new AbortController().signal,
    token: Symbol('tool-execution-token'),
    agent: { id: 'test-agent', session: { requestContext: () => undefined } },
    deferContext: () => undefined,
    concludeTurn: () => undefined,
  } as unknown as ToolRunContext
  return definition.execute(args, exec)
}

/** Render a canonical output value through the definition's declared renderer. */
export function renderToolContent(definition: ToolDefinition, args: unknown, value: unknown): string {
  const blocks = definition.output.render(args as never, value as never) as unknown as readonly TextBlockLike[]
  return blocks
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text.length > 0)
    .join('\n')
}

/** Validate a canonical output value against the definition's declared schema. */
export function validateToolOutput(definition: ToolDefinition, value: unknown): string[] {
  return validateJsonSchemaValue(definition.output.schema, value)
}

/** JSON Schema projection of a tool's parameters, as sent to the model. */
export function toolParameterSchema(definition: ToolDefinition): unknown {
  return definition.parameters
}

/** Declared cooperative timeout budget, or undefined. */
export function toolTimeoutMs(definition: ToolDefinition): number | undefined {
  return definition.timeoutMs
}
