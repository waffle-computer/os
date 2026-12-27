import { defaultFrame } from '../../wm/defaults'
import type { WindowView, WmPartView } from '../../wm'
import { type KeyTarget, TouchKeys } from '../accessory'
import type { ConfirmBar } from '../confirm-bar'
import { defaultTouchKeys } from '../defaults'
import type { ShellOptions, ShellParts, ShellSlots } from '../host'
import type { StatusLine } from '../status'
import { fitViewport } from '../viewport'
import type { ShellUi } from './ui'
import type { ShellWm } from './wm'

/** Keep the clients measurable while the surrounding controls are absent. */
export function conceal(
  stage: HTMLElement,
  bounds: Pick<DOMRectReadOnly, 'width' | 'height'> = stage.getBoundingClientRect(),
): () => void {
  const { style, inert } = stage
  const { visibility, flex, width, height } = style
  stage.inert = true
  style.visibility = 'hidden'
  if (bounds.width && bounds.height) {
    style.flex = 'none'
    style.width = bounds.width + 'px'
    style.height = bounds.height + 'px'
  }
  return () => {
    Object.assign(style, { visibility, flex, width, height })
    stage.inert = inert
  }
}

interface Presentation {
  readonly wm: ShellWm
  readonly bar: ConfirmBar
  readonly status: StatusLine
  target(): KeyTarget | undefined
  restoreFocus(): void
  renderKeys(): void
  fail(error: unknown): void
}

/** Owns only controls, observers and event routes for one attachment. */
export class ShellBinding {
  readonly owner = new AbortController()
  readonly signal = this.owner.signal
  ui?: ShellUi
  keys?: TouchKeys
  #releaseRow?: () => void
  #enabled = false
  get enabled(): boolean {
    return this.#enabled
  }

  activate({ main, stage }: ShellOptions['roots'], fit: () => void): void {
    this.signal.throwIfAborted()
    // Measure only once the mode's controls have taken their space.
    fitViewport({ main, stage, touchKeys: this.slots.touchKeys }, fit, this.signal)
    this.signal.throwIfAborted()
    this.#enabled = true
  }

  constructor(
    readonly slots: ShellSlots,
    readonly parts: ShellParts,
  ) {}

  mount(options: ShellOptions, page: Presentation): void {
    const { signal, slots } = this
    const { main, stage } = options.roots
    const { wm, status, bar } = page
    const row = slots.touchKeys
    const hidden = row.hidden
    const inert = row.inert
    const covered = row.hasAttribute('data-covered')
    const state = main.dataset.keys
    const previous = slots.status.textContent
    const styled = row.hasAttribute('data-wos-touch')
    const keys = new TouchKeys(
      row,
      main,
      () => (this.enabled ? page.target() : undefined),
      signal,
      page.fail,
    )
    this.keys = keys
    this.#releaseRow = () => {
      row.toggleAttribute('data-wos-touch', styled)
      row.hidden = hidden
      row.inert = inert
      row.toggleAttribute('data-covered', covered)
      if (state === undefined) delete main.dataset.keys
      else main.dataset.keys = state
      slots.status.textContent = previous
    }
    row.toggleAttribute('data-wos-touch', true)
    keys.mount(this.parts.touchKeys, { defer: this.parts.touchKeys === defaultTouchKeys })
    signal.throwIfAborted()
    const { prompts, frame: build, dragHint, picker, animate } = this.parts
    const frame = this.#frameBuilder(build, page)
    const pageKeys = options.pageKeys ?? false
    wm.present(
      { dragHint, picker, frame, animate, footer: keys, inputRoots: [main], pageKeys },
      signal,
      build === defaultFrame,
    )
    prompts(
      {
        status,
        statusElement: slots.status,
        bar: {
          attach: (build, lifetime) =>
            bar.attach(
              build,
              lifetime && lifetime !== signal ? AbortSignal.any([signal, lifetime]) : signal,
            ),
        },
        parent: main,
        before: stage,
        keys: wm.keys,
        pageKeys,
        onHide: () => {
          if (this.enabled) page.restoreFocus()
        },
      },
      signal,
    )
    signal.throwIfAborted()
    wm.engine.frame.subscribe(() => {
      if (!signal.aborted) page.renderKeys()
    }, signal)
    page.renderKeys()
  }

  #frameBuilder(build: ShellParts['frame'], page: Presentation): ShellParts['frame'] {
    return (context) => {
      // A callback may dispose this view before throwing. Only the caller of attach owns rollback.
      const live = this.enabled
      try {
        const part = build(context)
        return this.#guardUpdates(part, page)
      } catch (error) {
        if (!live) throw error
        if (!this.signal.aborted) page.fail(error)
        // Detach aborted this decoration. The WM only calls dispose on the result.
        return { update() {}, dispose() {} }
      }
    }
  }

  #guardUpdates(part: WmPartView<WindowView>, page: Presentation): WmPartView<WindowView> {
    return {
      update: (model) => {
        const live = this.enabled
        try {
          part.update(model)
        } catch (error) {
          if (!live) throw error
          if (!this.signal.aborted) page.fail(error)
        }
      },
      dispose: () => part.dispose(),
    }
  }

  retire(): void {
    this.#enabled = false
    this.owner.abort()
    this.#releaseRow?.()
    this.#releaseRow = undefined
    this.ui = undefined
    this.keys = undefined
  }
}
