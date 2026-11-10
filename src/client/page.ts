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
  type PoolEndpoint,
  type PoolEndpointStatus,
  type PoolFieldError,
  type PoolStrategy,
  type PoolView,
} from '../pool-schema.js'
import type { EndpointTelemetry, TelemetrySnapshot } from '../telemetry.js'
import { NS } from './i18n.js'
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

/**
 * Build the page component; React is passed in instead of being captured.
 *
 * @param React - shell-provided React surface (createElement/useState/useEffect/useMemo).
 * @returns the settings page component.
 */
export function createSettingsPage(React: ReactLike): (props: Record<string, unknown>) => unknown {
  const h = React.createElement
  const noticeView = createNoticeView({ createElement: h })

    function SettingsPage(props: Record<string, unknown>): unknown {
    const ctx = props.ctx as ClientContext
    const t = ctx.locale.bind(NS)
    const [view, setView] = React.useState<PoolView | undefined>(undefined)
    const [telemetry, setTelemetry] = React.useState<TelemetrySnapshot | undefined>(undefined)
    const [rows, setRows] = React.useState<Row[]>([])
    const [strategy, setStrategy] = React.useState<PoolStrategy>('round-robin')
    const [banner, setBanner] = React.useState('')
    const [bannerTone, setBannerTone] = React.useState<Tone>('error')
    const [saving, setSaving] = React.useState(false)
    const [savingUid, setSavingUid] = React.useState('')
    const [expanded, setExpanded] = React.useState<string>('')
    const [drafts, setDrafts] = React.useState<Record<string, KeyDraft>>({})
    const [keyEditor, setKeyEditor] = React.useState<Record<string, boolean>>({})
    const [advancedOpen, setAdvancedOpen] = React.useState<Record<string, boolean>>({})
    const [technicalOpen, setTechnicalOpen] = React.useState<Record<string, boolean>>({})
    const [callsOpen, setCallsOpen] = React.useState<string>('')
    const [lastProbe, setLastProbe] = React.useState<Record<string, { tone: Tone; text: string; at: string }>>({})
    const [pendingDelete, setPendingDelete] = React.useState<string>('')
    const [pendingCancel, setPendingCancel] = React.useState<string>('')
    /** Row id whose recovery probe is in flight (at most one at a time). */
    const [probingId, setProbingId] = React.useState('')
    /** True while the one-click batch probe is running. */
    const [probingAll, setProbingAll] = React.useState(false)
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
     * compared against, so they must move with the revision: after a key write
     * that first persisted the draft, the page is no longer "dirty" merely
     * because the old baseline was stale. Rows keep their uids, so drafts and
     * delete confirmations survive.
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

    const load = (): void => {
      clearNotice()
      void fetch('/api/anysearch-loop/pool', { headers: { accept: 'application/json' } })
        .then(async (response) => {
          if (!response.ok) throw new Error(t('failed') + ' (' + String(response.status) + ')')
          return (await response.json()) as PoolView
        })
        .then(adopt)
        .catch((error: unknown) => notify('error', error instanceof Error ? error.message : String(error)))
      void fetch('/api/anysearch-loop/telemetry', { headers: { accept: 'application/json' } })
        .then(async (response) => (response.ok ? ((await response.json()) as TelemetrySnapshot) : undefined))
        .then((snapshot) => setTelemetry(snapshot))
        .catch(() => setTelemetry(undefined))
    }

    React.useEffect(() => {
      load()
      return undefined
    }, [])

    /** Refresh baselines/metrics without discarding unsaved row drafts. */
    const refresh = (): void => {
      void fetch('/api/anysearch-loop/pool', { headers: { accept: 'application/json' } })
        .then(async (response) => {
          if (!response.ok) throw new Error(t('failed') + ' (' + String(response.status) + ')')
          return (await response.json()) as PoolView
        })
        .then((next) => mergeRefs(next))
        .catch((error: unknown) => notify('error', error instanceof Error ? error.message : String(error)))
      void fetch('/api/anysearch-loop/telemetry', { headers: { accept: 'application/json' } })
        .then(async (response) => (response.ok ? ((await response.json()) as TelemetrySnapshot) : undefined))
        .then((snapshot) => setTelemetry(snapshot))
        .catch(() => setTelemetry(undefined))
    }

    /**
     * Latest in-flight state for the single status poll.
     *
     * The interval closure must survive re-renders (one interval per render
     * would leak timers), so the guard and the refresh callback are read from
     * this stable holder instead of a stale render snapshot.
     */
    const poll = React.useMemo(() => ({ busy: false, tick: (): void => undefined }), [])
    poll.busy = saving || savingUid !== '' || probingAll || probingId !== ''
    poll.tick = refresh

    /**
     * The only timer in the browser half: a 60 s status refresh.
     *
     * Skipped while a save/probe is in flight (that flow refreshes itself) and
     * while the document is hidden, so a background tab costs nothing. The
     * cleanup clears it; there is no other timer and no event stream.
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

    /**
     * Persisted rows by id: a recovery probe targets a saved endpoint, so rows
     * that exist only in the editor cannot be probed yet.
     */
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

    /**
     * Per-endpoint runtime status: the last `GET /pool` snapshot overlaid with
     * whatever a probe response in this session proved most recently.
     */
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

    const statusColor = (kind: StatusKind): string =>
      kind === 'issue'
        ? 'var(--axl-bad)'
        : kind === 'watch' || kind === 'missing'
          ? 'var(--axl-warn)'
          : kind === 'healthy'
            ? 'var(--axl-ok)'
            : 'var(--axl-muted)'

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

    const overview = React.useMemo(() => {
      let enabled = 0
      for (const row of rows) if (row.enabled) enabled += 1
      let issues = 0
      for (const row of rows) {
        const badge = statusOf(
          statusById.get(row.id),
          telemetryByEndpoint.get(row.id),
          refState.get(row.apiKeyEnv) === true,
          row.enabled,
        )
        if (badge.kind === 'issue') issues += 1
      }
      const today = telemetry === undefined ? undefined : telemetry.today
      const calls = today === undefined ? 0 : today.calls
      const successRate =
        today === undefined || today.calls === 0 ? undefined : today.succeeded / today.calls
      return { keys: rows.length, enabled, issues, calls, successRate }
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

    /**
     * POST one valid pool document without adopting it into the editor.
     *
     * Used by the normal save button (which then adopts the response) and by the
     * key flow, which must persist a newly added row before the server accepts
     * its credential reference, while keeping the user's unsaved draft intact.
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
          // Report the revision that won so the user knows the reloaded document
          // is newer, not merely "someone changed something".
          const payload = (await response.json().catch(() => ({}))) as { revision?: unknown }
          const revision =
            typeof payload.revision === 'number' && Number.isSafeInteger(payload.revision)
              ? payload.revision
              : undefined
          notify(
            'warning',
            t('conflictRevision').replace('{revision}', revision === undefined ? '?' : String(revision)),
          )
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

    const normalizedEndpoint = (endpoint: PoolEndpoint): Record<string, unknown> => ({
      id: endpoint.id,
      apiKeyEnv: endpoint.apiKeyEnv,
      baseURL: endpoint.baseURL ?? '',
      account: endpoint.account ?? '',
      dailyQuota: endpoint.dailyQuota === undefined ? '' : String(endpoint.dailyQuota),
      priority: endpoint.priority === undefined ? '' : String(endpoint.priority),
      label: endpoint.label ?? '',
      note: endpoint.note ?? '',
      enabled: endpoint.enabled !== false,
    })

    const rowDirty = (row: Row): boolean => {
      if (view === undefined) return true
      const current = view.endpoints.find((endpoint) => endpoint.id === row.id)
      if (current === undefined) return true
      const target = toEndpoints([row])[0] as PoolEndpoint | undefined
      if (target === undefined) return true
      return JSON.stringify(normalizedEndpoint(target)) !== JSON.stringify(normalizedEndpoint(current))
    }

    /** Build a document containing only this row's current values. */
    const buildRowDocument = (row: Row): NonNullable<typeof validation.document> | undefined => {
      if (view === undefined) return undefined
      const target = toEndpoints([row])[0] as PoolEndpoint | undefined
      if (target === undefined) return undefined
      let replaced = false
      const endpoints = view.endpoints.map((endpoint) => {
        if (endpoint.id !== row.id) return endpoint
        replaced = true
        return target
      })
      if (!replaced) endpoints.push(target)
      const result = validatePoolDocument({ revision: view.revision, strategy: view.strategy, endpoints })
      return result.ok ? result.document : undefined
    }

    const saveRow = (row: Row): void => {
      if (saving || savingUid !== '') return
      const draft = drafts[row.uid]
      const dirty = rowDirty(row)
      if (!dirty && (draft === undefined || draft.value.trim().length === 0)) {
        setExpanded('')
        return
      }
      setSavingUid(row.uid)
      void (async () => {
        try {
          if (dirty) {
            const document = buildRowDocument(row)
            if (document === undefined) {
              notify('error', t('invalid'))
              return
            }
            const next = await persistDocument(document)
            if (next === undefined) return
            mergeRefs(next)
          }
          if (draft !== undefined && draft.value.trim().length > 0) {
            const response = await fetch('/api/anysearch-loop/key', {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ ref: row.apiKeyEnv, value: draft.value }),
            })
            if (!response.ok) {
              const payload = (await response.json().catch(() => ({}))) as {
                fields?: PoolFieldError[]
                message?: string
              }
              const fields = payload.fields === undefined ? [] : payload.fields
              const detail = fields.map((field) => field.message).join('; ')
              throw new Error(
                detail.length > 0 ? detail : payload.message ?? t('failed') + ' (' + String(response.status) + ')',
              )
            }
            mergeRefs((await response.json()) as PoolView)
            markKeyDraft(row.uid, { value: '', saving: false, done: true })
            setKeyEditor((current) => ({ ...current, [row.uid]: false }))
          }
          notify('success', t('rowSaved'))
          setExpanded('')
          setPendingCancel('')
        } catch (error) {
          notify('error', error instanceof Error ? error.message : String(error))
        } finally {
          setSavingUid('')
        }
      })()
    }

    const cancelRow = (row: Row): void => {
      if (pendingCancel !== row.uid) {
        setPendingCancel(row.uid)
        return
      }
      setPendingCancel('')
      const draft = drafts[row.uid]
      const hasScratch = rowDirty(row) || (draft !== undefined && draft.value.trim().length > 0)
      if (!hasScratch) {
        setExpanded('')
        return
      }
      if (view === undefined || !view.endpoints.some((endpoint) => endpoint.id === row.id)) {
        setRows((current) => current.filter((entry) => entry.uid !== row.uid))
        forgetDrafts(new Set([row.uid]))
        setExpanded('')
        return
      }
      const baseline = view.endpoints.find((endpoint) => endpoint.id === row.id)
      if (baseline !== undefined) {
        const [replacement] = toRows([baseline])
        setRows((current) => current.map((entry) => (entry.uid === row.uid ? replacement ?? entry : entry)))
      }
      markKeyDraft(row.uid, { value: '', error: '', done: false })
      setKeyEditor((current) => ({ ...current, [row.uid]: false }))
      setExpanded('')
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
      void (async () => {
        try {
          const next = await persistDocument(validation.document as NonNullable<typeof validation.document>)
          if (next !== undefined) {
            mergeRefs(next)
            notify('success', t('saved'))
          }
        } finally {
          setSaving(false)
        }
      })()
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
      const recovered = result.recovered === true
      const consumed = result.consumedQuota === true
      if (recovered) {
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

    /** Attach batch outcomes to their cards as "last probe" chips. */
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

    /**
     * Run one recovery probe for a persisted endpoint.
     *
     * A probe is a real search request: a successful probe with non-empty results
     * consumes one chargeable call. The page states that cost next to the button
     * (the API returns the authoritative snapshot; it never returns key material).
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
          const response = await fetch('/api/anysearch-loop/probe', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ endpointId: row.id }),
          })
          if (!response.ok) {
            described = { tone: 'error', text: await probeFailure(response) }
          } else {
            const payload = (await response.json().catch(() => ({}))) as {
              snapshot?: { probe?: ProbeOutcome[]; endpoints?: SnapshotEndpoint[] }
            }
            const snapshot = payload.snapshot
            const results = snapshot === undefined || snapshot.probe === undefined ? [] : snapshot.probe
            if (snapshot !== undefined && snapshot.endpoints !== undefined) {
              applySnapshotStatus(snapshot.endpoints)
            }
            described = describeProbe(results.find((entry) => entry.endpointId === row.id))
          }
        } catch (error) {
          described = { tone: 'error', text: error instanceof Error ? error.message : String(error) }
        } finally {
          setProbingId('')
        }
        // A probe changes counters and may recover an account; refresh both views
        // without replacing the editor rows (a new unsaved row must survive).
        refresh()
        setLastProbe((current) => ({
          ...current,
          [row.uid]: { tone: described.tone, text: described.text, at: new Date().toISOString() },
        }))
        notify(described.tone, described.text)
      })()
    }

    /**
     * Probe every saved, enabled endpoint that holds a configured key.
     *
     * One POST with `{ all: true }`: the host selects the targets, bounds the
     * concurrency and returns a single snapshot, so the page never fans out N
     * requests and never guesses which rows qualify.
     */
    const probeAll = (): void => {
      if (probingAll || probingId !== '' || saving || savingUid !== '') return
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
          const response = await fetch('/api/anysearch-loop/probe', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ all: true }),
          })
          if (!response.ok) {
            message = await probeFailure(response)
          } else {
            const payload = (await response.json().catch(() => ({}))) as {
              snapshot?: { probe?: ProbeOutcome[]; endpoints?: SnapshotEndpoint[] }
            }
            const snapshot = payload.snapshot
            const results = snapshot === undefined || snapshot.probe === undefined ? [] : snapshot.probe
            if (snapshot !== undefined && snapshot.endpoints !== undefined) {
              applySnapshotStatus(snapshot.endpoints)
            }
            if (results.length === 0) {
              // Never report "0 ok" for a round that did not actually run.
              message = t('probeEmptyResult')
              tone = 'warning'
            } else {
              let ok = 0
              let fail = 0
              let skip = 0
              for (const result of results) {
                if (result.skipped === true) skip += 1
                else if (result.recovered === true) ok += 1
                else fail += 1
              }
              message = fill(t('probeAllDone'), { ok: String(ok), fail: String(fail), skip: String(skip) })
              tone = fail > 0 ? 'error' : skip > 0 ? 'warning' : 'success'
            }
            applyProbeChips(results)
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
      setRows((current) => {
        const identity = nextIdentity(current)
        return [
          ...current,
          {
            uid,
            ...identity,
            baseURL: '',
            account: '',
            dailyQuota: '',
            priority: '',
            label: '',
            note: '',
            enabled: true,
          },
        ]
      })
      setExpanded(uid)
      setKeyEditor((current) => ({ ...current, [uid]: true }))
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
          'data-batch': '1',
          disabled: !canProbeAll || saving || savingUid !== '' || probingAll || probingId !== '',
          title: supportsProbeAll ? t('probeAllCost') : t('probeAllUnsupported'),
          onClick: probeAll,
        },
        probingAll ? t('probingAll') : t('probeAll'),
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
      const badge = statusOf(statusById.get(row.id), entry, configured, row.enabled)
      const healthLabel = statusLabel(badge.kind)
      const healthColor = statusColor(badge.kind)
      const badgeTitle = statusTitle(badge)
      const isOpen = expanded === row.uid
      const draft = drafts[row.uid]

      const persisted = persistedById.get(row.id)
      const rowHasChanges = rowDirty(row)
      const probeState = lastProbe[row.uid]
      const configuredBits: string[] = []
      if (entry !== undefined) {
        configuredBits.push(t('calls') + ': ' + String(entry.total))
        configuredBits.push(t('successRate') + ': ' + String(Math.round((entry.succeeded / Math.max(1, entry.total)) * 100)) + '%')
        if (entry.latencyEwmaMs !== undefined) configuredBits.push(t('avgLatency') + ': ' + String(entry.latencyEwmaMs) + ' ms')
        if (entry.lastErrorCode !== undefined) configuredBits.push(t('lastError') + ': ' + entry.lastErrorCode)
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
          h('small', { className: 'axl-hint', id: 'axl-' + key + '-hint-' + String(index) }, hint ?? ''),
          error === undefined ? null : h('div', { className: 'axl-err', role: 'alert' }, error),
        )
      }

      const labelField = inputField('label', t('label'), row.label, (value) => update(index, { label: value }), t('labelHint'))
      const advancedFields = h(
        'details',
        {
          className: 'axl-group',
          open: advancedOpen[row.uid] === true,
          onToggle: (event: { target: { open?: boolean } }) =>
            setAdvancedOpen((current) => ({ ...current, [row.uid]: event.target.open === true })),
        },
        h('summary', null, t('advanced')),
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
      const technicalFields = h(
        'details',
        {
          className: 'axl-group',
          open: technicalOpen[row.uid] === true,
          onToggle: (event: { target: { open?: boolean } }) =>
            setTechnicalOpen((current) => ({ ...current, [row.uid]: event.target.open === true })),
        },
        h('summary', null, t('technical')),
        h(
          'div',
          { className: 'axl-group-body' },
          h('p', { className: 'axl-hint' }, t('systemIdHint')),
          h('p', { className: 'axl-hint' }, t('id') + ': ' + row.id),
          h('p', { className: 'axl-hint' }, t('reference') + ': ' + row.apiKeyEnv),
        ),
      )

      const keyEditing = keyEditor[row.uid] === true || !configured
      const keyRow = h(
        'div',
        { className: 'axl-actions' },
        keyEditing
          ? [
              h('input', {
                key: 'key-input',
                className: 'axl-input',
                style: { flex: '1 1 220px' },
                type: 'password',
                autoComplete: 'off',
                'aria-label': t('apiKey') + ' ' + row.id,
                placeholder: configured ? t('keyConfiguredHint') : t('apiKeyHint'),
                value: draft === undefined ? '' : draft.value,
                onChange: (event: { target: { value: string } }) =>
                  markKeyDraft(row.uid, { value: event.target.value, done: false }),
              }),
              configured
                ? h(
                    'button',
                    {
                      key: 'keep-key',
                      type: 'button',
                      className: 'axl-btn',
                      onClick: () => setKeyEditor((current) => ({ ...current, [row.uid]: false })),
                    },
                    t('keepKey'),
                  )
                : null,
            ]
          : [
              h('span', { key: 'key-status', className: 'axl-note' }, t('configured')),
              h(
                'button',
                {
                  key: 'replace-key',
                  type: 'button',
                  className: 'axl-btn',
                  onClick: () => setKeyEditor((current) => ({ ...current, [row.uid]: true })),
                },
                t('replaceKey'),
              ),
            ],
        configured
          ? h(
              'button',
              {
                type: 'button',
                className: 'axl-btn',
                'data-danger': '1',
                disabled: savingUid === row.uid,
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

      const details = callsOpen === row.uid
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
          {
            key: row.uid,
            className: 'axl-card',
            'data-off': row.enabled ? '0' : '1',
            'data-expanded': isOpen ? '1' : '0',
            'aria-label': row.id,
          },
          h(
            'div',
            { className: 'axl-card-head' },
            h(
              'div',
              { className: 'axl-summary' },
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
                h('small', null, row.apiKeyEnv + (row.account.trim().length > 0 ? ' · ' + row.account : '')),
                h(
                  'div',
                  { className: 'axl-summary-meta' },
                  h(
                    'span',
                    {
                      className: 'axl-badge axl-status',
                      'data-kind': badge.kind,
                      style: { borderColor: healthColor },
                      title: badgeTitle.length === 0 ? undefined : badgeTitle,
                    },
                    h('span', { className: 'axl-dot', style: { background: healthColor }, 'aria-hidden': 'true' }),
                    healthLabel,
                    badge.at === undefined
                      ? null
                      : h('span', { className: 'axl-status-detail' }, formatTime(badge.at)),
                  ),
                  configured ? null : h('span', { className: 'axl-badge' }, t('notConfiguredShort')),
                  rowHasChanges ? h('span', { className: 'axl-unsaved' }, t('unsaved')) : null,
                  probeState === undefined
                    ? null
                    : h(
                        'span',
                        {
                          className: 'axl-badge',
                          style: {
                            color: `var(--axl-${probeState.tone === 'success' ? 'ok' : probeState.tone === 'warning' ? 'warn' : 'bad'})`,
                            borderColor: `var(--axl-${probeState.tone === 'success' ? 'ok' : probeState.tone === 'warning' ? 'warn' : 'bad'})`,
                          },
                          title: probeState.text,
                        },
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
            ),
            h(
              'div',
              { className: 'axl-card-actions' },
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
                  disabled:
                    probingId !== '' ||
                    probingAll ||
                    persisted === undefined ||
                    !persisted.enabled ||
                    !supportsProbe,
                  title: supportsProbe ? t('probeCost') : t('probeUnsupported'),
                  onClick: () => probeEndpoint(row),
                },
                probingId === row.id ? t('probing') : t('probe'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'axl-btn',
                  onClick: () => setExpanded(isOpen ? '' : row.uid),
                  'aria-expanded': isOpen,
                  'aria-controls': 'axl-form-' + row.uid,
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
          isOpen
            ? h(
                'div',
                { className: 'axl-card-body', id: 'axl-form-' + row.uid },
                labelField,
                keyRow,
                advancedFields,
                technicalFields,
                h('p', { className: 'axl-hint' }, t('probeCost')),
                h('p', { className: 'axl-hint' }, t('probeNotCounted')),
                h(
                  'div',
                  { className: 'axl-row-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'axl-btn',
                      onClick: () => setCallsOpen(callsOpen === row.uid ? '' : row.uid),
                      'aria-expanded': callsOpen === row.uid,
                    },
                    callsOpen === row.uid ? t('hideCalls') : t('showCalls'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'axl-btn',
                      onClick: () => cancelRow(row),
                      onBlur: () => setPendingCancel(''),
                      disabled: savingUid === row.uid,
                    },
                    pendingCancel === row.uid ? t('confirmCancel') : t('cancel'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'axl-btn',
                      'data-primary': '1',
                      disabled: savingUid === row.uid || saving,
                      onClick: () => saveRow(row),
                    },
                    savingUid === row.uid ? t('saving') : t('saveRow'),
                  ),
                ),
                details,
              )
            : null,
        ),
      )
    }

    const loading = view === undefined && banner.length === 0
    const body = loading
      ? h('div', { className: 'axl-empty', 'aria-busy': 'true' }, t('loading'))
      : rows.length === 0
        ? h('div', { className: 'axl-empty' }, t(strategyOnly ? 'strategyOnly' : 'empty'))
        : h('div', { style: { display: 'grid', gap: '12px' } }, ...cards)

    const globalBanner =
      validation.global.length === 0
        ? null
        : h(
            'div',
            { className: 'axl-banner', role: 'alert' },
            h('span', null, t('invalid') + '：' + validation.global.join('；')),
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

    return h(
      'div',
      { className: 'axl-pool' },
      header,
      stats,
      h('p', { className: 'axl-hint' }, t('probeNotCounted')),
      globalBanner,
      bar,
      strategyOnly ? h('p', { className: 'axl-note', role: 'status' }, t('strategyOnlyHint')) : null,
      view !== undefined && view.warnings !== undefined && view.warnings.length > 0
        ? h(
            'p',
            { className: 'axl-note', role: 'status', style: { color: 'var(--axl-warn)' } },
            view.warnings.join(' · '),
          )
        : null,
      view !== undefined && !supportsProbe
        ? h('p', { className: 'axl-note', role: 'status' }, t('probeUnsupported'))
        : null,
      supportsProbeAll ? h('p', { className: 'axl-hint' }, t('autoRetryHint')) : null,
      body,
      notice,
      h('p', { className: 'axl-note' }, t('quotaNote')),
    )
  }

  return SettingsPage
}
