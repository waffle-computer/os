import { MAIN_OUTPUT, Presentation } from '../../wm'
import { describe } from '../../session/storage'
import {
  openDesktopDocument,
  PlacementKind,
  Uncertainty,
  type DesktopDocument,
  type SecondaryDesktopDocument,
} from '../desktop-document'
import type { DesktopOutput } from './outputs'
import type { DesktopDestination } from './parts'
import type { ShellUiContext } from './ui'

const OPEN_FAILED = 'desktop-open-failed'

/** One set of actions for the precise source mount and the desktops visible when drawn. */
export class DesktopChoices {
  hint = ''
  #registration?: symbol
  #grant?: AbortSignal
  #outputs: readonly DesktopOutput[] = []
  #items?: DesktopDestination[]

  constructor(
    private readonly ctx: ShellUiContext,
    private readonly desktop: DesktopDocument,
    private readonly output: DesktopOutput,
  ) {}

  observe(render: () => void) {
    const { lifetime } = this.desktop
    this.desktop.subscribe(({ placement }) => {
      let text = ''
      if (placement.kind === PlacementKind.Uncertain && placement.reason !== Uncertainty.Hidden)
        text =
          placement.reason === Uncertainty.Inconsistent
            ? 'Screen positions unavailable. Use Move to…'
            : 'Move the pointer diagonally here to enable dragging between desktops.'
      if (this.hint === text) return
      this.hint = text
      render()
    }, lifetime)
  }

  #others() {
    const { wm } = this.ctx
    return Array.from(wm.engine.frame.get().outputs.keys(), (key) => wm.outputs.get(key)).filter(
      (other): other is DesktopOutput => Boolean(other) && other !== this.output,
    )
  }

  /** All connected targets, including the ones an empty desktop can only focus. */
  links(id: string | undefined) {
    const moves = this.current(id)
    return { targets: moves ? this.#outputs : this.#others(), moves }
  }

  /** A menu can display destinations while its own layer holds keyboard focus. */
  current(id: string | undefined) {
    const { wm, terminals } = this.ctx
    const mount = id && wm.views.mountOf(id)
    const registration = id && wm.views.mountKey(id)
    if (
      !id ||
      !mount ||
      !registration ||
      wm.engine.get(id)?.output !== this.output.id ||
      this.desktop.lifetime.aborted ||
      !terminals.transfers.available(id, mount)
    ) {
      this.#registration = undefined
      this.#grant = undefined
      this.#items = undefined
      this.#outputs = []
      return
    }
    const others = this.#others()
    const grant = terminals.visible(id)?.grant
    if (
      this.#registration === registration &&
      this.#grant === grant &&
      others.length === this.#outputs.length &&
      others.every((output, index) => this.#outputs[index] === output)
    )
      return this.#items
    this.#registration = registration
    this.#grant = grant
    this.#outputs = others
    this.#items = others.map((target) => {
      const item: DesktopDestination = {
        id: target.id,
        name: target.name,
        move: () => {
          if (
            !this.ctx.active() ||
            wm.engine.focusedId === null ||
            this.desktop.lifetime.aborted ||
            wm.views.mountKey(id) !== registration ||
            grant?.aborted ||
            !this.#items?.includes(item)
          )
            return
          terminals.transfers.choose(id, mount, target)
        },
      }
      return item
    })
    return this.#items
  }
}

export class DesktopWindows {
  #group?: AbortController
  main?: DesktopChoices

  constructor(
    private readonly ctx: ShellUiContext,
    private readonly renderMain: () => void,
    private readonly renderChild: (
      child: SecondaryDesktopDocument,
      output: DesktopOutput,
      choices: DesktopChoices,
    ) => void,
  ) {
    ctx.signal.addEventListener('abort', () => this.close(), { once: true })
  }

  async open() {
    const { main, signal, wm, bar } = this.ctx
    if (
      signal.aborted ||
      !this.ctx.active() ||
      wm.engine.frame.get().outputs.get(MAIN_OUTPUT)?.presentation !== Presentation.Windows
    )
      return
    this.#group ??= new AbortController()
    const request = new AbortController()
    const group = this.#group.signal
    const lifetime = AbortSignal.any([group, request.signal])
    try {
      const child = await openDesktopDocument(main.ownerDocument, lifetime)
      if (!child.read() || lifetime.aborted || !this.ctx.active()) return request.abort()
      this.#present(child)
      bar.dismissBanner(OPEN_FAILED)
    } catch (error) {
      request.abort()
      if (group.aborted) return
      bar.showBanner({
        id: OPEN_FAILED,
        title: 'Could not open another desktop',
        detail: describe(error),
        current: () => !group.aborted,
        actions: [
          { id: OPEN_FAILED, label: 'Retry', primary: true, onClick: () => void this.open() },
        ],
      })
    }
  }

  #present(child: SecondaryDesktopDocument) {
    const { wm, terminals } = this.ctx
    terminals.bindBackdrop(child.stage, child.lifetime)
    const { output, main, fit } = wm.attachDesktop(child)
    child.document.title = output.name + ' · Waffle OS'
    this.renderChild(child, output, new DesktopChoices(this.ctx, child, output))
    child.lifetime.throwIfAborted()
    fit()
    if (this.main) return
    const choices = new DesktopChoices(this.ctx, main, wm.outputs.main)
    this.main = choices
    main.lifetime.addEventListener(
      'abort',
      () => {
        if (this.main !== choices) return
        this.main = undefined
        this.renderMain()
      },
      { once: true },
    )
    terminals.transfers.subscribe(this.renderMain, main.lifetime)
    choices.observe(this.renderMain)
    this.renderMain()
  }

  close() {
    if (!this.#group) return
    const group = this.#group
    this.#group = undefined
    group.abort()
    this.ctx.bar.dismissBanner(OPEN_FAILED)
  }
}
