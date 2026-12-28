import { createComponent, createSignal, onSettled } from 'solid-js'
import { dynamic, Portal, render } from '@solidjs/web'
import type { ShellHost, DesktopParts, ShellSlots, TopBarBuilder } from '../../src/ui'

const Leaf = dynamic(() => 'div' as const)
const Title = dynamic(() => 'strong' as const)
const Button = dynamic(() => 'button' as const)

interface Props {
  readonly host: ShellHost<DesktopParts>
  readonly parts: DesktopParts
  readonly initial: ShellSlots
  readonly updated: () => void
  readonly attached: (view: ReturnType<ShellHost<DesktopParts>['attach']>) => () => void
}

function Shell({ host, parts, initial, updated, attached }: Props) {
  let status!: HTMLElement
  let touchKeys!: HTMLElement
  let button!: HTMLButtonElement
  const [title, setTitle] = createSignal('')
  const bar = initial.status.ownerDocument.createElement('div')
  bar.setAttribute('role', 'toolbar')
  bar.setAttribute('aria-label', 'Solid desktop')
  const topBar: TopBarBuilder = ({ slot, bind }) => {
    slot.style.flex = '0 0 32px'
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
    return attached(view)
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
  host: ShellHost<DesktopParts>,
  initial: ShellSlots,
  parts: DesktopParts,
  signal: AbortSignal,
  alternate = false,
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
  const lifetime = doc.createElement('span')
  lifetime.setAttribute('aria-label', 'View lifetimes')
  controls.append(toggle, updates, lifetime)
  doc.body.append(controls)
  let count = 0
  const updated = () => {
    updates.textContent = String(++count)
  }
  let mounts = 0
  let disposals = 0
  function attached(view: ReturnType<ShellHost<DesktopParts>['attach']>) {
    lifetime.textContent = `${++mounts}/${disposals}`
    return () => {
      view.dispose()
      lifetime.textContent = `${mounts}/${++disposals}`
    }
  }
  function mountStock() {
    root.append(initial.touchKeys, initial.status)
    const detach = attached(host.attach(initial, parts))
    return () => {
      detach()
      root.replaceChildren()
    }
  }
  const mountSolid = () =>
    render(() => createComponent(Shell, { host, parts, initial, updated, attached }), root)
  let stock = alternate
  let dispose: (() => void) | undefined
  function switchView() {
    if (dispose) {
      dispose()
      dispose = undefined
      if (alternate) stock = !stock
      toggle.textContent = stock ? 'Mount stock' : 'Mount Solid'
      return
    }
    dispose = stock ? mountStock() : mountSolid()
    toggle.textContent = stock ? 'Unmount stock' : 'Unmount Solid'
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
