/**
 * Settings surface for the AnySearch key pool.
 *
 * The desktop Settings UI renders any Cordis service whose `Config` exposes
 * `.volatile()` fields, as long as the service registers itself through
 * `ctx.settings.configure`. This module is therefore mounted as its own
 * composition entry (`web-search-anysearch-loop-settings`) next to the main
 * plugin: it owns the user-editable endpoint list, while the main plugin keeps
 * owning the request pipeline.
 *
 * Security: this surface never stores, echoes or validates key *material*. Each
 * endpoint only carries a credential reference (`apiKeyEnv`) that the plugin
 * resolves through `ctx.credentials`; the value stays in the DSH credential
 * store and never enters the composition, the settings document or a log line.
 */

import { Service, type Context, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { PoolEndpoint } from './pool-schema.js'

/** Composition entry name used by the loader diagnostics. */
export const name = 'anysearch-pool-settings'

/** Selection strategy accepted by the pool. */
export type PoolStrategySetting = 'round-robin' | 'least-used' | 'latency'

const MAX_ENDPOINTS = 32
const MAX_ID_CHARS = 64
const MAX_ACCOUNT_CHARS = 128

const endpointSchema = z.object({
  id: z.string().description('端点 id；唯一，<=64 字符，不含空白。').default(''),
  apiKeyEnv: z
    .string()
    .role('credential-ref')
    .description('凭据引用名（例如 ANYSEARCH_API_KEY_1），不是密钥本身。')
    .default(''),
  account: z.string().description('配额账号；同账号端点共享每日额度。留空则等于 id。').default(''),
  dailyQuota: z
    .number()
    .step(1)
    .min(0)
    .max(1_000_000)
    .description('该账号的每日额度；留 0 表示沿用配置默认值。')
    .default(0),
})

/** One editable endpoint entry (the pool document row). */
export type PoolEndpointSetting = PoolEndpoint

/** Detached snapshot of the user-editable pool policy. */
export interface PoolSettingsView {
  strategy: PoolStrategySetting
  endpoints: PoolEndpointSetting[]
}

/** Cordis configuration shape of the settings entry. */
export interface Config {
  strategy: Volatile<PoolStrategySetting>
  endpoints: Volatile<PoolEndpointSetting[]>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** User-editable AnySearch key pool, registered by this entry. */
    anysearchPool: AnySearchPoolSettings
    /** DSH settings host; present on deployments with a configuration editor. */
    settings: SettingsHost
  }
}

/** Structural subset of the DSH settings host used for registration. */
export interface SettingsHost {
  /** Register this entry as a user-editable surface; returns an effect handle. */
  configure(options: { auto?: boolean }, fiber?: unknown): () => void
}

/**
 * User-editable key pool.
 *
 * Registered as `ctx.anysearchPool`; the main plugin reads {@link current} on
 * every engine (re)build, so a settings change is picked up on the next
 * operation without re-registering tools or providers.
 */
export default class AnySearchPoolSettings extends Service {
  static inject: string[] = []

  static Config: ReturnType<typeof z.object> = z.object({
    strategy: z
      .union([
        z.const('round-robin'),
        z.const('least-used'),
        z.const('latency'),
      ])
      .default('round-robin')
      .description('轮询策略：round-robin 轮流、least-used 优先用得少的、latency 优先延迟低的。')
      .volatile(),
    endpoints: z
      .array(endpointSchema)
      .default([])
      .description(
        '按顺序轮询的端点列表。每项只需填写凭据引用名；密钥值请写入 DSH 凭据库。',
      )
      .volatile(),
  })

  private readonly config: Config

  constructor(ctx: Context, config: Config) {
    super(ctx, 'anysearchPool')
    this.config = config
    // Announce this entry as a user-editable settings surface. A deployment
    // without a configuration editor keeps its composition entry unchanged.
    ctx.inject(['settings'], (child) => {
      child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
    })
  }

  /**
   * Read the current pool policy as a detached, validated snapshot.
   *
   * Invalid entries are dropped rather than thrown so a half-edited settings
   * document cannot break plugin startup; the main plugin reports the resulting
   * endpoint count in its log line.
   *
   * @returns strategy plus the usable endpoint entries.
   */
  current(): PoolSettingsView {
    return normalizePoolSettings(this.config.strategy.get(), this.config.endpoints.get())
  }
}

/**
 * Validate and detach the user-editable pool document.
 *
 * Invalid rows are dropped instead of thrown: a half-edited settings document
 * must never stop the plugin from serving requests. Order is preserved so the
 * rotation order matches what the user sees in the editor.
 *
 * @param strategy - configured selection strategy.
 * @param entries - raw endpoint rows from the settings document.
 * @returns the strategy plus the usable rows (at most 32).
 */
export function normalizePoolSettings(
  strategy: PoolStrategySetting,
  entries: readonly PoolEndpointSetting[],
): PoolSettingsView {
  const seen = new Set<string>()
  const endpoints: PoolEndpointSetting[] = []
  for (const raw of entries) {
    const id = (raw.id ?? '').trim()
    const apiKeyEnv = (raw.apiKeyEnv ?? '').trim()
    if (id.length === 0 || id.length > MAX_ID_CHARS) continue
    if (apiKeyEnv.length === 0) continue
    // Same rule the host applies, so an unusable reference never reaches a request.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(apiKeyEnv)) continue
    if (hasWhitespaceOrControl(id)) continue
    if (seen.has(id)) continue
    const account = (raw.account ?? '').trim()
    if (account.length > MAX_ACCOUNT_CHARS || hasWhitespaceOrControl(account)) continue
    if (endpoints.length >= MAX_ENDPOINTS) break
    seen.add(id)
    endpoints.push({
      id,
      apiKeyEnv,
      ...account.length === 0 ? {} : { account },
      ...(raw.dailyQuota ?? 0) > 0 ? { dailyQuota: raw.dailyQuota } : {},
    })
  }
  return { strategy, endpoints }
}

function hasWhitespaceOrControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
    if (/\s/u.test(character)) return true
  }
  return false
}
