export const CONFIRM_BUSY_CODE = 'EBUSY'

export class ConfirmBusyError extends Error {
  readonly code = CONFIRM_BUSY_CODE
  constructor() {
    super('Another confirmation is already pending.')
  }
}

export interface ConfirmRequestOptions {
  readonly id: string
  readonly title: string
  readonly detail?: string
  readonly confirmLabel: string
  readonly cancelLabel?: string
  readonly danger?: boolean
}

export const BannerCommand = {
  Accept: 'banner.accept',
  Retry: 'banner.retry',
} as const

export type BannerCommandValue = (typeof BannerCommand)[keyof typeof BannerCommand]

export const Answer = { Cancel: 'cancel', Confirm: 'confirm' } as const

export interface BannerAction {
  readonly id: string
  readonly label: string
  readonly primary?: boolean
  readonly danger?: boolean
  readonly commands?: readonly BannerCommandValue[]
  readonly onClick: () => void
}

interface PromptContent {
  readonly id: string
  readonly title: string
  readonly detail?: string
  readonly actions: readonly BannerAction[]
  readonly takeFocus?: boolean
}

export interface Prompt extends PromptContent {
  /** Check again before deferred focus or paint. Actions make the same check on their own. */
  readonly isCurrent: () => boolean
}

export interface BannerOptions extends PromptContent {
  /** A failed operation needs an explicit choice even after Escape or detachment. */
  readonly persistentQuestion?: boolean
  /** Validate against the owner before presenting or accepting a decision. */
  readonly current?: () => boolean
  /** Retire all alternatives before handing the choice to its owner. */
  readonly once?: boolean
}

/** A live notice leaves the keyboard with the guest and stays until its owner withdraws it. */
type Notice = Omit<BannerOptions, 'takeFocus' | 'persistentQuestion' | 'once'>

export interface ConfirmLayers {
  open(layerId: string): void
  close(layerId: string): void
}

export interface PromptView {
  update(prompt: Prompt | null): void
  dispose(): void
}

interface Pending {
  readonly prompt: PromptContent
  readonly resolve: (accepted: boolean) => void
  readonly cleanup: () => void
}

interface Binding {
  readonly lifetime: AbortController
  readonly signal?: AbortSignal
  view?: PromptView
  shown?: PromptContent | null
  delivery?: Prompt | null
  updating?: boolean
}

const LAYER_PREFIX = 'confirm:'

/** One outstanding live decision. Only the current presentation may answer it. */
export class ConfirmBar {
  #binding?: Binding
  #pending?: Pending
  #banner?: BannerOptions
  #notices: Notice[] = []
  #layer?: { id: string; prompt: PromptContent }
  #nextLayer = 1

  constructor(private readonly layers: ConfirmLayers) {}

  get visible(): boolean {
    return this.#binding?.delivery?.isCurrent() ?? false
  }

  attach(
    build: (signal: AbortSignal) => PromptView,
    signal?: AbortSignal,
  ): Pick<PromptView, 'dispose'> {
    signal?.throwIfAborted()
    if (this.#binding) throw new Error('Prompt presenter already attached')
    const binding: Binding = { lifetime: new AbortController(), signal }
    this.#binding = binding
    const dispose = () => this.#detach(binding)
    signal?.addEventListener('abort', dispose, { once: true, signal: binding.lifetime.signal })
    try {
      binding.view = build(binding.lifetime.signal)
      if (this.#binding !== binding) binding.view.dispose()
      else this.#refresh()
      return { dispose }
    } catch (error) {
      dispose()
      throw error
    }
  }

  request(options: ConfirmRequestOptions, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || !this.#binding?.view || this.#binding.signal?.aborted)
      return Promise.resolve(false)
    if (this.#pending || (this.#banner?.persistentQuestion && this.#current()))
      return Promise.reject(new ConfirmBusyError())
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const cancel = () => this.#settle(false)
    const { id, title, detail, confirmLabel, cancelLabel, danger } = options
    const actions = [
      { id: Answer.Cancel, label: cancelLabel ?? 'Cancel', onClick: cancel },
      {
        id: Answer.Confirm,
        label: confirmLabel,
        primary: true,
        danger,
        onClick: () => this.#settle(!signal?.aborted),
      },
    ]
    this.#pending = {
      prompt: { id, title, detail, actions },
      resolve,
      cleanup: () => signal?.removeEventListener('abort', cancel),
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      this.#refresh()
    } catch {
      // Delivery retired the presenter and settled this request. Return that same decision.
    }
    return promise
  }

  showBanner(options: BannerOptions): void {
    this.#banner = options
    this.#refresh()
  }

  /** The newest notice leads. Only a notice from the same source replaces an earlier one. */
  showNotice(options: Notice): void {
    this.#notices = this.#notices.filter((notice) => notice.id !== options.id).concat(options)
    this.#refresh()
  }

  dismissBanner(id: string): void {
    if (this.#banner?.id === id) this.#banner = undefined
    else {
      const index = this.#notices.findIndex((notice) => notice.id === id)
      if (index < 0) return
      this.#notices.splice(index, 1)
    }
    this.#refresh()
  }

  cancelAll(): void {
    this.#banner = undefined
    this.#notices.length = 0
    this.#settle(false)
  }

  /** A presentation without a layer stack sends Escape directly to its current question. */
  dismissActiveLayer(): boolean {
    if (!this.#layer || !this.visible) return false
    this.handleLayerDismissed(this.#layer.id)
    return true
  }

  handleLayerDismissed(layerId: string): void {
    if (this.#layer?.id !== layerId) return
    this.#layer = undefined
    if (this.#pending) return this.#settle(false)
    // Escape retires the question. The failure still needs a decision.
    if (!this.#banner?.persistentQuestion) return
    this.#banner = { ...this.#banner, persistentQuestion: false }
    this.#refresh()
  }

  #settle(accepted: boolean): void {
    this.#resolve(accepted)
    this.#refresh()
  }

  #resolve(accepted: boolean): void {
    const pending = this.#pending
    this.#pending = undefined
    pending?.cleanup()
    pending?.resolve(accepted)
  }

  #detach(binding: Binding): void {
    if (this.#binding !== binding) return
    this.#binding = undefined
    const layer = this.#layer
    this.#layer = undefined
    this.#resolve(false)
    // Closing the layer may immediately mount a replacement with the same page keys.
    binding.lifetime.abort()
    try {
      binding.view?.dispose()
    } finally {
      if (layer) this.layers.close(layer.id)
    }
  }

  #current(): PromptContent | null {
    if (this.#pending) return this.#pending.prompt
    if (!this.#banner?.takeFocus && !this.#banner?.persistentQuestion) {
      const notice = this.#notices.findLast((item) => item.current?.() !== false)
      if (notice) return notice
    }
    if (this.#banner?.current && !this.#banner.current()) return null
    return this.#banner ?? null
  }

  #closeLayer(): void {
    const layer = this.#layer
    if (!layer) return
    this.#layer = undefined
    this.layers.close(layer.id)
  }

  // Closing and opening a layer can both call back into the owner.
  #syncLayer(prompt: PromptContent | null): boolean {
    if (this.#layer && this.#layer.prompt !== prompt) {
      this.#closeLayer()
      return false
    }
    if (!prompt || this.#layer || (!this.#pending && !this.#banner?.persistentQuestion)) return true
    this.#layer = { id: LAYER_PREFIX + this.#nextLayer++, prompt }
    this.layers.open(this.#layer.id)
    return false
  }

  #refresh(): void {
    const binding = this.#binding
    if (!binding?.view) return this.#closeLayer()
    if (binding.updating) return
    binding.updating = true
    try {
      while (binding === this.#binding) {
        const prompt = this.#current()
        if (!this.#syncLayer(prompt)) continue
        if (binding.shown === prompt) break
        binding.shown = prompt
        binding.delivery = prompt && this.#scoped(binding, prompt)
        binding.view.update(binding.delivery)
      }
    } catch (error) {
      this.#detach(binding)
      throw error
    } finally {
      binding.updating = false
    }
  }

  #scoped(binding: Binding, prompt: PromptContent): Prompt {
    const { id, title, detail, takeFocus } = prompt
    const isCurrent = (): boolean =>
      binding === this.#binding &&
      !binding.signal?.aborted &&
      binding.delivery === delivery &&
      this.#current() === prompt
    const actions = prompt.actions.map((action) => ({
      ...action,
      onClick: () => {
        if (!isCurrent()) return
        if (prompt !== this.#banner || !this.#banner.once) return action.onClick()
        this.#banner = undefined
        try {
          action.onClick()
        } finally {
          this.#refresh()
        }
      },
    }))
    const delivery: Prompt = { id, title, detail, takeFocus, actions, isCurrent }
    return delivery
  }
}

export function summarizeHeldPaths(paths: readonly string[]): string {
  const limit = 3
  if (paths.length <= limit) return paths.join(', ')
  const head = paths.slice(0, limit).join(', ')
  return `${head} (+${paths.length - limit} more)`
}
