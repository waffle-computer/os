import type { ShellHost, ShellSlots, ShellParts, TouchKeysBuilder } from '../../src/ui'

export const customTouchKeys: TouchKeysBuilder = ({ slot, bind }) => {
  const doc = slot.ownerDocument
  slot.style.display = 'flex'
  slot.style.height = '52px'
  const button = (label: string) => {
    const node = doc.createElement('button')
    node.textContent = label
    node.style.flex = '1'
    slot.append(node)
    return node
  }
  bind.key(button('Return'), 'Enter')
  bind.control(button('Modifier'))
  bind.key(button('Back'), 'ArrowLeft')
  bind.key(button('Break'), 'KeyC', { control: true })
  bind.key(button('End'), 'KeyD', { control: true })
  bind.key(button('/'), 'Slash', { text: '/' })
  bind.key(button('a'), 'KeyQ', { text: 'a' })
  return {
    picture() {
      const legend = doc.createElement('div')
      legend.textContent = 'Return · Modifier · Back · Break · End · / · a'
      legend.style.height = slot.style.height
      return legend
    },
    dispose: () => slot.replaceChildren(),
  }
}

export function present<P extends ShellParts>(
  host: ShellHost<P>,
  slots: ShellSlots,
  parts: P,
  signal: AbortSignal,
) {
  const doc = slots.touchKeys.ownerDocument
  const toggle = doc.createElement('button')
  toggle.textContent = 'Swap keys'
  Object.assign(toggle.style, { position: 'fixed', right: '0', bottom: '72px', zIndex: '9999' })
  toggle.addEventListener('mousedown', (event) => event.preventDefault(), { signal })
  doc.body.append(toggle)
  const root = doc.createElement('div')
  root.setAttribute('role', 'group')
  root.setAttribute('aria-label', 'Shortcuts')
  const custom = { ...parts, touchKeys: customTouchKeys }
  const local = { ...slots, touchKeys: root }
  let current: ShellSlots = local
  slots.touchKeys.replaceWith(root)
  let view = host.attach(local, custom)
  toggle.addEventListener(
    'click',
    () => {
      view.dispose()
      const next = current === local ? slots : local
      current.touchKeys.replaceWith(next.touchKeys)
      current = next
      view = host.attach(next, next === local ? custom : parts)
    },
    { signal },
  )
  signal.addEventListener('abort', () => toggle.remove(), { once: true })
}
