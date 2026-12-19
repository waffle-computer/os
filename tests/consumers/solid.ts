import { createComponent, createSignal, onSettled } from 'solid-js'
import { dynamic, Portal, render } from '@solidjs/web'
import type { ShellHost, ShellParts, ShellSlots, TopBarBuilder } from '../../src/ui'

const Leaf = dynamic(() => 'div' as const)
const Title = dynamic(() => 'strong' as const)
const Button = dynamic(() => 'button' as const)

interface Props {
  readonly host: ShellHost
  readonly parts: ShellParts
  readonly initial: ShellSlots
  readonly updated: () => void
}

function Shell({ host, parts, initial, updated }: Props) {
  let status!: HTMLElement
  let touchKeys!: HTMLElement
  let button!: HTMLButtonElement
  const [title, setTitle] = createSignal('')
  const bar = initial.status.ownerDocument.createElement('div')
  bar.setAttribute('role', 'toolbar')
  bar.setAttribute('aria-label', 'Solid desktop')
  const topBar: TopBarBuilder = ({ slot, bind }) => {
    slot.append(bar)
    const release = bind.newTerminal(button)
    return {
      update(model) {
        updated()
        setTitle(model.title)
      },
      dispose() {
        release()
        bar.remove()
      },
    }
  }
  onSettled(() => {
    const view = host.attach({ status, touchKeys }, { ...parts, topBar })
    return () => view.dispose()
  })

  const label = createComponent(Title, {
    get children() {
      return title()
    },
  })
  const action = createComponent(Button, {
    ref: (element) => {
      button = element
    },
    children: 'Open terminal',
  })
  return [
    createComponent(Leaf, {
      class: initial.touchKeys.className,
      role: 'group',
      'aria-label': 'Terminal keys',
      ref: (element) => {
        touchKeys = element
      },
    }),
    createComponent(Leaf, {
      class: initial.status.className,
      role: 'status',
      ref: (element) => {
        status = element
      },
    }),
    createComponent(Portal, { mount: bar, children: [label, action] }),
  ]
}

/** The page owns the host and the switch. Each render owns one attachment. */
export function present(
  host: ShellHost,
  initial: ShellSlots,
  parts: ShellParts,
  signal: AbortSignal,
) {
  const doc = initial.status.ownerDocument
  const root = doc.createElement('div')
  root.style.display = 'contents'
  initial.touchKeys.replaceWith(root)
  initial.status.remove()
  const controls = doc.createElement('aside')
  Object.assign(controls.style, { position: 'fixed', bottom: '0', right: '0', zIndex: '9999' })
  const toggle = doc.createElement('button')
  const updates = doc.createElement('span')
  updates.setAttribute('aria-label', 'Solid updates')
  controls.append(toggle, updates)
  doc.body.append(controls)
  let count = 0
  const updated = () => {
    updates.textContent = String(++count)
  }
  let dispose: (() => void) | undefined
  function switchView() {
    if (dispose) {
      dispose()
      dispose = undefined
      toggle.textContent = 'Mount Solid'
      return
    }
    dispose = render(() => createComponent(Shell, { host, parts, initial, updated }), root)
    toggle.textContent = 'Unmount Solid'
  }
  toggle.addEventListener('mousedown', (event) => event.preventDefault(), { signal })
  toggle.addEventListener('click', switchView, { signal })
  signal.addEventListener(
    'abort',
    () => {
      dispose?.()
      controls.remove()
      root.replaceWith(initial.touchKeys, initial.status)
    },
    { once: true },
  )
  switchView()
}
