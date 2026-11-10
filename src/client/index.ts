/**
 * Browser half entry: registers the AnySearch key-pool settings section.
 *
 * Built by scripts/build-client.mjs into one client.js ModuleLoader bundle; the
 * shell provides react, nothing else, and there is no client build toolchain
 * beyond tsc.
 *
 * Performance contract (enforced by test/unit/client-lint.test.ts):
 *   - exactly one 60 s `setInterval` that refreshes pool status and telemetry,
 *     skipped while a save/probe is in flight or the document is hidden, and
 *     cleared on unmount; no other timer and no EventSource;
 *   - one GET of the pool and one GET of telemetry on mount, one POST per save,
 *     per key write and per probe (single row or one-click batch);
 *   - derived data goes through useMemo;
 *   - no inline images, no secrets in the DOM, no full URLs.
 */

import { DICT, NS } from './i18n.js'
import { CSS } from './styles.js'
import { createSettingsPage, type ClientContext, type ReactLike } from './page.js'

/** Minimal DOM surface used by the style injection. */
declare const document: {
  createElement(tag: string): {
    setAttribute(name: string, value: string): void
    textContent: string
    remove(): void
  }
  head: { appendChild(node: unknown): unknown }
}

/**
 * Build the client plugin object.
 *
 * @param React - shell-provided React surface.
 * @returns plugin object registered by the DSH client module loader.
 */
export function createPlugin(React: ReactLike) {
  const h = React.createElement
  const SettingsPage = createSettingsPage(React)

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
