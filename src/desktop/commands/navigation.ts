import type { HostedKeys } from '../../wm'
import type { Command } from './list'

const Navigation = {
  Next: 'command-panel.next',
  Previous: 'command-panel.previous',
  Pick: 'command-panel.pick',
} as const

interface Selection {
  items(): readonly Command[]
  active(): number
  select(index: number): void
  pick(item: Command): void
}

/** Binding just the field leaves Enter on the dismiss button and Escape in the layer stack. */
export function bindNavigation(
  keys: Pick<HostedKeys, 'scope'>,
  input: HTMLInputElement,
  selection: Selection,
) {
  function move(delta: number) {
    const count = selection.items().length
    if (count) selection.select((selection.active() + delta + count) % count)
  }
  const scope = keys.scope(input, {
    bindings: [
      { keys: 'ArrowDown', command: Navigation.Next },
      { keys: 'ArrowUp', command: Navigation.Previous },
      { keys: 'Enter', command: Navigation.Pick },
    ],
    commands: {
      [Navigation.Next]: () => move(1),
      [Navigation.Previous]: () => move(-1),
      [Navigation.Pick]: (event) => {
        const item = selection.items()[selection.active()]
        if (item && !event.input?.repeat) selection.pick(item)
      },
    },
  })
  return () => scope.dispose()
}
