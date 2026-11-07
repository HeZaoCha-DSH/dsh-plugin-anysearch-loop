/**
 * Browser half: the AnySearch key-pool settings page.
 *
 * Built by scripts/build-client.mjs into one client.js ModuleLoader bundle: the
 * shell provides react, nothing else is needed, and there is no client build
 * toolchain beyond tsc.
 *
 * Performance contract (enforced by test/unit/client-lint.test.ts):
 *   - no polling: exactly one GET on mount and one POST per save, no recurring
 *     timers or event streams (the budget test greps the built bundle);
 *   - derived data goes through useMemo;
 *   - no inline images, no secrets, no full URLs.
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

/**
 * Minimal DOM surface used by the style injection.
 *
 * The host tsconfig has no DOM lib (this package is a Node plugin), so the few
 * browser globals the page touches are declared structurally here instead of
 * widening the whole project to `lib: ["dom"]`.
 */
declare const document: {
  createElement(tag: string): {
    setAttribute(name: string, value: string): void
    textContent: string
    remove(): void
  }
  head: { appendChild(node: unknown): unknown }
}

/** Locale namespace of this page. */
export const NS = 'settings.anysearchLoop'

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
    subtitle: '按顺序轮询多个 API key。这里只填凭据引用名，密钥值保存在 DSH 凭据库。',
    strategy: '轮询策略',
    roundRo: '轮流',
    leastUsed: '用得少的优先',
    latency: '延迟低的优先',
    id: 'id',
    reference: '凭据引用名',
    account: '账号',
    quota: '每日额度',
    remove: '删除',
    add: '新增端点',
    save: '保存',
    saving: '保存中',
    saved: '已保存',
    revert: '还原',
    empty: '还没有配置端点，当前使用匿名配额。',
    configured: '凭据已配置',
    anonymous: '凭据库中没有该引用，将按匿名配额运行',
    quotaNote: '每日剩余是本地估算；只有 HTTP 402 是权威耗尽。',
    conflict: '配置已被其他窗口修改，请重新载入。',
    reload: '重新载入',
    failed: '请求失败',
    limit: '最多 32 个端点',
  },
  en: {
    nav: 'AnySearch keys',
    title: 'AnySearch key pool',
    subtitle: 'Rotate several API keys. Only credential references live here; key material stays in the DSH credential store.',
    strategy: 'Strategy',
    roundRo: 'Round robin',
    leastUsed: 'Least used',
    latency: 'Lowest latency',
    id: 'id',
    reference: 'Credential reference',
    account: 'Account',
    quota: 'Daily quota',
    remove: 'Remove',
    add: 'Add endpoint',
    save: 'Save',
    saving: 'Saving',
    saved: 'Saved',
    revert: 'Discard',
    empty: 'No endpoint configured yet; the plugin runs on the anonymous quota.',
    configured: 'Credential configured',
    anonymous: 'Reference not in the credential store; this endpoint runs anonymously',
    quotaNote: 'Daily remaining is a local estimate; only HTTP 402 is authoritative exhaustion.',
    conflict: 'The pool was changed in another window. Reload to continue.',
    reload: 'Reload',
    failed: 'Request failed',
    limit: 'At most 32 endpoints',
  },
}

const CSS = [
  '.axl-pool{display:flex;flex-direction:column;gap:14px;font:inherit;color:inherit}',
  '.axl-title{margin:0;font-size:18px;font-weight:600}',
  '.axl-sub{margin:2px 0 0;opacity:.72;font-size:12px;line-height:1.5}',
  '.axl-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
  '.axl-seg{display:inline-flex;border:1px solid var(--dsh-border,#444);border-radius:8px;overflow:hidden}',
  '.axl-seg button{appearance:none;border:0;background:transparent;color:inherit;padding:6px 10px;font:inherit;cursor:pointer;opacity:.75}',
  '.axl-seg button[data-on="1"]{background:var(--dsh-accent-soft,rgba(120,140,255,.18));opacity:1;font-weight:600}',
  '.axl-btn{appearance:none;border:1px solid var(--dsh-border,#444);background:transparent;color:inherit;padding:6px 12px;border-radius:8px;font:inherit;cursor:pointer}',
  '.axl-btn:disabled{opacity:.45;cursor:default}',
  '.axl-btn[data-primary="1"]{border-color:var(--dsh-accent,#6b7cff);background:var(--dsh-accent-soft,rgba(120,140,255,.18));font-weight:600}',
  '.axl-table{width:100%;border-collapse:collapse;font-size:13px}',
  '.axl-table th{text-align:left;font-weight:600;opacity:.72;padding:6px 8px;border-bottom:1px solid var(--dsh-border,#444)}',
  '.axl-table td{padding:6px 8px;border-bottom:1px solid var(--dsh-border-weak,rgba(255,255,255,.08));vertical-align:top}',
  '.axl-input{width:100%;box-sizing:border-box;background:transparent;border:1px solid var(--dsh-border,#444);border-radius:6px;color:inherit;font:inherit;padding:4px 6px}',
  '.axl-input[data-bad="1"]{border-color:var(--dsh-danger,#e5534b)}',
  '.axl-err{color:var(--dsh-danger,#e5534b);font-size:12px;margin-top:4px}',
  '.axl-dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:6px}',
  '.axl-note{opacity:.66;font-size:12px;line-height:1.6}',
  '.axl-empty{padding:18px;border:1px dashed var(--dsh-border,#444);border-radius:10px;opacity:.8;font-size:13px}',
  '.axl-banner{padding:8px 12px;border-radius:8px;background:var(--dsh-danger-soft,rgba(229,83,75,.14));font-size:13px;display:flex;gap:10px;align-items:center}',
].join('')

interface Row {
  key: string
  id: string
  apiKeyEnv: string
  account: string
  dailyQuota: string
}

function toRows(endpoints: readonly PoolEndpoint[]): Row[] {
  const rows: Row[] = []
  for (let index = 0; index < endpoints.length; index += 1) {
    const endpoint = endpoints[index]
    if (endpoint === undefined) continue
    rows.push({
      key: 'row-' + String(index) + '-' + endpoint.id,
      id: endpoint.id,
      apiKeyEnv: endpoint.apiKeyEnv,
      account: endpoint.account ?? '',
      dailyQuota: endpoint.dailyQuota === undefined ? '' : String(endpoint.dailyQuota),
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
    endpoints.push(entry)
  }
  return endpoints
}

function strategyLabel(t: (key: string) => string, strategy: PoolStrategy): string {
  if (strategy === 'round-robin') return t('roundRo')
  if (strategy === 'least-used') return t('leastUsed')
  return t('latency')
}

/** Build the page component; react is passed in instead of being captured. */
export function createPlugin(React: ReactLike) {
  const h = React.createElement

  function SettingsPage(props: Record<string, unknown>): unknown {
    const ctx = props.ctx as ClientContext
    const t = ctx.locale.bind(NS)
    const [view, setView] = React.useState<PoolView | undefined>(undefined)
    const [rows, setRows] = React.useState<Row[]>([])
    const [strategy, setStrategy] = React.useState<PoolStrategy>('round-robin')
    const [banner, setBanner] = React.useState('')
    const [saving, setSaving] = React.useState(false)

    const adopt = (next: PoolView): void => {
      setView(next)
      setRows(toRows(next.endpoints))
      setStrategy(next.strategy)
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
      if (!result.ok) {
        for (const field of result.fields) errors.set(field.path, field.message)
      }
      return { errors, document: result.ok ? result.document : undefined }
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
          if (next === undefined) return
          adopt(next)
        })
        .catch((error: unknown) => setBanner(error instanceof Error ? error.message : String(error)))
        .finally(() => setSaving(false))
    }

    const update = (index: number, patch: Partial<Row>): void => {
      setRows((current) => current.map((row, position) => (position === index ? { ...row, ...patch } : row)))
    }

    const removeRow = (index: number): void => {
      setRows((current) => current.filter((_row, position) => position !== index))
    }

    const addRow = (): void => {
      setRows((current) => [
        ...current,
        { key: 'new-' + String(current.length), id: '', apiKeyEnv: '', account: '', dailyQuota: '' },
      ])
    }

    const header = h(
      'div',
      null,
      h('h2', { className: 'axl-title' }, t('title')),
      h('p', { className: 'axl-sub' }, t('subtitle')),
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
      dirty
        ? h(
            'button',
            {
              type: 'button',
              className: 'axl-btn',
              onClick: () => {
                if (view !== undefined) adopt(view)
              },
            },
            t('revert'),
          )
        : null,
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

    const body = ((): unknown => {
      if (rows.length === 0) return h('div', { className: 'axl-empty' }, t('empty'))
      const trs: unknown[] = []
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index]
        if (row === undefined) continue
        const idError = validation.errors.get('endpoints[' + String(index) + '].id')
        const refError = validation.errors.get('endpoints[' + String(index) + '].apiKeyEnv')
        const accountError = validation.errors.get('endpoints[' + String(index) + '].account')
        const quotaError = validation.errors.get('endpoints[' + String(index) + '].dailyQuota')
        const known = refState.get(row.apiKeyEnv.trim())
        const cell = (value: string, label: string, error: string | undefined, onChange: (next: string) => void): unknown =>
          h(
            'td',
            null,
            h('input', {
              className: 'axl-input',
              'data-bad': error === undefined ? '0' : '1',
              value,
              'aria-label': label,
              onChange: (event: { target: { value: string } }) => onChange(event.target.value),
            }),
            error === undefined ? null : h('div', { className: 'axl-err', role: 'alert' }, error),
          )
        trs.push(
          h(
            'tr',
            { key: row.key },
            cell(row.id, t('id'), idError, (next) => update(index, { id: next })),
            h(
              'td',
              null,
              h('input', {
                className: 'axl-input',
                'data-bad': refError === undefined ? '0' : '1',
                value: row.apiKeyEnv,
                placeholder: 'ANYSEARCH_KEY_1',
                'aria-label': t('reference'),
                onChange: (event: { target: { value: string } }) => update(index, { apiKeyEnv: event.target.value }),
              }),
              refError === undefined ? null : h('div', { className: 'axl-err', role: 'alert' }, refError),
              h(
                'div',
                { className: 'axl-note' },
                h('span', {
                  className: 'axl-dot',
                  style: { background: known === true ? '#3fb950' : '#8b949e' },
                  'aria-hidden': 'true',
                }),
                known === true ? t('configured') : t('anonymous'),
              ),
            ),
            cell(row.account, t('account'), accountError, (next) => update(index, { account: next })),
            cell(row.dailyQuota, t('quota'), quotaError, (next) => update(index, { dailyQuota: next })),
            h(
              'td',
              null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'axl-btn',
                  'aria-label': t('remove') + ' ' + (row.id.length > 0 ? row.id : String(index + 1)),
                  onClick: () => removeRow(index),
                },
                t('remove'),
              ),
            ),
          ),
        )
      }
      return h(
        'table',
        { className: 'axl-table' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { scope: 'col' }, t('id')),
            h('th', { scope: 'col' }, t('reference')),
            h('th', { scope: 'col' }, t('account')),
            h('th', { scope: 'col' }, t('quota')),
            h('th', { scope: 'col', 'aria-label': t('remove') }),
          ),
        ),
        h('tbody', null, ...trs),
      )
    })()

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
      bar,
      body,
      h(
        'div',
        { className: 'axl-bar' },
        h(
          'button',
          {
            type: 'button',
            className: 'axl-btn',
            disabled: rows.length >= POOL_LIMITS.maxEndpoints,
            onClick: addRow,
          },
          t('add'),
        ),
        h('span', { className: 'axl-note' }, t('limit')),
      ),
      h('p', { className: 'axl-note' }, t('quotaNote')),
    )
  }

  function apply(ctx: ClientContext): void {
    const t = ctx.locale.bind(NS)
    ctx.effect(() => {
      ctx.locale.register(NS, DICT)
    }, 'anysearch: dictionaries')
    ctx.effect(() => {
      const style = document.createElement('style')
      style.setAttribute('data-plugin', 'anysearch-loop')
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
