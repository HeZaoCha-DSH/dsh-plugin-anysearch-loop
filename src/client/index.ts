/**
 * Browser half: the AnySearch key-pool settings page.
 *
 * Built by scripts/build-client.mjs into one client.js ModuleLoader bundle; the
 * shell provides react, nothing else, and there is no client build toolchain
 * beyond tsc.
 *
 * Performance contract (enforced by test/unit/client-lint.test.ts):
 *   - no polling: one GET of the pool and one GET of telemetry on mount, one POST
 *     per save, one POST per key write (the budget test greps the bundle);
 *   - derived data goes through useMemo;
 *   - no inline images, no secrets in the DOM, no full URLs.
 *
 * Design: developer-tool dark palette with a blue focus colour, mapped onto the
 * shell's theme variables so a light theme keeps working. Cards rather than a
 * wide table: a key carries an id, a source label, a quota, a health line and a
 * call history, which a row cannot show without horizontal scrolling.
 */

import {
  POOL_LIMITS,
  POOL_STRATEGIES,
  validatePoolDocument,
  type PoolEndpoint,
  type PoolFieldError,
  type PoolStrategy,
  type PoolView,
} from '../pool-schema.js'
import type { EndpointTelemetry, TelemetrySnapshot } from '../telemetry.js'

/** Locale namespace of this page. */
export const NS = 'settings.anysearchLoop'

/** Minimal DOM surface used by the style injection. */
declare const document: {
  createElement(tag: string): {
    setAttribute(name: string, value: string): void
    textContent: string
    remove(): void
  }
  head: { appendChild(node: unknown): unknown }
}

/** Minimal structural view of the shell-provided React. */
export interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((current: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps: readonly unknown[]): T
}

/** Structural view of the client slot service. */
export interface ClientSlots {
  inject(name: string, callback: () => unknown): unknown
  register(meta: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown): unknown
}

/** Structural view of the client context this page receives. */
export interface ClientContext {
  slots: ClientSlots
  locale: {
    bind(namespace: string): (key: string, vars?: Record<string, string>) => string
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): unknown
  }
  effect(callback: () => void | (() => void), label?: string): unknown
}

const DICT: Record<string, Record<string, string>> = {
  zh: {
    nav: 'AnySearch 密钥池',
    title: 'AnySearch 密钥池',
    subtitle: '在这里直接粘贴 AnySearch API Key，并为每个 key 标注来源。密钥只写入 DSH 凭据库，保存后无法再读出明文。',
    overview: '概览',
    statKeys: '密钥',
    statEnabled: '启用中',
    statCalls: '今日调用',
    statSuccess: '今日成功率',
    statIssues: '异常',
    strategy: '轮询策略',
    roundRo: '轮流',
    leastUsed: '用得少的优先',
    latency: '延迟低的优先',
    add: '新增密钥',
    save: '保存变更',
    saving: '保存中',
    saved: '已保存',
    revert: '还原',
    remove: '删除',
    confirmRemove: '再次点击确认删除',
    id: 'id',
    reference: '凭据引用名',
    label: '来源标注',
    labelHint: '例如：主邮箱、公司账号、渠道 A',
    note: '备注',
    noteHint: '自由说明，不要填密钥',
    account: '账户分组',
    quota: '每日额度',
    enabled: '启用',
    disabled: '已停用',
    apiKey: 'API Key',
    apiKeyHint: 'as_sk_ 开头，保存后不可回显',
    saveKey: '保存密钥',
    removeKey: '移除密钥',
    keySaved: '密钥已保存',
    configured: '已配置密钥',
    notConfigured: '未配置密钥，将按匿名配额运行',
    details: '调用明细',
    collapse: '收起',
    expand: '查看调用',
    noCalls: '还没有调用记录',
    successRate: '成功率',
    calls: '调用',
    avgLatency: '平均延迟',
    lastError: '最近错误',
    healthy: '正常',
    idle: '未调用',
    notConfiguredShort: '缺密钥',
    watch: '观察',
    issue: '异常',
    time: '时间',
    op: '操作',
    status: '结果',
    latencyMs: '延迟',
    code: '错误码',
    requestId: '请求 id',
    ok: '成功',
    fail: '失败',
    empty: '还没有任何密钥。点击「新增密钥」粘贴你的第一个 API Key。',
    loading: '正在载入密钥池…',
    invalid: '配置未通过校验',
    quotaNote: '每日剩余是本地估算；只有 HTTP 402 是权威耗尽。停用的 key 不会参与轮询。',
    conflict: '配置已被其他窗口修改，请重新载入。',
    reload: '重新载入',
    failed: '请求失败',
    limit: '最多 32 个密钥',
    anonymous: '匿名',
  },
  en: {
    nav: 'AnySearch keys',
    title: 'AnySearch key pool',
    subtitle: 'Paste AnySearch API keys here and label where each came from. Keys are written to the DSH credential store and can never be read back.',
    overview: 'Overview',
    statKeys: 'Keys',
    statEnabled: 'Enabled',
    statCalls: 'Calls today',
    statSuccess: 'Success today',
    statIssues: 'Issues',
    strategy: 'Strategy',
    roundRo: 'Round robin',
    leastUsed: 'Least used',
    latency: 'Lowest latency',
    add: 'Add key',
    save: 'Save changes',
    saving: 'Saving',
    saved: 'Saved',
    revert: 'Discard',
    remove: 'Delete',
    confirmRemove: 'Click again to delete',
    id: 'id',
    reference: 'Credential reference',
    label: 'Source label',
    labelHint: 'e.g. primary mailbox, company account, reseller A',
    note: 'Note',
    noteHint: 'Free-form; never put the key here',
    account: 'Account group',
    quota: 'Daily quota',
    enabled: 'Enabled',
    disabled: 'Disabled',
    apiKey: 'API Key',
    apiKeyHint: 'starts with as_sk_; never shown again after saving',
    saveKey: 'Save key',
    removeKey: 'Remove key',
    keySaved: 'Key saved',
    configured: 'Key configured',
    notConfigured: 'No key yet; this endpoint runs anonymously',
    details: 'Recent calls',
    collapse: 'Collapse',
    expand: 'View calls',
    noCalls: 'No calls recorded yet',
    successRate: 'Success',
    calls: 'Calls',
    avgLatency: 'Avg latency',
    lastError: 'Last error',
    healthy: 'Healthy',
    idle: 'No calls',
    notConfiguredShort: 'No key',
    watch: 'Watch',
    issue: 'Issue',
    time: 'Time',
    op: 'Operation',
    status: 'Result',
    latencyMs: 'Latency',
    code: 'Code',
    requestId: 'Request id',
    ok: 'ok',
    fail: 'failed',
    empty: 'No keys yet. Use "Add key" to paste your first AnySearch API key.',
    loading: 'Loading the key pool…',
    invalid: 'The configuration is not valid',
    quotaNote: 'Daily remaining is a local estimate; only HTTP 402 is authoritative exhaustion. Disabled keys never take part in rotation.',
    conflict: 'The pool was changed in another window. Reload to continue.',
    reload: 'Reload',
    failed: 'Request failed',
    limit: 'At most 32 keys',
    anonymous: 'anonymous',
  },
}

const CSS = [
  ".axl-pool{--axl-bg:var(--dsw-alias-settings-card-fill,transparent);--axl-stroke:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,#334155));--axl-primary:var(--dsw-alias-button-primary-fill,#e5e7eb);--axl-focus:var(--dsw-alias-state-business-primary,#3b82f6);--axl-ok:var(--dsw-alias-state-success-primary,#22c55e);--axl-warn:var(--dsw-alias-state-warn-primary,#f59e0b);--axl-bad:var(--dsw-alias-state-error-primary,#ef4444);--axl-border:var(--dsw-alias-border-l2,#334155);--axl-muted:var(--dsw-alias-label-tertiary,rgba(148,163,184,.9));display:flex;flex-direction:column;gap:16px;font:inherit;color:inherit}",
  ".axl-title{margin:0;font-size:18px;font-weight:600;letter-spacing:.01em}",
  ".axl-sub{margin:4px 0 0;font-size:12px;line-height:1.6;color:var(--axl-muted);max-width:72ch}",
  ".axl-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(112px,1fr));gap:10px}",
  ".axl-stat{border:1px solid var(--axl-border);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:2px}",
  ".axl-stat b{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums}",
  ".axl-stat span{font-size:11px;color:var(--axl-muted);letter-spacing:.04em;text-transform:uppercase}",
  ".axl-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}",
  ".axl-seg{display:inline-flex;border:1px solid var(--axl-border);border-radius:9px;overflow:hidden}",
  ".axl-seg button{appearance:none;border:0;background:transparent;color:inherit;padding:6px 11px;font:inherit;font-size:13px;cursor:pointer;color:var(--axl-muted)}",
  ".axl-seg button[data-on='1']{background:var(--dsw-alias-interactive-bg-active,color-mix(in srgb,var(--axl-focus) 16%,transparent));color:inherit;font-weight:600}",
  ".axl-btn{appearance:none;border:1px solid var(--axl-border);background:transparent;color:inherit;padding:6px 12px;border-radius:9px;font:inherit;font-size:13px;cursor:pointer;transition:border-color .15s ease,background-color .15s ease}",
  ".axl-btn:hover:not(:disabled){border-color:var(--axl-focus)}",
  ".axl-btn:disabled{opacity:.45;cursor:not-allowed}",
  ".axl-btn:focus-visible{outline:2px solid var(--axl-focus);outline-offset:2px}",
  ".axl-btn[data-primary='1']{border-color:var(--axl-focus);background:var(--dsw-alias-button-primary-dimmed,color-mix(in srgb,var(--axl-focus) 18%,transparent));font-weight:600}",
  ".axl-btn[data-danger='1']{color:var(--axl-bad);border-color:color-mix(in srgb,var(--axl-bad) 55%,var(--axl-border))}",
  ".axl-card{border:1px solid var(--axl-stroke);border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:12px;background:var(--axl-bg)}",
  ".axl-card[data-off='1']{opacity:.62}",
  ".axl-head{display:flex;gap:12px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap}",
  ".axl-who{display:flex;flex-direction:column;gap:2px;min-width:0}",
  ".axl-who strong{font-size:14px}",
  ".axl-who small{font-size:12px;color:var(--axl-muted);overflow-wrap:anywhere}",
  ".axl-badge{display:inline-flex;align-items:center;gap:5px;border-radius:999px;padding:2px 8px;font-size:11px;border:1px solid var(--axl-border)}",
  ".axl-dot{width:7px;height:7px;border-radius:50%;display:inline-block}",
  ".axl-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}",
  ".axl-field{display:flex;flex-direction:column;gap:4px;min-width:0}",
  ".axl-field label{font-size:11px;color:var(--axl-muted);letter-spacing:.03em}",
  ".axl-input{width:100%;box-sizing:border-box;background:transparent;border:1px solid var(--axl-border);border-radius:8px;color:inherit;font:inherit;font-size:13px;padding:6px 8px}",
  ".axl-input:focus-visible{outline:2px solid var(--axl-primary);outline-offset:1px}",
  ".axl-input[data-bad='1']{border-color:var(--axl-bad)}",
  ".axl-err{color:var(--axl-bad);font-size:11px;line-height:1.4}",
  ".axl-note{font-size:12px;line-height:1.6;color:var(--axl-muted)}",
  ".axl-metrics{display:flex;flex-wrap:wrap;gap:14px;font-size:12px;color:var(--axl-muted)}",
  ".axl-metrics b{color:inherit;font-weight:600;font-variant-numeric:tabular-nums}",
  ".axl-spark{width:110px;height:22px;display:block}",
  ".axl-empty{border:1px dashed var(--axl-border);border-radius:12px;padding:22px;text-align:center;color:var(--axl-muted);font-size:13px}",
  ".axl-banner{border:1px solid color-mix(in srgb,var(--axl-bad) 60%,var(--axl-border));background:color-mix(in srgb,var(--axl-bad) 12%,transparent);border-radius:9px;padding:8px 12px;font-size:13px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}",
  ".axl-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}",
  ".axl-table{width:100%;border-collapse:collapse;font-size:12px}",
  ".axl-table th{text-align:left;font-weight:600;color:var(--axl-muted);padding:5px 8px;border-bottom:1px solid var(--axl-border);white-space:nowrap}",
  ".axl-table td{padding:5px 8px;border-bottom:1px solid color-mix(in srgb,var(--axl-border) 55%,transparent);white-space:nowrap;font-variant-numeric:tabular-nums}",
  ".axl-switch{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;color:var(--axl-muted)}",
  ".axl-switch input{appearance:none;width:30px;height:17px;border-radius:999px;border:1px solid var(--axl-border);background:transparent;position:relative;cursor:pointer;transition:background-color .15s ease,border-color .15s ease;margin:0}",
  ".axl-switch input:checked{background:var(--axl-focus);border-color:var(--axl-focus)}",
  ".axl-switch input:checked::after{transform:translateX(13px)}",
  ".axl-switch input::after{content:'';position:absolute;top:2px;left:2px;width:11px;height:11px;border-radius:50%;background:var(--dsw-alias-switch-thumb,#ffffff);transition:transform .15s ease}",
  ".axl-switch input:focus-visible{outline:2px solid var(--axl-focus);outline-offset:2px}",
  ".axl-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}",
].join('')

interface Row {
  /** Immutable identity: React key, drafts, expanded and delete-confirm all use it. */
  uid: string
  id: string
  apiKeyEnv: string
  account: string
  dailyQuota: string
  label: string
  note: string
  enabled: boolean
}

interface KeyDraft {
  value: string
  saving: boolean
  done: boolean
  error: string
}

/** Monotonic suffix so a new row never collides with an existing one. */
let rowCounter = 0

/** Fresh identity for a row the user just added. */
function nextUid(): string {
  rowCounter += 1
  return 'r' + String(rowCounter) + '-' + String(Math.floor(Math.random() * 1e6))
}

/** First id/ref suffix not already used by the given rows. */
function nextSuffix(rows: readonly Row[]): number {
  const used = new Set<string>()
  for (const row of rows) {
    used.add(row.id)
    used.add(row.apiKeyEnv)
  }
  let suffix = rows.length + 1
  while (used.has('key-' + String(suffix)) || used.has('ANYSEARCH_KEY_' + String(suffix))) suffix += 1
  return suffix
}

function toRows(endpoints: readonly PoolEndpoint[]): Row[] {
  const rows: Row[] = []
  for (let index = 0; index < endpoints.length; index += 1) {
    const endpoint = endpoints[index]
    if (endpoint === undefined) continue
    rows.push({
      uid: 'saved-' + String(index) + '-' + endpoint.id,
      id: endpoint.id,
      apiKeyEnv: endpoint.apiKeyEnv,
      account: endpoint.account ?? '',
      dailyQuota: endpoint.dailyQuota === undefined ? '' : String(endpoint.dailyQuota),
      label: endpoint.label ?? '',
      note: endpoint.note ?? '',
      enabled: endpoint.enabled !== false,
    })
  }
  return rows
}

function toEndpoints(rows: readonly Row[]): unknown[] {
  const endpoints: unknown[] = []
  for (const row of rows) {
    const entry: Record<string, unknown> = { id: row.id, apiKeyEnv: row.apiKeyEnv }
    if (row.account.trim().length > 0) entry.account = row.account
    if (row.dailyQuota.trim().length > 0) entry.dailyQuota = Number(row.dailyQuota)
    if (row.label.trim().length > 0) entry.label = row.label
    if (row.note.trim().length > 0) entry.note = row.note
    if (!row.enabled) entry.enabled = false
    endpoints.push(entry)
  }
  return endpoints
}

function strategyLabel(t: (key: string) => string, strategy: PoolStrategy): string {
  if (strategy === 'round-robin') return t('roundRo')
  if (strategy === 'least-used') return t('leastUsed')
  return t('latency')
}

/**
 * Health precedence used by both the badge and the overview counter:
 * stopped > missing credential > issue > watch > idle > healthy.
 * A key that has never been called is 'idle', not 'healthy': claiming health
 * without evidence is the same mistake as showing 100% on zero calls.
 */
function healthOf(
  telemetry: EndpointTelemetry | undefined,
  configured: boolean,
  enabled: boolean,
): 'stopped' | 'missing' | 'issue' | 'watch' | 'idle' | 'healthy' {
  if (!enabled) return 'stopped'
  if (!configured) return 'missing'
  if (telemetry === undefined || telemetry.total === 0) return 'idle'
  const rate = telemetry.total === 0 ? 0 : telemetry.succeeded / telemetry.total
  // A latched auth failure only matters while it is still the latest outcome.
  const lastFailureWins =
    telemetry.lastFailureAt !== undefined &&
    (telemetry.lastSuccessAt === undefined || telemetry.lastFailureAt > telemetry.lastSuccessAt)
  const fatal =
    lastFailureWins &&
    (telemetry.lastErrorCode === 'auth_failed' || telemetry.lastErrorCode === 'quota_exhausted')
  if (telemetry.consecutiveFailures >= 3 || fatal || (telemetry.total >= 5 && rate < 0.8)) return 'issue'
  if (rate < 0.95 || telemetry.consecutiveFailures > 0) return 'watch'
  return 'healthy'
}

function formatTime(iso: string): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  return parsed.toISOString().slice(11, 19)
}

/** Build the page component; react is passed in instead of being captured. */
export function createPlugin(React: ReactLike) {
  const h = React.createElement

  function SettingsPage(props: Record<string, unknown>): unknown {
    const ctx = props.ctx as ClientContext
    const t = ctx.locale.bind(NS)
    const [view, setView] = React.useState<PoolView | undefined>(undefined)
    const [telemetry, setTelemetry] = React.useState<TelemetrySnapshot | undefined>(undefined)
    const [rows, setRows] = React.useState<Row[]>([])
    const [strategy, setStrategy] = React.useState<PoolStrategy>('round-robin')
    const [banner, setBanner] = React.useState('')
    const [saving, setSaving] = React.useState(false)
    const [expanded, setExpanded] = React.useState<string>('')
    const [drafts, setDrafts] = React.useState<Record<string, KeyDraft>>({})
    const [pendingDelete, setPendingDelete] = React.useState<string>('')

    const adopt = (next: PoolView): void => {
      setView(next)
      setRows(toRows(next.endpoints))
      setStrategy(next.strategy)
    }

    /** Adopt the credential view without touching the editor's own state. */
    const mergeRefs = (next: PoolView): void => {
      setView((current) => {
        if (current === undefined) return next
        return { ...current, refs: next.refs, warnings: next.warnings, revision: next.revision }
      })
    }

    const load = (): void => {
      setBanner('')
      void fetch('/api/anysearch-loop/pool', { headers: { accept: 'application/json' } })
        .then(async (response) => {
          if (!response.ok) throw new Error(t('failed') + ' (' + String(response.status) + ')')
          return (await response.json()) as PoolView
        })
        .then(adopt)
        .catch((error: unknown) => setBanner(error instanceof Error ? error.message : String(error)))
      void fetch('/api/anysearch-loop/telemetry', { headers: { accept: 'application/json' } })
        .then(async (response) => (response.ok ? ((await response.json()) as TelemetrySnapshot) : undefined))
        .then((snapshot) => setTelemetry(snapshot))
        .catch(() => setTelemetry(undefined))
    }

    React.useEffect(() => {
      load()
      return undefined
    }, [])

    const validation = React.useMemo(() => {
      const result = validatePoolDocument({
        revision: view === undefined ? 0 : view.revision,
        strategy,
        endpoints: toEndpoints(rows),
      })
      const errors = new Map<string, string>()
      const global: string[] = []
      if (!result.ok) {
        for (const field of result.fields) {
          if (/^endpoints\[\d+\]\./u.test(field.path)) errors.set(field.path, field.message)
          else global.push(field.message)
        }
      }
      return { errors, global, document: result.ok ? result.document : undefined }
    }, [rows, strategy, view])

    const dirty = React.useMemo(() => {
      if (view === undefined) return false
      if (strategy !== view.strategy) return true
      return JSON.stringify(toRows(view.endpoints)) !== JSON.stringify(rows)
    }, [rows, strategy, view])

    const refState = React.useMemo(() => {
      const map = new Map<string, boolean>()
      const refs = view === undefined ? [] : view.refs
      for (const ref of refs) map.set(ref.name, ref.configured)
      return map
    }, [view])

    const telemetryByEndpoint = React.useMemo(() => {
      const map = new Map<string, EndpointTelemetry>()
      const endpoints = telemetry === undefined ? [] : telemetry.endpoints
      for (const entry of endpoints) map.set(entry.endpointId, entry)
      return map
    }, [telemetry])

    const overview = React.useMemo(() => {
      let enabled = 0
      for (const row of rows) if (row.enabled) enabled += 1
      let issues = 0
      for (const row of rows) {
        const health = healthOf(telemetryByEndpoint.get(row.id), refState.get(row.apiKeyEnv) === true, row.enabled)
        if (health === 'issue') issues += 1
      }
      const today = telemetry === undefined ? undefined : telemetry.today
      const calls = today === undefined ? 0 : today.calls
      const successRate =
        today === undefined || today.calls === 0 ? undefined : today.succeeded / today.calls
      return { keys: rows.length, enabled, issues, calls, successRate }
    }, [rows, telemetryByEndpoint, telemetry, refState])

    const markKeyDraft = (uid: string, patch: Partial<KeyDraft>): void => {
      setDrafts((current) => {
        const existing = current[uid] ?? { value: '', saving: false, done: false, error: '' }
        return { ...current, [uid]: { ...existing, ...patch } }
      })
    }

    /** Drop every scratch value tied to a row that no longer exists. */
    const forgetDrafts = (uids: ReadonlySet<string>): void => {
      setDrafts((current) => {
        const next: Record<string, KeyDraft> = {}
        for (const [uid, draft] of Object.entries(current)) {
          if (uids.has(uid)) next[uid] = draft
        }
        return next
      })
    }

    const saveKey = (row: Row): void => {
      const draft = drafts[row.uid]
      if (draft === undefined || draft.value.trim().length === 0 || draft.saving) return
      markKeyDraft(row.uid, { saving: true, error: '', done: false })
      void fetch('/api/anysearch-loop/key', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ ref: row.apiKeyEnv, value: draft.value }),
      })
        .then(async (response) => {
          if (!response.ok) {
            const payload = (await response.json().catch(() => ({}))) as { fields?: PoolFieldError[]; message?: string }
            const fields = payload.fields === undefined ? [] : payload.fields
            const detail = fields.map((field) => field.message).join('; ')
            throw new Error(detail.length > 0 ? detail : payload.message ?? t('failed') + ' (' + String(response.status) + ')')
          }
          return (await response.json()) as PoolView
        })
        .then((next) => {
          // Only the credential view may change: unsaved row edits stay put.
          mergeRefs(next)
          markKeyDraft(row.uid, { value: '', saving: false, done: true })
        })
        .catch((error: unknown) => {
          markKeyDraft(row.uid, { saving: false, error: error instanceof Error ? error.message : String(error) })
        })
    }

    const removeKey = (row: Row): void => {
      markKeyDraft(row.uid, { saving: true, error: '', done: false })
      void fetch('/api/anysearch-loop/key/remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ ref: row.apiKeyEnv }),
      })
        .then(async (response) => {
          if (!response.ok) throw new Error(t('failed') + ' (' + String(response.status) + ')')
          return (await response.json()) as PoolView
        })
        .then((next) => {
          mergeRefs(next)
          markKeyDraft(row.uid, { value: '', saving: false, done: false, error: '' })
        })
        .catch((error: unknown) => {
          markKeyDraft(row.uid, { saving: false, error: error instanceof Error ? error.message : String(error) })
        })
    }

    const save = (): void => {
      if (view === undefined || validation.document === undefined || saving) return
      setSaving(true)
      setBanner('')
      void fetch('/api/anysearch-loop/pool', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(validation.document),
      })
        .then(async (response) => {
          if (response.status === 409) {
            setBanner(t('conflict'))
            return undefined
          }
          if (!response.ok) {
            const payload = (await response.json().catch(() => ({}))) as { fields?: PoolFieldError[] }
            const fields = payload.fields === undefined ? [] : payload.fields
            const message = fields.map((field) => field.message).join('; ')
            throw new Error(message.length === 0 ? t('failed') + ' (' + String(response.status) + ')' : message)
          }
          return (await response.json()) as PoolView
        })
        .then((next) => {
          if (next !== undefined) adopt(next)
        })
        .catch((error: unknown) => setBanner(error instanceof Error ? error.message : String(error)))
        .finally(() => setSaving(false))
    }

    const update = (index: number, patch: Partial<Row>): void => {
      setRows((current) => current.map((row, position) => (position === index ? { ...row, ...patch } : row)))
    }

    const removeRow = (uid: string): void => {
      if (pendingDelete !== uid) {
        setPendingDelete(uid)
        return
      }
      setPendingDelete('')
      setExpanded((current) => (current === uid ? '' : current))
      setRows((current) => current.filter((row) => row.uid !== uid))
      forgetDrafts(new Set([uid]))
    }

    const addRow = (): void => {
      setRows((current) => {
        const suffix = nextSuffix(current)
        return [
          ...current,
          {
            uid: nextUid(),
            id: 'key-' + String(suffix),
            apiKeyEnv: 'ANYSEARCH_KEY_' + String(suffix),
            account: '',
            dailyQuota: '',
            label: '',
            note: '',
            enabled: true,
          },
        ]
      })
    }

    const fieldError = (index: number, field: string): string | undefined =>
      validation.errors.get('endpoints[' + String(index) + '].' + field)

    const sparkline = (entry: EndpointTelemetry | undefined): unknown => {
      const recent = entry === undefined ? [] : entry.recent
      if (recent.length < 2) return null
      const width = 110
      const height = 22
      let max = 1
      for (const record of recent) if (record.latencyMs > max) max = record.latencyMs
      const points: string[] = []
      for (let index = 0; index < recent.length; index += 1) {
        const record = recent[index]
        if (record === undefined) continue
        const x = (index / (recent.length - 1)) * width
        const y = height - (record.latencyMs / max) * (height - 2) - 1
        points.push(x.toFixed(1) + ',' + y.toFixed(1))
      }
      return h(
        'svg',
        { className: 'axl-spark', viewBox: '0 0 ' + String(width) + ' ' + String(height), 'aria-hidden': 'true' },
        h('polyline', {
          points: points.join(' '),
          fill: 'none',
          stroke: 'currentColor',
          'stroke-width': '1.5',
          'stroke-linecap': 'round',
          opacity: '0.65',
        }),
      )
    }

    const statTile = (label: string, value: string, tone?: string): unknown =>
      h(
        'div',
        { className: 'axl-stat' },
        h('b', { style: tone === undefined ? undefined : { color: tone } }, value),
        h('span', null, label),
      )

    const header = h(
      'div',
      null,
      h('h2', { className: 'axl-title' }, t('title')),
      h('p', { className: 'axl-sub' }, t('subtitle')),
    )

    const issueColor = overview.issues > 0 ? 'var(--axl-bad)' : undefined
    const stats = h(
      'div',
      { className: 'axl-stats' },
      statTile(t('statKeys'), String(overview.keys)),
      statTile(t('statEnabled'), String(overview.enabled)),
      statTile(t('statCalls'), String(overview.calls)),
      statTile(
        t('statSuccess'),
        overview.successRate === undefined ? '-' : String(Math.round(overview.successRate * 100)) + '%',
      ),
      statTile(t('statIssues'), String(overview.issues), issueColor),
    )

    const strategyButtons: unknown[] = []
    for (const option of POOL_STRATEGIES) {
      strategyButtons.push(
        h(
          'button',
          {
            key: option,
            type: 'button',
            'data-on': strategy === option ? '1' : '0',
            'aria-pressed': strategy === option,
            onClick: () => setStrategy(option),
          },
          strategyLabel(t, option),
        ),
      )
    }

    const bar = h(
      'div',
      { className: 'axl-bar' },
      h('span', { className: 'axl-note' }, t('strategy')),
      h('div', { className: 'axl-seg', role: 'group', 'aria-label': t('strategy') }, ...strategyButtons),
      h(
        'button',
        {
          type: 'button',
          className: 'axl-btn',
          onClick: addRow,
          disabled: rows.length >= POOL_LIMITS.maxEndpoints,
        },
        t('add'),
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'axl-btn',
          onClick: () => {
            if (view !== undefined) adopt(view)
          },
          disabled: !dirty,
        },
        t('revert'),
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'axl-btn',
          'data-primary': '1',
          disabled: !dirty || saving || validation.document === undefined,
          onClick: save,
        },
        saving ? t('saving') : dirty ? t('save') : t('saved'),
      ),
    )

    const cards: unknown[] = []
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      if (row === undefined) continue
      const configured = refState.get(row.apiKeyEnv) === true
      const entry = telemetryByEndpoint.get(row.id)
      const health = healthOf(entry, configured, row.enabled)
      const healthLabel =
        health === 'stopped'
          ? t('disabled')
          : health === 'missing'
            ? t('notConfiguredShort')
            : health === 'issue'
              ? t('issue')
              : health === 'watch'
                ? t('watch')
                : health === 'idle'
                  ? t('idle')
                  : t('healthy')
      const healthColor =
        health === 'issue'
          ? 'var(--axl-bad)'
          : health === 'watch' || health === 'missing'
            ? 'var(--axl-warn)'
            : health === 'healthy'
              ? 'var(--axl-ok)'
              : 'var(--axl-muted)'
      const isOpen = expanded === row.uid
      const draft = drafts[row.uid]

      const configuredBits: string[] = []
      if (entry !== undefined) {
        configuredBits.push(t('calls') + ': ' + String(entry.total))
        configuredBits.push(t('successRate') + ': ' + String(Math.round((entry.succeeded / Math.max(1, entry.total)) * 100)) + '%')
        if (entry.latencyEwmaMs !== undefined) configuredBits.push(t('avgLatency') + ': ' + String(entry.latencyEwmaMs) + ' ms')
        if (entry.lastErrorCode !== undefined) configuredBits.push(t('lastError') + ': ' + entry.lastErrorCode)
      }

      const fields = h(
        'div',
        { className: 'axl-grid' },
        h(
          'div',
          { className: 'axl-field' },
          h('label', { htmlFor: 'axl-id-' + String(index) }, t('id')),
          h('input', {
            id: 'axl-id-' + String(index),
            className: 'axl-input',
            'data-bad': fieldError(index, 'id') === undefined ? '0' : '1',
            value: row.id,
            onChange: (event: { target: { value: string } }) => update(index, { id: event.target.value }),
          }),
          fieldError(index, 'id') === undefined ? null : h('div', { className: 'axl-err', role: 'alert' }, fieldError(index, 'id')),
        ),
        h(
          'div',
          { className: 'axl-field' },
          h('label', { htmlFor: 'axl-ref-' + String(index) }, t('reference')),
          h('input', {
            id: 'axl-ref-' + String(index),
            className: 'axl-input',
            'data-bad': fieldError(index, 'apiKeyEnv') === undefined ? '0' : '1',
            value: row.apiKeyEnv,
            onChange: (event: { target: { value: string } }) => update(index, { apiKeyEnv: event.target.value }),
          }),
          fieldError(index, 'apiKeyEnv') === undefined
            ? null
            : h('div', { className: 'axl-err', role: 'alert' }, fieldError(index, 'apiKeyEnv')),
        ),
        h(
          'div',
          { className: 'axl-field' },
          h('label', { htmlFor: 'axl-label-' + String(index) }, t('label')),
          h('input', {
            id: 'axl-label-' + String(index),
            className: 'axl-input',
            'data-bad': fieldError(index, 'label') === undefined ? '0' : '1',
            value: row.label,
            placeholder: t('labelHint'),
            onChange: (event: { target: { value: string } }) => update(index, { label: event.target.value }),
          }),
          fieldError(index, 'label') === undefined ? null : h('div', { className: 'axl-err', role: 'alert' }, fieldError(index, 'label')),
        ),
        h(
          'div',
          { className: 'axl-field' },
          h('label', { htmlFor: 'axl-account-' + String(index) }, t('account')),
          h('input', {
            id: 'axl-account-' + String(index),
            className: 'axl-input',
            'data-bad': fieldError(index, 'account') === undefined ? '0' : '1',
            value: row.account,
            onChange: (event: { target: { value: string } }) => update(index, { account: event.target.value }),
          }),
          fieldError(index, 'account') === undefined
            ? null
            : h('div', { className: 'axl-err', role: 'alert' }, fieldError(index, 'account')),
        ),
        h(
          'div',
          { className: 'axl-field' },
          h('label', { htmlFor: 'axl-quota-' + String(index) }, t('quota')),
          h('input', {
            id: 'axl-quota-' + String(index),
            className: 'axl-input',
            'data-bad': fieldError(index, 'dailyQuota') === undefined ? '0' : '1',
            value: row.dailyQuota,
            inputMode: 'numeric',
            placeholder: '1000',
            onChange: (event: { target: { value: string } }) => update(index, { dailyQuota: event.target.value }),
          }),
          fieldError(index, 'dailyQuota') === undefined
            ? null
            : h('div', { className: 'axl-err', role: 'alert' }, fieldError(index, 'dailyQuota')),
        ),
      )

      const noteField = h(
        'div',
        { className: 'axl-field' },
        h('label', { htmlFor: 'axl-note-' + String(index) }, t('note')),
        h('input', {
          id: 'axl-note-' + String(index),
          className: 'axl-input',
          'data-bad': fieldError(index, 'note') === undefined ? '0' : '1',
          value: row.note,
          placeholder: t('noteHint'),
          onChange: (event: { target: { value: string } }) => update(index, { note: event.target.value }),
        }),
        fieldError(index, 'note') === undefined ? null : h('div', { className: 'axl-err', role: 'alert' }, fieldError(index, 'note')),
      )

      const keyRow = h(
        'div',
        { className: 'axl-actions' },
        h('input', {
          className: 'axl-input',
          style: { flex: '1 1 220px' },
          type: 'password',
          autoComplete: 'off',
          'aria-label': t('apiKey') + ' ' + row.id,
          placeholder: configured ? t('configured') : t('apiKeyHint'),
          value: draft === undefined ? '' : draft.value,
          onChange: (event: { target: { value: string } }) => markKeyDraft(row.uid, { value: event.target.value, done: false }),
        }),
        h(
          'button',
          {
            type: 'button',
            className: 'axl-btn',
            disabled: draft === undefined || draft.value.trim().length === 0 || draft.saving === true,
            onClick: () => saveKey(row),
          },
          draft !== undefined && draft.saving === true ? t('saving') : t('saveKey'),
        ),
        configured
          ? h(
              'button',
              {
                type: 'button',
                className: 'axl-btn',
                'data-danger': '1',
                disabled: draft !== undefined && draft.saving === true,
                onClick: () => removeKey(row),
              },
              t('removeKey'),
            )
          : null,
        h(
          'span',
          { className: 'axl-note', 'aria-live': 'polite' },
          draft !== undefined && draft.error.length > 0
            ? draft.error
            : draft !== undefined && draft.done
              ? t('keySaved')
              : configured
                ? t('configured')
                : t('notConfigured'),
        ),
      )

      const recentRows: unknown[] = []
      const recent = entry === undefined || !isOpen ? [] : entry.recent
      for (let position = 0; position < recent.length; position += 1) {
        const record = recent[position]
        if (record === undefined) continue
        recentRows.push(
          h(
            'tr',
            { key: row.id + '-r' + String(position) },
            h('td', null, formatTime(record.at)),
            h('td', null, record.operation),
            h(
              'td',
              { style: { color: record.ok ? 'var(--axl-ok)' : 'var(--axl-bad)' } },
              record.ok ? t('ok') : t('fail'),
            ),
            h('td', null, String(record.latencyMs) + ' ms'),
            h('td', null, record.code === undefined ? '-' : record.code),
            h('td', null, record.requestId === undefined ? '-' : record.requestId.slice(0, 18)),
          ),
        )
      }

      const details = isOpen
        ? h(
            'div',
            null,
            recentRows.length === 0
              ? h('p', { className: 'axl-note' }, t('noCalls'))
              : h(
                  'div',
                  { className: 'axl-scroll' },
                  h(
                    'table',
                    { className: 'axl-table' },
                    h(
                      'thead',
                      null,
                      h(
                        'tr',
                        null,
                        h('th', { scope: 'col' }, t('time')),
                        h('th', { scope: 'col' }, t('op')),
                        h('th', { scope: 'col' }, t('status')),
                        h('th', { scope: 'col' }, t('latencyMs')),
                        h('th', { scope: 'col' }, t('code')),
                        h('th', { scope: 'col' }, t('requestId')),
                      ),
                    ),
                    h('tbody', null, ...recentRows),
                  ),
                ),
          )
        : null

      cards.push(
        h(
          'section',
          { key: row.uid, className: 'axl-card', 'data-off': row.enabled ? '0' : '1', 'aria-label': row.id },
          h(
            'div',
            { className: 'axl-head' },
            h(
              'div',
              { className: 'axl-who' },
              h(
                'strong',
                null,
                h('span', {
                  className: 'axl-dot',
                  style: { background: configured ? 'var(--axl-ok)' : 'var(--axl-muted)', marginRight: '7px' },
                  'aria-hidden': 'true',
                }),
                row.label.trim().length > 0 ? row.label : row.id,
                row.label.trim().length > 0 ? ' (' + row.id + ')' : '',
              ),
              h(
                'small',
                null,
                row.apiKeyEnv + (row.account.trim().length > 0 ? ' · ' + row.account : ''),
              ),
              h(
                'span',
                { className: 'axl-badge', style: { borderColor: healthColor } },
                h('span', { className: 'axl-dot', style: { background: healthColor }, 'aria-hidden': 'true' }),
                healthLabel,
              ),
            ),
            h(
              'div',
              { className: 'axl-actions' },
              h(
                'label',
                { className: 'axl-switch' },
                h('input', {
                  type: 'checkbox',
                  checked: row.enabled,
                  'aria-label': t('enabled') + ' ' + row.id,
                  onChange: (event: { target: { checked: boolean } }) => update(index, { enabled: event.target.checked }),
                }),
                row.enabled ? t('enabled') : t('disabled'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'axl-btn',
                  onClick: () => setExpanded(isOpen ? '' : row.uid),
                  'aria-expanded': isOpen,
                },
                isOpen ? t('collapse') : t('expand'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'axl-btn',
                  'data-danger': '1',
                  onClick: () => removeRow(row.uid),
                  onBlur: () => setPendingDelete(''),
                },
                pendingDelete === row.uid ? t('confirmRemove') : t('remove'),
              ),
            ),
          ),
          configuredBits.length === 0
            ? null
            : h(
                'div',
                { className: 'axl-metrics' },
                h('span', null, configuredBits.join('  ·  ')),
                sparkline(entry),
              ),
          keyRow,
          fields,
          noteField,
          details,
        ),
      )
    }

    const loading = view === undefined && banner.length === 0
    const body = loading
      ? h('div', { className: 'axl-empty', 'aria-busy': 'true' }, t('loading'))
      : rows.length === 0
        ? h('div', { className: 'axl-empty' }, t('empty'))
        : h('div', { style: { display: 'grid', gap: '12px' } }, ...cards)

    const globalBanner =
      validation.global.length === 0
        ? null
        : h(
            'div',
            { className: 'axl-banner', role: 'alert' },
            h('span', null, t('invalid') + '：' + validation.global.join('；')),
          )

    return h(
      'div',
      { className: 'axl-pool' },
      header,
      banner.length === 0
        ? null
        : h(
            'div',
            { className: 'axl-banner', role: 'alert' },
            h('span', null, banner),
            h('button', { type: 'button', className: 'axl-btn', onClick: load }, t('reload')),
          ),
      stats,
      globalBanner,
      bar,
      body,
      h('p', { className: 'axl-note' }, t('quotaNote')),
    )
  }

  function apply(ctx: ClientContext): void {
    const t = ctx.locale.bind(NS)
    // The shell expects an effect to return its disposer; dropping it leaks the
    // dictionary across a reload and makes the next apply() throw on a re-register.
    ctx.effect(() => {
      const dispose = ctx.locale.register(NS, DICT)
      return typeof dispose === 'function' ? (dispose as () => void) : () => undefined
    }, 'anysearch: dictionaries')
    ctx.effect(() => {
      const style = document.createElement('style')
      style.setAttribute('data-plugin', '@harnessagent/anysearch-loop')
      style.setAttribute('data-plugin-css', 'anysearch-loop')
      style.textContent = CSS
      document.head.appendChild(style)
      return () => style.remove()
    }, 'anysearch: styles')

    ctx.slots.inject('settings.section', () =>
      ctx.slots.register(
        {
          name: 'settings.section',
          id: 'anysearch-loop',
          order: 36,
          label: () => t('nav'),
          locale: NS,
        },
        (props: Record<string, unknown>) => h(SettingsPage, { ...props, ctx }),
      ),
    )
  }

  return { name: 'anysearch-loop', inject: ['slots', 'locale'], apply }
}
