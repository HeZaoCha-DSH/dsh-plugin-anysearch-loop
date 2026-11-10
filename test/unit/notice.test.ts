/**
 * Unit: dependency-free Notice/Toast model and view.
 *
 * The browser half runs in the DSH shell and is excluded from coverage, so the
 * bundle lint cannot prove the accessibility contract or the callback wiring.
 * These tests stay in pure VNode space: a local `createElement` records the
 * tree and direct callback invocation replaces a DOM/React render, so no jsdom,
 * real timers or shell services are involved.
 */

import { describe, expect, it } from 'vitest'
import {
  NOTICE_CSS,
  createNoticeView,
  noticeRole,
  noticeToneClass,
  type Notice,
  type NoticeTone,
} from '../../src/client/notice.js'

/* ------------------------------------------------------------------------- */
/* Minimal VNode runtime (no React, no DOM)                                   */
/* ------------------------------------------------------------------------- */

interface VNode {
  type: unknown
  props: Record<string, unknown>
  children: unknown[]
}

function isVNode(value: unknown): value is VNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { children?: unknown }).children)
  )
}

function asVNode(value: unknown): VNode {
  if (!isVNode(value)) throw new Error('expected a VNode')
  return value
}

/** Match React: `null`/`false` children render nothing. */
function flatten(children: readonly unknown[]): unknown[] {
  const flat: unknown[] = []
  for (const child of children) {
    if (Array.isArray(child)) flat.push(...flatten(child))
    else if (child !== null && child !== undefined && typeof child !== 'boolean') flat.push(child)
  }
  return flat
}

function createElement(
  type: unknown,
  props?: Record<string, unknown> | null,
  ...children: unknown[]
): VNode {
  return { type, props: props ?? {}, children: flatten(children) }
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!isVNode(node)) return ''
  return node.children.map(textOf).join('')
}

function find(node: unknown, predicate: (candidate: VNode) => boolean): VNode | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (!isVNode(node)) return undefined
  if (predicate(node)) return node
  for (const child of node.children) {
    const hit = find(child, predicate)
    if (hit !== undefined) return hit
  }
  return undefined
}

function byClass(node: unknown, className: string): VNode | undefined {
  return find(node, (candidate) => {
    const value = candidate.props.className
    return typeof value === 'string' && value.split(/\s+/u).includes(className)
  })
}

function click(node: VNode): void {
  const handler = node.props.onClick
  if (typeof handler !== 'function') throw new Error('node is not clickable')
  ;(handler as () => void)()
}

const TONES: readonly NoticeTone[] = ['success', 'error', 'warning', 'info']

const TONE_TEXT: Record<NoticeTone, string> = {
  success: 'Success',
  error: 'Error',
  warning: 'Warning',
  info: 'Info',
}

const view = createNoticeView({ createElement })

/* ------------------------------------------------------------------------- */
/* CSS contract                                                               */
/* ------------------------------------------------------------------------- */

function ruleFor(css: string, selector: string): string {
  const start = css.indexOf(selector)
  if (start < 0) throw new Error('missing CSS selector: ' + selector)
  const open = css.indexOf('{', start)
  const close = css.indexOf('}', open + 1)
  if (open < 0 || close < 0) throw new Error('malformed CSS rule: ' + selector)
  return css.slice(start, close + 1)
}

describe('NOTICE_CSS', () => {
  const css = NOTICE_CSS.join('')

  it('anchors a high z-index stack at the bottom right and caps it at three', () => {
    const stack = ruleFor(css, '.axl-toast-stack{')
    expect(stack).toContain('position:fixed')
    expect(stack).toContain('right:max(16px,env(safe-area-inset-right))')
    expect(stack).toContain('bottom:max(16px,env(safe-area-inset-bottom))')
    expect(stack).toContain('z-index:2147483000')
    expect(css).toContain('.axl-toast-stack>.axl-toast:nth-last-child(n+4){display:none}')
  })

  it('tints each tone with the shared theme colour variables', () => {
    const expected: Record<NoticeTone, string> = {
      success: '--axl-ok',
      error: '--axl-bad',
      warning: '--axl-warn',
      info: '--axl-focus',
    }
    for (const tone of TONES) {
      const rule = ruleFor(css, ".axl-toast[data-tone='" + tone + "']{")
      expect(rule).toContain('border-color:')
      expect(rule).toContain('background:')
      expect(rule).toContain(expected[tone])
    }
    expect(css).toContain('--axl-border')
  })

  it('never styles success with the error colour', () => {
    const success = ruleFor(css, ".axl-toast[data-tone='success']{")
    expect(success).toContain('--axl-ok')
    const successRules = NOTICE_CSS.filter((rule) => rule.includes("data-tone='success'"))
    expect(successRules.length).toBeGreaterThan(0)
    for (const rule of successRules) {
      expect(rule).not.toContain('--axl-bad')
      expect(rule).not.toContain('#ef4444')
    }
  })

  it('keeps the mobile stack inside the viewport with safe-area spacing', () => {
    expect(css).toContain('@media (max-width:560px)')
    expect(css).toContain('env(safe-area-inset-left)')
    expect(css).toContain('max-width:calc(100vw - 24px)')
  })

  it('styles close/action buttons and exposes a visible focus ring', () => {
    expect(css).toContain('.axl-toast__close{')
    expect(css).toContain('.axl-toast__action{')
    expect(css).toContain('.axl-toast__action:focus-visible,.axl-toast__close:focus-visible{')
    expect(css).toContain('outline:2px solid var(--axl-focus')
    expect(css).toContain('--axl-muted')
  })

  it('animates entry and disables motion when the user asks for less', () => {
    expect(css).toContain('@keyframes axl-toast-in{')
    expect(css).toContain('animation:axl-toast-in')
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(css).toContain('animation:none')
  })
})

/* ------------------------------------------------------------------------- */
/* Helpers and view                                                           */
/* ------------------------------------------------------------------------- */

describe('notice helpers', () => {
  it('maps success/info to status and error/warning to alert', () => {
    expect(noticeRole('success')).toBe('status')
    expect(noticeRole('info')).toBe('status')
    expect(noticeRole('error')).toBe('alert')
    expect(noticeRole('warning')).toBe('alert')
  })

  it('returns one stable class per tone', () => {
    expect(TONES.map(noticeToneClass)).toEqual([
      'axl-toast--success',
      'axl-toast--error',
      'axl-toast--warning',
      'axl-toast--info',
    ])
    expect(new Set(TONES.map(noticeToneClass)).size).toBe(TONES.length)
  })
})

describe('createNoticeView', () => {
  it('renders an empty polite stack when there are no notices', () => {
    const root = asVNode(view({ notices: [], onDismiss: () => undefined }))
    expect(root.type).toBe('div')
    expect(root.props.className).toBe('axl-toast-stack')
    expect(root.props['aria-live']).toBe('polite')
    expect(root.children).toEqual([])
  })

  it('renders every tone with its class, role, tone text and message', () => {
    const notices: Notice[] = TONES.map((tone, index) => ({
      id: 'n-' + String(index),
      tone,
      message: 'message-' + tone,
    }))
    const root = asVNode(view({ notices, onDismiss: () => undefined }))
    expect(root.children).toHaveLength(notices.length)

    for (const [index, notice] of notices.entries()) {
      const toast = asVNode(root.children[index])
      expect(toast.type).toBe('div')
      expect(toast.props['data-tone']).toBe(notice.tone)
      expect(toast.props.role).toBe(noticeRole(notice.tone))
      expect(String(toast.props.className)).toContain(noticeToneClass(notice.tone))
      expect(textOf(toast)).toContain(notice.message)
      // The tone is readable text, not colour alone.
      expect(textOf(toast)).toContain(TONE_TEXT[notice.tone])
    }
  })

  it('renders the optional action and wires it to the caller callback', () => {
    const actions: string[] = []
    const notices: Notice[] = [
      {
        id: 'n-1',
        tone: 'success',
        message: 'Settings saved',
        action: {
          label: 'View',
          onClick: () => {
            actions.push('view')
          },
        },
      },
    ]
    const root = asVNode(view({ notices, onDismiss: () => undefined }))
    const toast = asVNode(root.children[0])
    const action = byClass(toast, 'axl-toast__action')
    if (action === undefined) throw new Error('action button missing')
    expect(action.type).toBe('button')
    expect(action.props.type).toBe('button')
    expect(textOf(action)).toBe('View')
    click(action)
    expect(actions).toEqual(['view'])
  })

  it('omits the action button when a notice has none', () => {
    const root = asVNode(
      view({
        notices: [{ id: 'n-1', tone: 'info', message: 'Heads up' }],
        onDismiss: () => undefined,
      }),
    )
    const toast = asVNode(root.children[0])
    expect(byClass(toast, 'axl-toast__action')).toBeUndefined()
    expect(byClass(toast, 'axl-toast__close')).toBeDefined()
  })

  it('wires each close button to onDismiss with that notice id', () => {
    const dismissed: string[] = []
    const notices: Notice[] = [
      { id: 'n-1', tone: 'success', message: 'Saved' },
      { id: 'n-2', tone: 'error', message: 'Failed', persistent: true },
    ]
    const root = asVNode(view({ notices, onDismiss: (id) => dismissed.push(id) }))

    const first = asVNode(root.children[0])
    const firstClose = byClass(first, 'axl-toast__close')
    if (firstClose === undefined) throw new Error('close button missing')
    expect(firstClose.type).toBe('button')
    expect(firstClose.props['aria-label']).toBe('Dismiss')
    click(firstClose)

    const second = asVNode(root.children[1])
    expect(second.props['data-tone']).toBe('error')
    expect(second.props.role).toBe('alert')
    const secondClose = byClass(second, 'axl-toast__close')
    if (secondClose === undefined) throw new Error('close button missing')
    click(secondClose)

    expect(dismissed).toEqual(['n-1', 'n-2'])
  })
})
