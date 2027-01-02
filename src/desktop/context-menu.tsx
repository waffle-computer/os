import { For, Show, onSettled } from 'solid-js'
import { bindMenuNavigation, MENU_ITEM_TAB_INDEX } from '../ui/shell/menu-navigation'
import type { Choice, Row } from './context-actions'
import type { Desktop } from './shell'
import { position, type Context } from './utils/context-menu'

export { openContext, type Context } from './utils/context-menu'

export function ContextMenu(props: { desktop: Desktop; context: Context }) {
  let menu!: HTMLElement
  onSettled(() => {
    const d = props.desktop
    const context = props.context
    const current = () => d.hasContext(context)
    if (!current()) return
    const dismiss = () => {
      if (current()) d.dismiss()
    }
    const place = () => {
      if (current()) position(menu, d.stage, context)
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(d.stage)
    observer.observe(menu)
    const release = bindMenuNavigation(d.panelKeys, menu, dismiss, d.signal)
    const view = d.doc.defaultView!
    view.addEventListener('blur', dismiss)
    view.addEventListener('resize', dismiss)
    return () => {
      view.removeEventListener('blur', dismiss)
      view.removeEventListener('resize', dismiss)
      observer.disconnect()
      release()
    }
  })

  function item(choice: Choice, split = false) {
    const Icon = choice.icon
    return (
      <>
        <Show when={choice.separate}>
          <hr />
        </Show>
        <button
          role='menuitem'
          aria-label={choice.title}
          aria-description={choice.hint}
          tabindex={MENU_ITEM_TAB_INDEX}
          onClick={() => props.desktop.pickContext(props.context, choice)}
        >
          <Icon size={split ? 19 : 16} />
          <span>{split ? choice.title.split(' ')[0] : choice.title}</span>
          <Show when={choice.hint}>
            <small>{choice.hint}</small>
          </Show>
        </button>
      </>
    )
  }
  function row(entry: Row) {
    if (!('halves' in entry)) return item(entry)
    return (
      <>
        <div role='group' aria-label='Snap window' class='context-snap'>
          <For each={entry.halves}>{(choice) => item(choice, true)}</For>
        </div>
        <hr />
      </>
    )
  }
  return (
    <section
      class='desktop-menu context-menu'
      ref={(n) => {
        menu = n
      }}
      role='menu'
      aria-label={props.context.label}
    >
      <Show when={props.context.icon}>
        <h3>
          <img src={props.context.icon} alt='' />
          <bdi>{props.context.label}</bdi>
        </h3>
      </Show>
      <For each={props.context.choices}>{row}</For>
    </section>
  )
}
