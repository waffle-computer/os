import type { HostedKeys } from '../../wm'
import type { Command } from './list'

const Navigation = {
  Next: 'command-panel.next',
  Previous: 'command-panel.previous',
  Pick: 'command-panel.pick',
} as const

const NO_SELECTION = -1

export interface Choice {
  readonly query: string
  readonly item: Command | undefined
  readonly index: number
}

/** Only an edited query can restore the default after an explicit choice disappears. */
export function retainChoice(
  previous: Choice | undefined,
  query: string,
  items: readonly Command[],
): Choice | undefined {
  if (previous?.query !== query) return
  if (!previous.item || items[previous.index] === previous.item) return previous
  const index = items.indexOf(previous.item)
  return { query, index, item: items[index] }
}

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
    if (!count) return
    const active = selection.active()
    if (active === NO_SELECTION) return selection.select(delta > 0 ? 0 : count - 1)
    selection.select((active + delta + count) % count)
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
