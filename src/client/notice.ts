/**
 * Dependency-free Notice/Toast model and view for the settings page.
 *
 * The page owns the notice queue and the dismissal policy; this module only
 * supplies the shape, the CSS, the ARIA mapping and a renderer built from the
 * shell-provided `createElement`. There are no hooks, timers or DOM globals, so
 * the whole module is importable and testable in Node.
 *
 * Callers inject {@link NOTICE_CSS} once alongside the page stylesheet and
 * render the component returned by {@link createNoticeView}. Every colour comes
 * from the page theme variables (`--axl-ok`, `--axl-bad`, `--axl-warn`,
 * `--axl-focus`, `--axl-border`, `--axl-muted`), with safe fallbacks for the
 * case where the toast stack is mounted outside `.axl-pool`.
 */

/** Severity of one notice; also selects the ARIA role and tint. */
export type NoticeTone = 'success' | 'error' | 'warning' | 'info'

/** Optional inline action, e.g. "Reload" after a conflict. */
export interface NoticeAction {
  label: string
  onClick: () => void
}

/** One queued notice. The page owns `id` uniqueness and the queue order. */
export interface Notice {
  id: string
  tone: NoticeTone
  message: string
  /** Optional display label; the page supplies a localized one. */
  label?: string
  action?: NoticeAction
  /**
   * Caller hint: the page should not auto-dismiss this notice. The view is
   * stateless and never dismisses anything by itself.
   */
  persistent?: boolean
}

/**
 * Toast stack CSS, one rule per array entry.
 *
 * `:nth-last-child(n+4)` caps the visible stack at the three newest notices
 * (the page appends new notices). The mobile rule keeps the stack inside the
 * viewport and respects safe-area insets. Animation is optional and collapses
 * under `prefers-reduced-motion`.
 */
export const NOTICE_CSS: string[] = [
  ".axl-toast-stack{position:fixed;right:max(16px,env(safe-area-inset-right));bottom:max(16px,env(safe-area-inset-bottom));z-index:2147483000;display:flex;flex-direction:column;gap:8px;width:min(360px,calc(100vw - 32px));max-width:calc(100vw - 32px);pointer-events:none}",
  ".axl-toast-stack>.axl-toast:nth-last-child(n+4){display:none}",
  ".axl-toast{pointer-events:auto;display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border-radius:10px;border:1px solid var(--axl-border,#334155);background:var(--dsw-alias-settings-card-fill,#111827);color:inherit;box-shadow:0 10px 28px rgba(2,6,23,.4);font-size:13px;line-height:1.5;animation:axl-toast-in .18s ease-out}",
  ".axl-toast[data-tone='success']{border-color:color-mix(in srgb,var(--axl-ok,#22c55e) 55%,var(--axl-border,#334155));background:color-mix(in srgb,var(--axl-ok,#22c55e) 12%,var(--dsw-alias-settings-card-fill,#111827))}",
  ".axl-toast[data-tone='error']{border-color:color-mix(in srgb,var(--axl-bad,#ef4444) 60%,var(--axl-border,#334155));background:color-mix(in srgb,var(--axl-bad,#ef4444) 12%,var(--dsw-alias-settings-card-fill,#111827))}",
  ".axl-toast[data-tone='warning']{border-color:color-mix(in srgb,var(--axl-warn,#f59e0b) 60%,var(--axl-border,#334155));background:color-mix(in srgb,var(--axl-warn,#f59e0b) 12%,var(--dsw-alias-settings-card-fill,#111827))}",
  ".axl-toast[data-tone='info']{border-color:color-mix(in srgb,var(--axl-focus,#3b82f6) 55%,var(--axl-border,#334155));background:color-mix(in srgb,var(--axl-focus,#3b82f6) 12%,var(--dsw-alias-settings-card-fill,#111827))}",
  ".axl-toast__tone{flex:0 0 auto;margin-top:1px;font-size:10px;font-weight:700;line-height:1.5;letter-spacing:.08em;text-transform:uppercase;color:var(--axl-muted,rgba(148,163,184,.9))}",
  ".axl-toast[data-tone='success'] .axl-toast__tone{color:var(--axl-ok,#22c55e)}",
  ".axl-toast[data-tone='error'] .axl-toast__tone{color:var(--axl-bad,#ef4444)}",
  ".axl-toast[data-tone='warning'] .axl-toast__tone{color:var(--axl-warn,#f59e0b)}",
  ".axl-toast[data-tone='info'] .axl-toast__tone{color:var(--axl-focus,#3b82f6)}",
  ".axl-toast__message{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}",
  ".axl-toast__action{appearance:none;flex:0 0 auto;border:1px solid currentColor;border-radius:7px;background:transparent;color:inherit;padding:3px 9px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;transition:background-color .15s ease}",
  ".axl-toast__action:hover{background:color-mix(in srgb,currentColor 12%,transparent)}",
  ".axl-toast__close{appearance:none;flex:0 0 auto;border:0;border-radius:6px;background:transparent;color:var(--axl-muted,rgba(148,163,184,.9));width:22px;height:22px;padding:0;font:inherit;font-size:16px;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:color .15s ease,background-color .15s ease}",
  ".axl-toast__close:hover{color:inherit;background:color-mix(in srgb,var(--axl-border,#334155) 45%,transparent)}",
  ".axl-toast__action:focus-visible,.axl-toast__close:focus-visible{outline:2px solid var(--axl-focus,#3b82f6);outline-offset:2px}",
  "@keyframes axl-toast-in{from{opacity:0;transform:translateY(6px) scale(.98)}to{opacity:1;transform:none}}",
  "@media (max-width:560px){.axl-toast-stack{left:max(12px,env(safe-area-inset-left));right:max(12px,env(safe-area-inset-right));bottom:max(12px,env(safe-area-inset-bottom));width:auto;max-width:calc(100vw - 24px)}}",
  "@media (prefers-reduced-motion: reduce){.axl-toast{animation:none;transition:none}}",
]

/** Errors and warnings interrupt the screen reader; success/info do not. */
export function noticeRole(tone: NoticeTone): 'status' | 'alert' {
  return tone === 'error' || tone === 'warning' ? 'alert' : 'status'
}

/** Stable modifier class so callers can target one tone without `data-tone`. */
export function noticeToneClass(tone: NoticeTone): string {
  return 'axl-toast--' + tone
}

/**
 * The only React surface needed by the notice view.
 *
 * Keeping this structural (instead of importing React types) lets the module
 * stay dependency-free and lets the shell pass its own `createElement`.
 */
export interface ReactLikeLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
}

/**
 * Text shown in each notice, in addition to `data-tone`.
 *
 * It is deliberately plain and untranslated: the module has no locale
 * dependency. The page owner can wrap or replace it if a localized label is
 * required; the accessible name is never colour alone.
 */
const TONE_LABELS: Record<NoticeTone, string> = {
  success: 'Success',
  error: 'Error',
  warning: 'Warning',
  info: 'Info',
}

/**
 * Build the notice stack component.
 *
 * @param React - shell-provided React surface (only `createElement` is used).
 * @returns a stateless component rendering a polite toast stack in the order
 *   given; dismissal is delegated to the caller's `onDismiss`.
 */
export function createNoticeView(
  React: ReactLikeLike,
): (props: { notices: readonly Notice[]; onDismiss: (id: string) => void }) => unknown {
  const h = React.createElement

  return function NoticeStack(props: {
    notices: readonly Notice[]
    onDismiss: (id: string) => void
  }): unknown {
    const toasts: unknown[] = []
    for (const notice of props.notices) {
      toasts.push(
        h(
          'div',
          {
            key: notice.id,
            className: 'axl-toast ' + noticeToneClass(notice.tone),
            'data-tone': notice.tone,
            role: noticeRole(notice.tone),
          },
          h('span', { className: 'axl-toast__tone' }, notice.label ?? TONE_LABELS[notice.tone]),
          h('span', { className: 'axl-toast__message' }, notice.message),
          notice.action === undefined
            ? null
            : h(
                'button',
                { type: 'button', className: 'axl-toast__action', onClick: notice.action.onClick },
                notice.action.label,
              ),
          h(
            'button',
            {
              type: 'button',
              className: 'axl-toast__close',
              'aria-label': 'Dismiss',
              title: 'Dismiss',
              onClick: () => props.onDismiss(notice.id),
            },
            '\u00d7',
          ),
        ),
      )
    }

    return h('div', { className: 'axl-toast-stack', 'aria-live': 'polite' }, ...toasts)
  }
}
