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
 *
 * Validation rules live in `src/endpoint-rules.ts` (one source for the
 * composition config, the pool document and this surface); this module only
 * decides what "invalid row" means for a settings document: drop the row, keep
 * serving.
 */

import { Service, type Context, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  ENDPOINT_LIMITS,
  ENDPOINT_PRIORITY_RANGE,
  parseEndpointRow,
} from './endpoint-rules.js'
import type { PoolEndpoint, PoolStrategy } from './pool-schema.js'

/** Composition entry name used by the loader diagnostics. */
export const name = 'anysearch-pool-settings'

/** Selection strategy accepted by the pool. */
export type PoolStrategySetting = PoolStrategy

const endpointSchema = z.object({
  id: z.string().description('端点 id；唯一，<=64 字符，不含空白。').default(''),
  apiKeyEnv: z
    .string()
    .role('credential-ref')
    .description('凭据引用名（例如 ANYSEARCH_API_KEY_1），不是密钥本身。')
    .default(''),
  baseURL: z.string().description('服务归属：该 API 的 AnySearch 兼容服务地址；省略则继承插件配置。').default(''),
  account: z.string().description('配额归属：同账号端点共享每日额度。留空则等于 id。').default(''),
  dailyQuota: z
    .number()
    .step(1)
    .min(0)
    .max(ENDPOINT_LIMITS.maxDailyQuota)
    .description('该账号的每日额度；留 0 表示沿用配置默认值。')
    .default(0),
  priority: z
    .number()
    .step(1)
    .min(ENDPOINT_PRIORITY_RANGE.min)
    .max(ENDPOINT_PRIORITY_RANGE.max)
    .description('选择优先级（0..100，越小越先）；0 为默认。')
    .default(0),
  label: z.string().description('来源归属：主邮箱/渠道/负责人等便于辨认的标注。').default(''),
  note: z.string().description('备注；请勿填写密钥。').default(''),
  enabled: z.boolean().description('是否参与轮询；关闭后该端点不参与选择。').default(true),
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
 * A row is kept only when every field passes the shared endpoint rules; a row
 * that is still being typed (blank id or reference) is dropped instead of
 * failing the whole surface. Order is preserved so the rotation order matches
 * what the user sees in the editor.
 *
 * The optional attribution fields (`account`, `baseURL`, `label`, `note`),
 * `dailyQuota`, `priority` and `enabled` are preserved: dropping them here used
 * to silently strip the user's ownership metadata before the engine was built.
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
    if (endpoints.length >= ENDPOINT_LIMITS.maxEndpoints) break
    // The settings document can contain half-typed rows; the shared parser
    // reports them as errors, and this surface drops them instead of throwing.
    const result = parseEndpointRow(raw)
    if (!result.ok) continue
    if (seen.has(result.endpoint.id)) continue
    seen.add(result.endpoint.id)
    endpoints.push(withoutDefaultPriority(result.endpoint))
  }
  return { strategy, endpoints }
}

/**
 * Drop the explicit default priority so a settings snapshot only carries real
 * choices; `0` is the documented default and is applied during engine build.
 *
 * @param endpoint - parsed endpoint row.
 * @returns the row without a redundant `priority: 0`.
 */
function withoutDefaultPriority(endpoint: PoolEndpoint): PoolEndpoint {
  if (endpoint.priority !== ENDPOINT_PRIORITY_RANGE.min) return endpoint
  const copy: PoolEndpoint = { ...endpoint }
  delete copy.priority
  return copy
}
