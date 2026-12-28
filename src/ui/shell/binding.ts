import { type KeyTarget, TouchKeys } from '../accessory'
import type { PromptView } from '../confirm-bar'
import type { ShellParts, ShellSlots } from '../host'
import { defaultTouchKeys } from '../shared-defaults'
import type { Stage, StageBinding, StageContext } from '../stage'
import { fitViewport } from '../viewport'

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

/** Owns the controls, observers and event routes for one attachment. */
export class ShellBinding implements StageBinding {
  readonly #owner = new AbortController()
  readonly signal = this.#owner.signal
  readonly keys: TouchKeys
  #releaseRow?: () => void
  #enabled = false

  constructor(
    readonly slots: ShellSlots,
    private readonly page: StageContext,
    readonly fail: (error: unknown) => void,
    target: () => KeyTarget | undefined,
  ) {
    this.keys = new TouchKeys(
      slots.touchKeys,
      page.roots.main,
      () => (this.enabled ? target() : undefined),
      this.signal,
      fail,
    )
  }

  get enabled(): boolean {
    return this.#enabled
  }

  mount<P extends ShellParts>(stage: Stage<P>, parts: P): void {
    const { signal, slots, page } = this
    const { main, stage: parent } = page.roots
    const { status, bar, pageKeys } = page
    this.#mountRow(parts)
    signal.throwIfAborted()
    const keys = stage.present(this, parts)
    signal.throwIfAborted()
    parts.prompts(
      {
        status: {
          get: () => status.get(),
          subscribe: (listener, lifetime) => {
            const owner = this.#promptLifetime(lifetime)
            status.subscribe(this.#promptUpdate(owner, listener), owner)
          },
        },
        statusElement: slots.status,
        bar: {
          attach: (build, lifetime) =>
            bar.attach(
              (owner) => this.#promptView(build(owner), owner),
              this.#promptLifetime(lifetime),
            ),
        },
        parent: main,
        before: parent,
        keys,
        pageKeys,
        onHide: () => {
          if (this.enabled) page.restoreFocus()
        },
      },
      signal,
    )
    signal.throwIfAborted()
    // Measure once the controls have taken their space.
    fitViewport(
      { main, stage: parent, touchKeys: slots.touchKeys },
      () => stage.fit?.(),
      () => stage.mobile?.() ?? false,
      signal,
    )
    signal.throwIfAborted()
    this.#enabled = true
  }

  #promptLifetime(lifetime?: AbortSignal): AbortSignal {
    if (!lifetime || lifetime === this.signal) return this.signal
    return AbortSignal.any([this.signal, lifetime])
  }

  // Setup errors belong to attach. A live presenter can replace itself during delivery.
  #promptUpdate<T>(owner: AbortSignal, update: (value: T) => void) {
    return (value: T) => {
      const { enabled } = this
      try {
        update(value)
      } catch (error) {
        if (!enabled) throw error
        if (!owner.aborted) this.fail(error)
      }
    }
  }

  #promptView(view: PromptView, owner: AbortSignal): PromptView {
    return {
      update: this.#promptUpdate(owner, (prompt) => view.update(prompt)),
      dispose: () => view.dispose(),
    }
  }

  #mountRow(parts: ShellParts): void {
    const { slots } = this
    const { main } = this.page.roots
    const row = slots.touchKeys
    const hidden = row.hidden
    const inert = row.inert
    const covered = row.hasAttribute('data-covered')
    const state = main.dataset.keys
    const previous = slots.status.textContent
    const styled = row.hasAttribute('data-wos-touch')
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
    this.keys.mount(parts.touchKeys, { defer: parts.touchKeys === defaultTouchKeys })
  }

  retire(): void {
    this.#enabled = false
    this.#owner.abort()
    this.#releaseRow?.()
    this.#releaseRow = undefined
  }
}
