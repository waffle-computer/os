import { createHostedKeys, type HostedKeys } from '../../shortcuts'
import type { StageBinding, StageContext } from '../stage'
import { Controls, noControls } from './controls'
import type { ConsoleBuilder, ConsoleModeModel } from './parts'

const Command = {
  Previous: 'console.previous',
  Next: 'console.next',
} as const

/** A stock follower can switch grants beside the touch keys. */
const cycleButton: ConsoleBuilder = ({ slot, signal, bind }) => {
  const next = slot.ownerDocument.createElement('button')
  next.type = 'button'
  next.textContent = 'Next terminal'
  next.addEventListener('pointerdown', (event) => event.preventDefault(), { signal })
  slot.style.display = 'contents'
  slot.append(next)
  bind.nextTerminal(next)
  return {
    update(model) {
      next.hidden = !model.canCycle
    },
    dispose: () => next.remove(),
  }
}

interface ConsoleActions {
  model(): ConsoleModeModel
  focus(): void
  cycle(delta: -1 | 1): boolean
}

/** One presentation of the selected terminal. The stage owns selection across attachments. */
export class ConsoleUi {
  readonly keys: HostedKeys
  #controls?: Controls<ConsoleModeModel>

  constructor(
    private readonly context: StageContext,
    private readonly binding: StageBinding,
    private readonly actions: ConsoleActions,
    build: ConsoleBuilder,
  ) {
    const { main } = context.roots
    const { signal } = binding
    this.keys = createHostedKeys(main.ownerDocument, signal, {
      roots: [main],
      pageKeys: context.pageKeys,
      dismiss: () => context.bar.dismissActiveLayer(),
    })
    this.keys.scope(
      main,
      {
        bindings: [
          { keys: 'Alt+Shift+[KeyH]', command: Command.Previous },
          { keys: 'Alt+Shift+[KeyL]', command: Command.Next },
        ],
        commands: {
          [Command.Previous]: () => actions.cycle(-1),
          [Command.Next]: () => actions.cycle(1),
        },
      },
      signal,
    )
    if (build !== noControls) this.#mount(main, build, actions.model())
    context.status.subscribe(() => this.render(), signal)
  }

  #mount(parent: HTMLElement, build: ConsoleBuilder, model: ConsoleModeModel): void {
    const { signal } = this.binding
    const controls = new Controls(parent, signal, model, () => this.context.enabled())
    this.#controls = controls
    controls.mount(build, {
      focusConsole: (button) =>
        controls.add(
          button,
          () => this.actions.focus(),
          (state) => state.consoleAvailable && state.consoleInFront,
        ),
      nextTerminal: (button) =>
        controls.add(
          button,
          (_, bound) => {
            button.blur()
            if (bound()) this.actions.cycle(1)
          },
          (state) => state.canCycle,
        ),
    })
  }

  render(): void {
    const { signal, slots } = this.binding
    if (signal.aborted) return
    const model = this.actions.model()
    try {
      if (!this.#controls && model.canCycle) this.#mount(slots.touchKeys, cycleButton, model)
      else this.#controls?.update(model)
    } catch (error) {
      if (!signal.aborted) this.binding.fail(error)
    }
  }
}
