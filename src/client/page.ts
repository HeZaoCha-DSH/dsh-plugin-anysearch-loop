/**
 * Settings page component for the AnySearch key pool.
 *
 * Receives the shell-provided React (never captured at module scope) and the
 * client context through props. All data access goes through the plugin's own
 * same-origin routes. The only timer is one 60 s status refresh that is skipped
 * while a save/probe runs or the document is hidden.
 */

import {
  POOL_LIMITS,
  POOL_STRATEGIES,
  validatePoolDocument,
  type PoolEndpointStatus,
  type PoolFieldError,
  type PoolStrategy,
  type PoolView,
} from '../pool-schema.js'
import type { EndpointTelemetry, TelemetrySnapshot } from '../telemetry.js'
import { DICT, NS } from './i18n.js'
import { nextIdentity } from './identity.js'
import { createNoticeView, type Notice as NoticeItem } from './notice.js'
import {
  formatTime,
  nextUid,
  statusOf,
  strategyLabel,
  toEndpoints,
  toRows,
  type KeyDraft,
  type Row,
  type StatusKind,
  type StatusView,
} from './fields.js'

type Tone = 'success' | 'error' | 'warning' | 'info'

/** Status-poll period; the only timer the browser half ever creates. */
const STATUS_POLL_MS = 60_000

/**
 * The smallest `document` surface the poll needs.
 *
 * Declared locally because the browser half has no DOM typings and must stay
 * importable in Node, where `document` does not exist.
 */
declare const document: { visibilityState?: string } | undefined

/** Structural subset of one `ProbeResult` inside a quota snapshot. */
interface ProbeOutcome {
  endpointId?: unknown
  recovered?: unknown
  skipped?: unknown
  errorCode?: unknown
  message?: unknown
  consumedQuota?: unknown
}

/** Structural subset of one `EndpointQuota` inside a quota snapshot. */
interface SnapshotEndpoint {
  id?: unknown
  enabled?: unknown
  auth?: unknown
  health?: unknown
  consecutiveFailures?: unknown
  lastSuccessAt?: unknown
  lastErrorAt?: unknown
  lastErrorKind?: unknown
  cooldownUntil?: unknown
  latencyEwmaMs?: unknown
}

/** Health values `PoolEndpointStatus` accepts. */
const STATUS_HEALTH: readonly string[] = ['healthy', 'cooldown', 'circuit-open', 'auth-failed', 'exhausted']
/** Credential states `PoolEndpointStatus` accepts. */
const STATUS_AUTH: readonly string[] = ['anonymous', 'credential', 'unavailable']

/**
 * Map one probe-snapshot endpoint to the badge status shape.
 *
 * The response is untrusted like every other HTTP body: an entry with an
 * unknown health or credential state is skipped instead of being shown as a
 * state the page cannot interpret.
 */
function snapshotStatus(entry: SnapshotEndpoint): PoolEndpointStatus | undefined {
  const id = entry.id
  const health = entry.health
  const auth = entry.auth
  if (typeof id !== 'string' || id.length === 0) return undefined
  if (typeof health !== 'string' || !STATUS_HEALTH.includes(health)) return undefined
  if (typeof auth !== 'string' || !STATUS_AUTH.includes(auth)) return undefined
  return {
    endpointId: id,
    enabled: entry.enabled !== false,
    auth: auth as PoolEndpointStatus['auth'],
    health: health as PoolEndpointStatus['health'],
    consecutiveFailures: typeof entry.consecutiveFailures === 'number' ? entry.consecutiveFailures : 0,
    ...(typeof entry.lastSuccessAt === 'string' ? { lastSuccessAt: entry.lastSuccessAt } : {}),
    ...(typeof entry.lastErrorAt === 'string' ? { lastErrorAt: entry.lastErrorAt } : {}),
    ...(typeof entry.lastErrorKind === 'string' ? { lastErrorKind: entry.lastErrorKind } : {}),
    ...(typeof entry.cooldownUntil === 'string' ? { cooldownUntil: entry.cooldownUntil } : {}),
    ...(typeof entry.latencyEwmaMs === 'number' ? { latencyEwmaMs: entry.latencyEwmaMs } : {}),
  }
}

/** Substitute `{name}` placeholders; the locale service may not interpolate. */
function fill(template: string, vars: Record<string, string>): string {
  let text = template
  for (const [name, value] of Object.entries(vars)) text = text.split('{' + name + '}').join(value)
  return text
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


/** Page language: follow the DSH shell, or a choice stored for this page only. */
type Lang = 'auto' | 'zh' | 'en'

/** localStorage key for the page-only language choice. */
const LANG_KEY = 'anysearch-loop.lang'

/** The smallest `localStorage` surface the language switch needs. */
declare const localStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void } | undefined

/** Read the stored language; storage can be missing or throw (privacy modes). */
function readLang(): Lang {
  try {
    const value = typeof localStorage === 'undefined' ? null : localStorage.getItem(LANG_KEY)
    return value === 'zh' || value === 'en' ? value : 'auto'
  } catch {
    return 'auto'
  }
}

/** Persist the language choice; a storage failure only loses the preference. */
function writeLang(value: 'zh' | 'en'): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(LANG_KEY, value)
  } catch {
    // The choice still applies for this session.
  }
}

/** Points of a five-pointed star, used by the inline flag icons. */
function starPoints(cx: number, cy: number, radius: number): string {
  const points: string[] = []
  for (let index = 0; index < 10; index += 1) {
    const r = index % 2 === 0 ? radius : radius * 0.4
    const angle = -Math.PI / 2 + (index * Math.PI) / 5
    points.push((cx + r * Math.cos(angle)).toFixed(2) + ',' + (cy + r * Math.sin(angle)).toFixed(2))
  }
  return points.join(' ')
}

/** Badge kinds in the order the health strip shows them. */
const HEALTH_ORDER: readonly StatusKind[] = ['healthy', 'idle', 'watch', 'missing', 'issue', 'stopped']

/**
 * Build the page component; React is passed in instead of being captured.
 *
 * @param React - shell-provided React surface (createElement/useState/useEffect/useMemo).
 * @returns the settings page component.
 */
export function createSettingsPage(React: ReactLike): (props: Record<string, unknown>) => unknown {
  const h = React.createElement
  const noticeView = createNoticeView({ createElement: h })

  /** Inline SVG flags: Windows does not render regional-indicator emoji. */
  const flag = (code: 'zh' | 'en'): unknown => {
    const box = { width: 18, height: 12, viewBox: '0 0 30 20', 'aria-hidden': 'true' }
    if (code === 'zh') {
      const small = [[10, 2], [12, 4], [12, 7], [10, 9]].map(([x, y], index) =>
        h('polygon', { key: index, points: starPoints(x ?? 0, y ?? 0, 1), fill: '#ffde00' }),
      )
      return h('svg', box, h('rect', { width: 30, height: 20, fill: '#de2910' }), h('polygon', { points: starPoints(5, 5, 3), fill: '#ffde00' }), ...small)
    }
    const stripes = [0, 2, 4, 6, 8, 10, 12].map((row) =>
      h('rect', { key: row, y: (row * 20) / 13, width: 30, height: 20 / 13, fill: '#b22234' }),
    )
    return h('svg', box, h('rect', { width: 30, height: 20, fill: '#fff' }), ...stripes, h('rect', { width: 12, height: 140 / 13, fill: '#3c3b6e' }))
  }

  /** The AnySearch mark: a ring of key segments around a hub (rotation). */
  const brandMark = h(
    'svg',
    { width: 28, height: 28, viewBox: '0 0 28 28', 'aria-hidden': 'true' },
    h('circle', { cx: 14, cy: 14, r: 10, fill: 'none', stroke: 'currentColor', 'stroke-width': 3, 'stroke-dasharray': '12 3.7', 'stroke-linecap': 'round' }),
    h('circle', { cx: 14, cy: 14, r: 3, fill: 'currentColor' }),
  )

  const chevron = h(
    'svg',
    { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
    h('path', { d: 'M4 6l4 4 4-4', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
  )

  function SettingsPage(props: Record<string, unknown>): unknown {
    const ctx = props.ctx as ClientContext
    const shellT = ctx.locale.bind(NS)
    const [lang, setLang] = React.useState<Lang>(readLang)
    /** Page translator: the stored language wins, the shell fills any gap. */
    const t = (key: string, vars?: Record<string, string>): string => {
      const own = lang === 'auto' ? undefined : DICT[lang]?.[key]
      if (own === undefined) return shellT(key, vars)
      return vars === undefined ? own : fill(own, vars)
    }
    const shownLang: 'zh' | 'en' = lang !== 'auto' ? lang : shellT('nav') === DICT.en?.nav ? 'en' : 'zh'
    const [view, setView] = React.useState<PoolView | undefined>(undefined)
    const [telemetry, setTelemetry] = React.useState<TelemetrySnapshot | undefined>(undefined)
    const [rows, setRows] = React.useState<Row[]>([])
    const [strategy, setStrategy] = React.useState<PoolStrategy>('round-robin')
    const [banner, setBanner] = React.useState('')
    const [bannerTone, setBannerTone] = React.useState<Tone>('error')
    const [saving, setSaving] = React.useState(false)
    const [expanded, setExpanded] = React.useState<string>('')
    const [drafts, setDrafts] = React.useState<Record<string, KeyDraft>>({})
    const [keyEditor, setKeyEditor] = React.useState<Record<string, boolean>>({})
    const [advancedOpen, setAdvancedOpen] = React.useState<Record<string, boolean>>({})
    const [callsOpen, setCallsOpen] = React.useState<string>('')
    const [lastProbe, setLastProbe] = React.useState<Record<string, { tone: Tone; text: string; at: string }>>({})
    /** Two-step confirmation token: a row uid (delete) or `key:` + uid (remove key). */
    const [pendingDelete, setPendingDelete] = React.useState<string>('')
    const [pendingDiscard, setPendingDiscard] = React.useState(false)
    /** Row id whose recovery probe is in flight (at most one at a time). */
    const [probingId, setProbingId] = React.useState('')
    const [probingAll, setProbingAll] = React.useState(false)
    const [checkingUpdate, setCheckingUpdate] = React.useState(false)
    const [updateInfo, setUpdateInfo] = React.useState<
      { cur: string; lat: string; url: string; cmd: string } | undefined
    >(undefined)
    const [copiedUpgrade, setCopiedUpgrade] = React.useState(false)
    /**
     * Status learned from a probe response in this session.
     *
     * A probe is the newest evidence there is, so its per-endpoint status wins
     * over the last `GET /pool` snapshot until the next refresh replaces it.
     */
    const [statusOverride, setStatusOverride] = React.useState<Record<string, PoolEndpointStatus>>({})

    const notify = (tone: Tone, message: string): void => {
      setBannerTone(tone)
      setBanner(message)
    }

    const clearNotice = (): void => setBanner('')

    const adopt = (next: PoolView): void => {
      setView(next)
      setRows(toRows(next.endpoints))
      setStrategy(next.strategy)
    }

    /**
     * Adopt the server's revision/credential view without touching row identity.
     *
     * The endpoint list and strategy are the persisted baseline the editor is
     * compared against, so they must move with the revision. Rows keep their
     * uids, so drafts and delete confirmations survive.
     */
    const mergeRefs = (next: PoolView): void => {
      setView((current) => {
        if (current === undefined) return next
        return {
          ...current,
          revision: next.revision,
          strategy: next.strategy,
          endpoints: next.endpoints,
          refs: next.refs,
          warnings: next.warnings,
          status: next.status,
          capabilities: next.capabilities,
        }
      })
    }

    const fetchTelemetry = (): void => {
      void fetch('/api/anysearch-loop/telemetry', { headers: { accept: 'application/json' } })
        .then(async (response) => (response.ok ? ((await response.json()) as TelemetrySnapshot) : undefined))
        .then((snapshot) => setTelemetry(snapshot))
        .catch(() => setTelemetry(undefined))
    }

    const fetchPool = (apply: (next: PoolView) => void): void => {
      void fetch('/api/anysearch-loop/pool', { headers: { accept: 'application/json' } })
        .then(async (response) => {
          if (!response.ok) throw new Error(t('failed') + ' (' + String(response.status) + ')')
          return (await response.json()) as PoolView
        })
        .then(apply)
        .catch((error: unknown) => notify('error', error instanceof Error ? error.message : String(error)))
    }

    const load = (): void => {
      clearNotice()
      fetchPool(adopt)
      fetchTelemetry()
    }

    React.useEffect(() => {
      load()
      return undefined
    }, [])

    /** Refresh baselines/metrics without discarding unsaved row drafts. */
    const refresh = (): void => {
      fetchPool(mergeRefs)
      fetchTelemetry()
    }

    /**
     * Latest in-flight state for the single status poll.
     *
     * The interval closure must survive re-renders, so the guard and the
     * refresh callback are read from this stable holder.
     */
    const poll = React.useMemo(() => ({ busy: false, tick: (): void => undefined }), [])
    poll.busy = saving || probingAll || probingId !== ''
    poll.tick = refresh

    /**
     * The only timer in the browser half: a 60 s status refresh, skipped while
     * a save/probe is in flight and while the document is hidden.
     */
    React.useEffect(() => {
      const handle = setInterval(() => {
        if (poll.busy) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        poll.tick()
      }, STATUS_POLL_MS)
      return () => clearInterval(handle)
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

    /** Compared without row uids: a freshly saved row keeps its editor uid. */
    const dirty = React.useMemo(() => {
      if (view === undefined) return false
      if (strategy !== view.strategy) return true
      return JSON.stringify(toEndpoints(toRows(view.endpoints))) !== JSON.stringify(toEndpoints(rows))
    }, [rows, strategy, view])

    const refState = React.useMemo(() => {
      const map = new Map<string, boolean>()
      const refs = view === undefined ? [] : view.refs
      for (const ref of refs) map.set(ref.name, ref.configured)
      return map
    }, [view])

    /** Persisted rows by id: a recovery probe targets a saved endpoint only. */
    const persistedById = React.useMemo(() => {
      const map = new Map<string, { enabled: boolean }>()
      if (view !== undefined) {
        for (const endpoint of view.endpoints) map.set(endpoint.id, { enabled: endpoint.enabled !== false })
      }
      return map
    }, [view])

    /** A document that exists but carries no rows: only the strategy is overridden. */
    const strategyOnly = view !== undefined && view.strategyOnly === true
    /** Older hosts do not expose the probe route/capability; keep the action disabled. */
    const supportsProbe = view !== undefined && view.capabilities?.includes('probe') === true
    /** Batch probing needs the `{ all: true }` mode of the same route. */
    const supportsProbeAll = view !== undefined && view.capabilities?.includes('probeAll') === true
    /** Manual update check is advertised when the host mounts `/update-check`. */
    const supportsUpdateCheck = view !== undefined && view.capabilities?.includes('updateCheck') === true

    /** Per-endpoint runtime status: the last snapshot overlaid with this session's probes. */
    const statusById = React.useMemo(() => {
      const map = new Map<string, PoolEndpointStatus>()
      if (view !== undefined && view.status !== undefined) {
        for (const entry of view.status) map.set(entry.endpointId, entry)
      }
      for (const [id, entry] of Object.entries(statusOverride)) map.set(id, entry)
      return map
    }, [view, statusOverride])

    /** Rows the host would actually probe: saved, enabled and holding a key. */
    const probeAllTargets = React.useMemo(() => {
      let count = 0
      for (const row of rows) {
        const persisted = persistedById.get(row.id)
        if (persisted === undefined || !persisted.enabled) continue
        if (refState.get(row.apiKeyEnv) === true) count += 1
      }
      return count
    }, [rows, persistedById, refState])

    const canProbeAll = supportsProbeAll && probeAllTargets > 0

    const telemetryByEndpoint = React.useMemo(() => {
      const map = new Map<string, EndpointTelemetry>()
      const endpoints = telemetry === undefined ? [] : telemetry.endpoints
      for (const entry of endpoints) map.set(entry.endpointId, entry)
      return map
    }, [telemetry])

    /** Localized badge label; the existing keys keep the page wording stable. */
    const statusLabel = (kind: StatusKind): string =>
      kind === 'stopped'
        ? t('disabled')
        : kind === 'missing'
          ? t('notConfiguredShort')
          : kind === 'issue'
            ? t('issue')
            : kind === 'watch'
              ? t('watch')
              : kind === 'idle'
                ? t('idle')
                : t('healthy')

    /** Localize a detail token; an unknown code (e.g. `rate_limited`) is shown as-is. */
    const statusDetailLabel = (detail: string): string =>
      detail === 'auth_failed'
        ? t('statusAuthFailed')
        : detail === 'quota_exhausted'
          ? t('statusExhausted')
          : detail === 'circuit_open'
            ? t('statusCircuit')
            : detail === 'cooldown'
              ? t('statusCooldown')
              : detail === 'lastSuccess'
                ? t('lastSuccess')
                : detail === 'lastFailure'
                  ? t('lastFailure')
                  : detail

    /** Tooltip text: why this kind, and when it happened. */
    const statusTitle = (badge: StatusView): string => {
      const parts: string[] = []
      const detail = statusDetailLabel(badge.detail)
      if (detail.length > 0) parts.push(detail)
      if (badge.at !== undefined) parts.push(formatTime(badge.at))
      return parts.join(' · ')
    }

    const badgeOf = (row: Row): StatusView =>
      statusOf(statusById.get(row.id), telemetryByEndpoint.get(row.id), refState.get(row.apiKeyEnv) === true, row.enabled)

    const overview = React.useMemo(() => {
      const counts: Record<StatusKind, number> = { healthy: 0, idle: 0, watch: 0, missing: 0, issue: 0, stopped: 0 }
      for (const row of rows) counts[badgeOf(row).kind] += 1
      const today = telemetry === undefined ? undefined : telemetry.today
      const calls = today === undefined ? 0 : today.calls
      const successRate = today === undefined || today.calls === 0 ? undefined : today.succeeded / today.calls
      return { counts, usable: counts.healthy + counts.idle + counts.watch, calls, successRate }
    }, [rows, statusById, telemetryByEndpoint, telemetry, refState])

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
          if (!uids.has(uid)) next[uid] = draft
        }
        return next
      })
    }

    /** Typed key value for one row, or '' when nothing is pending. */
    const pendingKey = (row: Row): string => {
      const draft = drafts[row.uid]
      return draft === undefined || draft.value.trim().length === 0 ? '' : draft.value
    }

    /**
     * POST one valid pool document without adopting it into the editor.
     *
     * The save flow persists first because the key route only accepts a
     * credential reference that already belongs to a saved endpoint.
     */
    const persistDocument = async (document: NonNullable<typeof validation.document>): Promise<PoolView | undefined> => {
      clearNotice()
      try {
        const response = await fetch('/api/anysearch-loop/pool', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(document),
        })
        if (response.status === 409) {
          // Report the revision that won so the user knows the reloaded document is newer.
          const payload = (await response.json().catch(() => ({}))) as { revision?: unknown }
          const revision =
            typeof payload.revision === 'number' && Number.isSafeInteger(payload.revision)
              ? payload.revision
              : undefined
          notify('warning', fill(t('conflictRevision'), { revision: revision === undefined ? '?' : String(revision) }))
          return undefined
        }
        if (!response.ok) {
          const payload = (await response.json().catch(() => ({}))) as { fields?: PoolFieldError[] }
          const fields = payload.fields === undefined ? [] : payload.fields
          const message = fields.map((field) => field.message).join('; ')
          throw new Error(message.length === 0 ? t('failed') + ' (' + String(response.status) + ')' : message)
        }
        return (await response.json()) as PoolView
      } catch (error) {
        notify('error', error instanceof Error ? error.message : String(error))
        return undefined
      }
    }

    const rowDirty = (row: Row): boolean => {
      if (view === undefined) return true
      const current = view.endpoints.find((endpoint) => endpoint.id === row.id)
      if (current === undefined) return true
      return JSON.stringify(toEndpoints(toRows([current]))) !== JSON.stringify(toEndpoints([row]))
    }

    /**
     * One save for everything: persist the pool when it changed, then write every
     * typed key in order. Pool first, because the key route only accepts a
     * reference that belongs to a saved endpoint.
     */
    const save = (): void => {
      if (view === undefined || saving) return
      const document = validation.document
      if (document === undefined) {
        notify('error', t('invalid'))
        return
      }
      setSaving(true)
      setPendingDiscard(false)
      void (async () => {
        try {
          if (dirty) {
            const next = await persistDocument(document)
            if (next === undefined) return
            mergeRefs(next)
          }
          for (const row of rows) {
            const value = pendingKey(row)
            if (value.length === 0) continue
            if (!(await writeKey(row, value))) {
              notify('error', t('keyFailed'))
              return
            }
          }
          setExpanded('')
          notify('success', t('saved'))
        } finally {
          setSaving(false)
        }
      })()
    }

    /** Write one typed key; on failure the error stays on that row and it reopens. */
    const writeKey = async (row: Row, value: string): Promise<boolean> => {
      markKeyDraft(row.uid, { saving: true, error: '' })
      try {
        const response = await fetch('/api/anysearch-loop/key', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ ref: row.apiKeyEnv, value }),
        })
        if (!response.ok) {
          const payload = (await response.json().catch(() => ({}))) as { fields?: PoolFieldError[]; message?: string }
          const fields = payload.fields === undefined ? [] : payload.fields
          const detail = fields.map((field) => field.message).join('; ')
          throw new Error(detail.length > 0 ? detail : payload.message ?? t('failed') + ' (' + String(response.status) + ')')
        }
        mergeRefs((await response.json()) as PoolView)
        markKeyDraft(row.uid, { value: '', saving: false, done: true, error: '' })
        setKeyEditor((current) => ({ ...current, [row.uid]: false }))
        return true
      } catch (error) {
        markKeyDraft(row.uid, { saving: false, error: error instanceof Error ? error.message : String(error) })
        setExpanded(row.uid)
        return false
      }
    }

    const discard = (): void => {
      if (!pendingDiscard) {
        setPendingDiscard(true)
        return
      }
      setPendingDiscard(false)
      if (view !== undefined) adopt(view)
      setDrafts({})
      setKeyEditor({})
      setExpanded('')
    }

    const removeKey = (row: Row): void => {
      const token = 'key:' + row.uid
      if (pendingDelete !== token) {
        setPendingDelete(token)
        return
      }
      setPendingDelete('')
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

    /** Merge per-endpoint status from a probe snapshot into the session override. */
    const applySnapshotStatus = (entries: readonly SnapshotEndpoint[]): void => {
      const found = new Map<string, PoolEndpointStatus>()
      for (const entry of entries) {
        const status = snapshotStatus(entry)
        if (status !== undefined) found.set(status.endpointId, status)
      }
      if (found.size === 0) return
      setStatusOverride((current) => {
        const next = { ...current }
        for (const [id, status] of found) next[id] = status
        return next
      })
    }

    /** Translate one probe result into the chip/toast text and tone. */
    const describeProbe = (result: ProbeOutcome | undefined): { tone: Tone; text: string } => {
      if (result === undefined) return { tone: 'warning', text: t('probeEmptyResult') }
      const code = typeof result.errorCode === 'string' ? result.errorCode : ''
      const detail = typeof result.message === 'string' ? result.message : ''
      if (result.skipped === true) {
        return {
          tone: 'warning',
          text: [t('probeSkipped'), code, detail].filter((part) => part.length > 0).join(' · ') || t('probeSkipped'),
        }
      }
      const consumed = result.consumedQuota === true
      if (result.recovered === true) {
        return { tone: 'success', text: t('probeRecovered') + ' · ' + t(consumed ? 'probeConsumed' : 'probeFree') }
      }
      return {
        tone: 'error',
        text: [t('probeNotRecovered'), code, detail, t(consumed ? 'probeConsumed' : 'probeFree')]
          .filter((part) => part.length > 0)
          .join(' · '),
      }
    }

    /** Map a failed probe response to the message the page shows (both modes). */
    const probeFailure = async (response: { status: number; json(): Promise<unknown> }): Promise<string> => {
      const payload = (await response.json().catch(() => ({}))) as {
        fields?: PoolFieldError[]
        message?: unknown
        code?: unknown
        error?: unknown
      }
      const fields = payload.fields === undefined ? [] : payload.fields
      const code = typeof payload.code === 'string' ? payload.code : ''
      const detail =
        fields.map((field) => field.message).join('; ') ||
        (typeof payload.message === 'string' ? payload.message : '')
      if (response.status === 404 || response.status === 501) return t('probeUnsupported')
      if (payload.error === 'credential-missing') return t('probeCredentialMissing')
      return [t('probeFailed'), code, detail].filter((part) => part.length > 0).join(' · ') || t('probeFailed')
    }

    /** Attach batch outcomes to their rows as "last probe" chips. */
    const applyProbeChips = (results: readonly ProbeOutcome[]): void => {
      const uidById = new Map<string, string>()
      for (const row of rows) uidById.set(row.id, row.uid)
      const at = new Date().toISOString()
      const chips: Record<string, { tone: Tone; text: string; at: string }> = {}
      for (const result of results) {
        if (typeof result.endpointId !== 'string') continue
        const uid = uidById.get(result.endpointId)
        if (uid === undefined) continue
        const described = describeProbe(result)
        chips[uid] = { tone: described.tone, text: described.text, at }
      }
      setLastProbe((current) => ({ ...current, ...chips }))
    }

    /** POST one probe request and return its snapshot (or the failure text). */
    const postProbe = async (
      body: Record<string, unknown>,
    ): Promise<{ results: ProbeOutcome[] } | { failure: string }> => {
      const response = await fetch('/api/anysearch-loop/probe', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      })
      if (!response.ok) return { failure: await probeFailure(response) }
      const payload = (await response.json().catch(() => ({}))) as {
        snapshot?: { probe?: ProbeOutcome[]; endpoints?: SnapshotEndpoint[] }
      }
      const snapshot = payload.snapshot
      if (snapshot !== undefined && snapshot.endpoints !== undefined) applySnapshotStatus(snapshot.endpoints)
      return { results: snapshot === undefined || snapshot.probe === undefined ? [] : snapshot.probe }
    }

    /**
     * Run one recovery probe for a persisted endpoint. A probe is a real search:
     * a successful probe with non-empty results consumes one chargeable call.
     */
    const probeEndpoint = (row: Row): void => {
      if (probingId !== '' || probingAll || !persistedById.has(row.id)) return
      if (!supportsProbe) {
        notify('warning', t('probeUnsupported'))
        return
      }
      clearNotice()
      setProbingId(row.id)
      void (async () => {
        let described: { tone: Tone; text: string } = { tone: 'error', text: t('probeFailed') }
        try {
          const outcome = await postProbe({ endpointId: row.id })
          described =
            'failure' in outcome
              ? { tone: 'error', text: outcome.failure }
              : describeProbe(outcome.results.find((entry) => entry.endpointId === row.id))
        } catch (error) {
          described = { tone: 'error', text: error instanceof Error ? error.message : String(error) }
        } finally {
          setProbingId('')
        }
        refresh()
        setLastProbe((current) => ({
          ...current,
          [row.uid]: { tone: described.tone, text: described.text, at: new Date().toISOString() },
        }))
        notify(described.tone, described.text)
      })()
    }

    /**
     * Probe every saved, enabled endpoint holding a key with one `{ all: true }`
     * POST; the host selects the targets and bounds the concurrency.
     */
    const probeAll = (): void => {
      if (probingAll || probingId !== '' || saving) return
      if (!supportsProbeAll) {
        notify('warning', t('probeAllUnsupported'))
        return
      }
      if (!canProbeAll) {
        notify('warning', t('probeAllNoTarget'))
        return
      }
      clearNotice()
      setProbingAll(true)
      void (async () => {
        let message = t('probeFailed')
        let tone: Tone = 'error'
        try {
          const outcome = await postProbe({ all: true })
          if ('failure' in outcome) {
            message = outcome.failure
          } else if (outcome.results.length === 0) {
            // Never report "0 ok" for a round that did not actually run.
            message = t('probeEmptyResult')
            tone = 'warning'
          } else {
            let ok = 0
            let fail = 0
            let skip = 0
            for (const result of outcome.results) {
              if (result.skipped === true) skip += 1
              else if (result.recovered === true) ok += 1
              else fail += 1
            }
            message = fill(t('probeAllDone'), { ok: String(ok), fail: String(fail), skip: String(skip) })
            tone = fail > 0 ? 'error' : skip > 0 ? 'warning' : 'success'
            applyProbeChips(outcome.results)
          }
        } catch (error) {
          message = error instanceof Error ? error.message : String(error)
          tone = 'error'
        } finally {
          setProbingAll(false)
        }
        refresh()
        notify(tone, message)
      })()
    }

    const checkUpdate = (): void => {
      if (checkingUpdate) return
      if (!supportsUpdateCheck) {
        notify('warning', t('updateUnsupported'))
        return
      }
      setCheckingUpdate(true)
      setCopiedUpgrade(false)
      void fetch('/api/anysearch-loop/update-check', { headers: { accept: 'application/json' } })
        .then(async (res) => {
          if (res.status === 404 || res.status === 501) return notify('warning', t('updateUnsupported'))
          if (!res.ok) return notify('warning', t('updateFailed'))
          const p = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined
          if (p === undefined || typeof p.currentVersion !== 'string' || typeof p.latestVersion !== 'string' || typeof p.hasUpdate !== 'boolean') {
            return notify('warning', t('updateFailed'))
          }
          if (!p.hasUpdate) {
            setUpdateInfo(undefined)
            return notify('success', fill(t('updateUpToDate'), { version: p.currentVersion }))
          }
          const url = typeof p.releaseUrl === 'string' && p.releaseUrl.startsWith('https://github.com/') ? p.releaseUrl : ''
          const cmd = typeof p.upgradeCommand === 'string' ? p.upgradeCommand : ''
          setUpdateInfo({ cur: p.currentVersion, lat: p.latestVersion, url, cmd })
          notify('info', fill(t('updateAvailable'), { latest: p.latestVersion, current: p.currentVersion }))
        })
        .catch(() => notify('warning', t('updateFailed')))
        .finally(() => setCheckingUpdate(false))
    }

    const copyUpgrade = (): void => {
      if (updateInfo === undefined || updateInfo.cmd.length === 0) return
      const clip = (globalThis as { navigator?: { clipboard?: { writeText?: (s: string) => Promise<void> } } }).navigator?.clipboard
      if (typeof clip?.writeText === 'function') void clip.writeText(updateInfo.cmd).then(() => setCopiedUpgrade(true), () => undefined)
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
      const uid = nextUid()
      setRows((current) => [
        ...current,
        { uid, ...nextIdentity(current), baseURL: '', account: '', dailyQuota: '', priority: '', label: '', note: '', enabled: true },
      ])
      setExpanded(uid)
      setKeyEditor((current) => ({ ...current, [uid]: true }))
    }

    const fieldError = (index: number, field: string): string | undefined =>
      validation.errors.get('endpoints[' + String(index) + '].' + field)

    const sparkline = (entry: EndpointTelemetry | undefined): unknown => {
      const recent = entry === undefined ? [] : entry.recent
      if (recent.length < 2) return null
      const width = 84
      const height = 20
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
        h('polyline', { points: points.join(' '), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round' }),
      )
    }

    const btn = (label: string, onClick: () => void, extra: Record<string, unknown> = {}): unknown =>
      h('button', { type: 'button', className: 'axl-btn', onClick, ...extra }, label)

    /* ------------------------------ header ------------------------------ */

    const langButtons = (['zh', 'en'] as const).map((code) =>
      h(
        'button',
        {
          key: code,
          type: 'button',
          'aria-pressed': shownLang === code ? 'true' : 'false',
          onClick: () => {
            setLang(code)
            writeLang(code)
          },
        },
        flag(code),
        t(code === 'zh' ? 'langZh' : 'langEn'),
      ),
    )

    const header = h(
      'div',
      { className: 'axl-top' },
      h(
        'div',
        null,
        h('div', { className: 'axl-brand' }, brandMark, h('h2', { className: 'axl-title' }, t('title'))),
        h('p', { className: 'axl-sub' }, t('subtitle')),
      ),
      h('div', { className: 'axl-lang', role: 'group', 'aria-label': t('langLabel') }, ...langButtons),
    )

    const total = rows.length
    const healthText = fill(t('healthUsable'), { usable: String(overview.usable), total: String(total) })
    const health =
      total === 0
        ? null
        : h(
            'div',
            { className: 'axl-health' },
            h(
              'div',
              { className: 'axl-health-bar', role: 'img', 'aria-label': healthText },
              ...HEALTH_ORDER.filter((kind) => overview.counts[kind] > 0).map((kind) =>
                h('span', {
                  key: kind,
                  'data-kind': kind,
                  style: { flexGrow: overview.counts[kind] },
                  title: statusLabel(kind) + ' ' + String(overview.counts[kind]),
                }),
              ),
            ),
            h(
              'div',
              { className: 'axl-health-text' },
              h('span', null, healthText),
              h('span', null, h('b', null, String(overview.calls)), t('statCalls')),
              overview.successRate === undefined
                ? null
                : h('span', null, h('b', null, String(Math.round(overview.successRate * 100)) + '%'), t('statSuccess')),
              overview.counts.issue > 0
                ? h('span', { className: 'axl-err' }, h('b', null, String(overview.counts.issue)), t('statIssues'))
                : null,
            ),
          )

    const strategyButtons = POOL_STRATEGIES.map((option) =>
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

    const bar = h(
      'div',
      { className: 'axl-bar' },
      h(
        'div',
        { className: 'axl-bar-group' },
        h('span', { className: 'axl-note' }, t('strategy')),
        h('div', { className: 'axl-seg', role: 'group', 'aria-label': t('strategy') }, ...strategyButtons),
      ),
      h(
        'div',
        { className: 'axl-bar-group' },
        supportsUpdateCheck
          ? btn(checkingUpdate ? t('checkingUpdate') : t('checkUpdate'), checkUpdate, {
              disabled: checkingUpdate,
            })
          : null,
        btn(probingAll ? t('probingAll') : t('probeAll'), probeAll, {
          disabled: !canProbeAll || saving || probingAll || probingId !== '',
          title: supportsProbeAll ? t('probeAllCost') : t('probeAllUnsupported'),
        }),
        btn(t('add'), addRow, { disabled: rows.length >= POOL_LIMITS.maxEndpoints }),
      ),
    )

    const banners: unknown[] = []
    const pushBanner = (key: string, tone: Tone, text: string, role = 'status'): void => {
      banners.push(h('div', { key, className: 'axl-banner', 'data-tone': tone, role }, text))
    }
    if (validation.global.length > 0) pushBanner('invalid', 'error', t('invalid') + ': ' + validation.global.join('; '), 'alert')
    if (strategyOnly) pushBanner('strategy', 'info', t('strategyOnlyHint'))
    if (view !== undefined && view.warnings !== undefined && view.warnings.length > 0) {
      pushBanner('warnings', 'warning', view.warnings.join(' '))
    }
    if (view !== undefined && !supportsProbe) pushBanner('probe', 'info', t('probeUnsupported'))
    if (updateInfo !== undefined) {
      banners.push(
        h(
          'div',
          { key: 'update', className: 'axl-banner', 'data-tone': 'info', role: 'status' },
          h('span', null, fill(t('updateAvailable'), { latest: updateInfo.lat, current: updateInfo.cur })),
          updateInfo.url.length > 0
            ? h('a', { href: updateInfo.url, target: '_blank', rel: 'noopener noreferrer', className: 'axl-btn', 'data-quiet': '1' }, t('updateReleaseNotes'))
            : null,
          updateInfo.cmd.length > 0 ? btn(copiedUpgrade ? t('updateCopied') : t('updateCopyCmd'), copyUpgrade, { 'data-quiet': '1' }) : null,
        ),
      )
    }

    /* ------------------------------- rows ------------------------------- */

    const cards: unknown[] = []
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      if (row === undefined) continue
      const configured = refState.get(row.apiKeyEnv) === true
      const entry = telemetryByEndpoint.get(row.id)
      const badge = badgeOf(row)
      const badgeTitle = statusTitle(badge)
      const isOpen = expanded === row.uid
      const draft = drafts[row.uid]
      const persisted = persistedById.get(row.id)
      const probeState = lastProbe[row.uid]
      const hasLabel = row.label.trim().length > 0

      const metricBits: string[] = []
      if (entry !== undefined && entry.total > 0) {
        metricBits.push(String(entry.total) + ' ' + t('calls'))
        metricBits.push(String(Math.round((entry.succeeded / entry.total) * 100)) + '%')
        if (entry.latencyEwmaMs !== undefined) metricBits.push(String(entry.latencyEwmaMs) + ' ms')
      }

      const inputField = (
        key: string,
        label: string,
        value: string,
        onChange: (value: string) => void,
        hint?: string,
        numeric = false,
        placeholder = '',
      ): unknown => {
        const error = fieldError(index, key)
        return h(
          'div',
          { className: 'axl-field' },
          h('label', { htmlFor: 'axl-' + key + '-' + String(index) }, label),
          h('input', {
            id: 'axl-' + key + '-' + String(index),
            className: 'axl-input',
            'data-bad': error === undefined ? '0' : '1',
            value,
            placeholder,
            ...(numeric ? { inputMode: 'numeric' } : {}),
            'aria-describedby': 'axl-' + key + '-hint-' + String(index),
            'aria-invalid': error === undefined ? 'false' : 'true',
            onChange: (event: { target: { value: string } }) => onChange(event.target.value),
          }),
          error === undefined
            ? h('small', { className: 'axl-hint', id: 'axl-' + key + '-hint-' + String(index) }, hint ?? '')
            : h('div', { className: 'axl-err', role: 'alert', id: 'axl-' + key + '-hint-' + String(index) }, error),
        )
      }

      const keyEditing = keyEditor[row.uid] === true || !configured
      const keyMessage =
        draft !== undefined && draft.error.length > 0
          ? draft.error
          : configured
            ? t('configured')
            : t('notConfigured')
      const keyField = h(
        'div',
        { className: 'axl-field' },
        h('label', { htmlFor: 'axl-key-' + String(index) }, t('apiKey')),
        h(
          'div',
          { className: 'axl-actions' },
          keyEditing
            ? h('input', {
                id: 'axl-key-' + String(index),
                className: 'axl-input',
                style: { flex: '1 1 200px' },
                type: 'password',
                autoComplete: 'off',
                'aria-label': t('apiKey') + ' ' + row.id,
                placeholder: configured ? t('keyConfiguredHint') : t('apiKeyHint'),
                value: draft === undefined ? '' : draft.value,
                onChange: (event: { target: { value: string } }) =>
                  markKeyDraft(row.uid, { value: event.target.value, done: false, error: '' }),
              })
            : null,
          keyEditing && configured
            ? btn(t('keepKey'), () => {
                setKeyEditor((current) => ({ ...current, [row.uid]: false }))
                markKeyDraft(row.uid, { value: '', error: '' })
              })
            : null,
          keyEditing ? null : btn(t('replaceKey'), () => setKeyEditor((current) => ({ ...current, [row.uid]: true }))),
        ),
        h('small', { className: draft !== undefined && draft.error.length > 0 ? 'axl-err' : 'axl-hint', 'aria-live': 'polite' }, keyMessage),
      )

      const routing = h(
        'details',
        {
          className: 'axl-group',
          open: advancedOpen[row.uid] === true,
          onToggle: (event: { target: { open?: boolean } }) =>
            setAdvancedOpen((current) => ({ ...current, [row.uid]: event.target.open === true })),
        },
        h('summary', null, t('groupRouting')),
        h(
          'div',
          { className: 'axl-group-body' },
          h(
            'div',
            { className: 'axl-grid' },
            inputField('account', t('account'), row.account, (value) => update(index, { account: value }), t('accountHint')),
            inputField('dailyQuota', t('quota'), row.dailyQuota, (value) => update(index, { dailyQuota: value }), t('quotaHint'), true, '1000'),
            inputField('priority', t('priority'), row.priority, (value) => update(index, { priority: value }), t('priorityHint'), true, '0'),
            inputField('baseURL', t('baseURL'), row.baseURL, (value) => update(index, { baseURL: value }), t('baseURLHint'), false, 'https://api.anysearch.com'),
          ),
          inputField('note', t('note'), row.note, (value) => update(index, { note: value }), t('noteHint')),
        ),
      )

      const recentRows: unknown[] = []
      const recent = entry === undefined || callsOpen !== row.uid ? [] : entry.recent
      for (let position = 0; position < recent.length; position += 1) {
        const record = recent[position]
        if (record === undefined) continue
        recentRows.push(
          h(
            'tr',
            { key: row.id + '-r' + String(position) },
            h('td', null, formatTime(record.at)),
            h('td', null, record.operation),
            h('td', { 'data-ok': record.ok ? '1' : '0' }, record.ok ? t('ok') : t('fail')),
            h('td', null, String(record.latencyMs) + ' ms'),
            h('td', null, record.code === undefined ? '-' : record.code),
            h('td', null, record.requestId === undefined ? '-' : record.requestId.slice(0, 18)),
          ),
        )
      }
      const callsTable =
        callsOpen !== row.uid
          ? null
          : recentRows.length === 0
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
                      ...['time', 'op', 'status', 'latencyMs', 'code', 'requestId'].map((key) => h('th', { key, scope: 'col' }, t(key))),
                    ),
                  ),
                  h('tbody', null, ...recentRows),
                ),
              )

      const diagnostics = h(
        'div',
        { className: 'axl-section' },
        h('p', { className: 'axl-section-title' }, t('groupDiagnostics')),
        h(
          'div',
          { className: 'axl-actions' },
          btn(probingId === row.id ? t('probing') : t('probe'), () => probeEndpoint(row), {
            disabled: probingId !== '' || probingAll || persisted === undefined || !persisted.enabled || !supportsProbe,
            title: supportsProbe ? t('probeCost') : t('probeUnsupported'),
          }),
          btn(callsOpen === row.uid ? t('hideCalls') : t('showCalls'), () => setCallsOpen(callsOpen === row.uid ? '' : row.uid), {
            'aria-expanded': callsOpen === row.uid,
          }),
        ),
        h('p', { className: 'axl-hint' }, t('probeCost') + ' ' + t('probeNotCounted')),
        h('p', { className: 'axl-hint', title: t('systemIdHint') }, t('id') + ': ' + row.id + '    ' + t('reference') + ': ' + row.apiKeyEnv),
        callsTable,
      )

      const danger = h(
        'div',
        { className: 'axl-danger' },
        h('p', { className: 'axl-section-title' }, t('dangerZone')),
        configured
          ? btn(pendingDelete === 'key:' + row.uid ? t('confirmRemoveKey') : t('removeKey'), () => removeKey(row), {
              'data-danger': '1',
              disabled: draft !== undefined && draft.saving,
              onBlur: () => setPendingDelete(''),
            })
          : null,
        btn(pendingDelete === row.uid ? t('confirmRemove') : t('remove'), () => removeRow(row.uid), {
          'data-danger': '1',
          onBlur: () => setPendingDelete(''),
        }),
      )

      const probeTone = probeState === undefined ? undefined : probeState.tone === 'info' ? 'warning' : probeState.tone
      cards.push(
        h(
          'section',
          {
            key: row.uid,
            className: 'axl-row',
            'data-off': row.enabled ? '0' : '1',
            'data-expanded': isOpen ? '1' : '0',
            'aria-label': row.id,
          },
          h(
            'div',
            { className: 'axl-row-head' },
            h('span', { className: 'axl-dot', 'data-kind': badge.kind, 'aria-hidden': 'true' }),
            h(
              'div',
              { className: 'axl-who' },
              h('strong', null, hasLabel ? row.label : row.id),
              h(
                'div',
                { className: 'axl-meta' },
                hasLabel ? h('small', null, row.id) : null,
                row.account.trim().length > 0 ? h('small', null, row.account) : null,
                h(
                  'span',
                  {
                    className: 'axl-badge axl-status',
                    'data-kind': badge.kind,
                    title: badgeTitle.length === 0 ? undefined : badgeTitle,
                  },
                  statusLabel(badge.kind),
                  badge.at === undefined ? null : h('span', { className: 'axl-status-detail' }, formatTime(badge.at)),
                ),
                rowDirty(row) ? h('span', { className: 'axl-unsaved' }, t('unsaved')) : null,
                probeState === undefined
                  ? null
                  : h(
                      'span',
                      { className: 'axl-badge', 'data-tone': probeTone, title: probeState.text },
                      (probeState.tone === 'success'
                        ? t('probeRecentSuccess')
                        : probeState.tone === 'warning'
                          ? t('probeSkipped')
                          : t('probeRecentFail')) +
                        ' ' +
                        formatTime(probeState.at),
                    ),
              ),
            ),
            metricBits.length === 0
              ? null
              : h('div', { className: 'axl-metrics' }, h('span', null, metricBits.join(' · ')), sparkline(entry)),
            h(
              'div',
              { className: 'axl-row-actions' },
              h(
                'label',
                { className: 'axl-switch', title: row.enabled ? t('enabled') : t('disabled') },
                h('input', {
                  type: 'checkbox',
                  checked: row.enabled,
                  'aria-label': t('enabled') + ' ' + row.id,
                  onChange: (event: { target: { checked: boolean } }) => update(index, { enabled: event.target.checked }),
                }),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'axl-btn axl-chevron',
                  'data-quiet': '1',
                  onClick: () => setExpanded(isOpen ? '' : row.uid),
                  'aria-expanded': isOpen ? 'true' : 'false',
                  'aria-controls': 'axl-form-' + row.uid,
                },
                isOpen ? t('collapse') : t('expand'),
                chevron,
              ),
            ),
          ),
          isOpen
            ? h(
                'div',
                { className: 'axl-panel', id: 'axl-form-' + row.uid },
                h(
                  'div',
                  { className: 'axl-grid' },
                  inputField('label', t('label'), row.label, (value) => update(index, { label: value }), t('labelHint')),
                  keyField,
                ),
                routing,
                diagnostics,
                danger,
              )
            : null,
        ),
      )
    }

    /* --------------------------- page assembly --------------------------- */

    const loading = view === undefined && banner.length === 0
    const body = loading
      ? h('div', { className: 'axl-empty', 'aria-busy': 'true' }, t('loading'))
      : rows.length === 0
        ? h('div', { className: 'axl-empty' }, t(strategyOnly ? 'strategyOnly' : 'empty'))
        : h('div', { className: 'axl-list' }, ...cards)

    let changes = view !== undefined && strategy !== view.strategy ? 1 : 0
    let keysPending = 0
    for (const row of rows) {
      const typed = pendingKey(row).length > 0
      if (typed) keysPending += 1
      if (typed || rowDirty(row)) changes += 1
    }
    if (view !== undefined) {
      for (const endpoint of view.endpoints) if (!rows.some((row) => row.id === endpoint.id)) changes += 1
    }
    const showSaveBar = view !== undefined && (dirty || keysPending > 0)
    const saveBar = !showSaveBar
      ? null
      : h(
          'div',
          { className: 'axl-savebar', role: 'region', 'aria-label': t('save') },
          h(
            'span',
            { 'aria-live': 'polite' },
            validation.document === undefined
              ? t('invalid')
              : fill(t('unsavedCount'), { count: String(changes) }) +
                  (keysPending > 0 ? fill(t('unsavedKeys'), { count: String(keysPending) }) : ''),
          ),
          btn(pendingDiscard ? t('confirmDiscard') : t('discard'), discard, {
            disabled: saving,
            onBlur: () => setPendingDiscard(false),
          }),
          btn(saving ? t('saving') : t('save'), save, {
            'data-primary': '1',
            disabled: saving || validation.document === undefined,
          }),
        )

    const noticeItems: NoticeItem[] =
      banner.length === 0
        ? []
        : [
            {
              id: 'main',
              tone: bannerTone,
              label:
                bannerTone === 'success'
                  ? t('ok')
                  : bannerTone === 'warning'
                    ? t('watch')
                    : bannerTone === 'info'
                      ? t('noticeDismiss')
                      : t('fail'),
              message: banner,
              ...(bannerTone === 'error' || bannerTone === 'warning'
                ? { action: { label: t('reload'), onClick: load } }
                : {}),
            },
          ]
    const notice = noticeItems.length === 0 ? null : noticeView({ notices: noticeItems, onDismiss: () => clearNotice() })

    const about = h(
      'details',
      { className: 'axl-group axl-about' },
      h('summary', null, t('aboutTitle')),
      h(
        'ul',
        null,
        h('li', null, t('quotaNote')),
        h('li', null, t('probeCost')),
        h('li', null, t('probeNotCounted')),
        supportsProbeAll ? h('li', null, t('autoRetryHint')) : null,
      ),
    )

    return h(
      'div',
      { className: 'axl-pool', 'data-dirty': showSaveBar ? '1' : '0', lang: shownLang === 'zh' ? 'zh-CN' : 'en' },
      header,
      health,
      bar,
      ...banners,
      body,
      about,
      saveBar,
      notice,
    )
  }

  return SettingsPage
}
