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

export interface BannerAction {
  readonly id: string
  readonly label: string
  readonly primary?: boolean
  readonly danger?: boolean
  readonly onClick: () => void
}

export interface BannerOptions {
  readonly id: string
  readonly title: string
  readonly detail?: string
  readonly actions: readonly BannerAction[]
}

interface ActiveConfirmation {
  readonly token: number
  readonly id: string
  readonly layerId: string
  readonly resolve: (accepted: boolean) => void
  readonly cleanup: () => void
}

/** The window manager's layer stack, which owns `Escape` for pending requests. */
export interface ConfirmLayers {
  open(layerId: string): void
  close(layerId: string): void
}

const DEFAULT_CANCEL_LABEL = 'Cancel'
const LAYER_PREFIX = 'confirm:'

/**
 * Host-owned `role="alertdialog"` confirmation and action bar rendered outside Ghostty.
 * Serialized (at most one active confirmation), never steals focus or global `Enter` from
 * the terminal, cancels on `Escape` (a pending request is a WM layer) or caller `AbortSignal`,
 * and requires explicit click or keyboard focus into the bar to confirm.
 */
export class ConfirmBar {
  readonly #root: HTMLElement
  readonly #titleEl: HTMLElement
  readonly #detailEl: HTMLElement
  readonly #actionsEl: HTMLElement
  readonly #doc: Document
  readonly #layers: ConfirmLayers
  readonly #onHide?: () => void
  #nextToken = 1
  #active?: ActiveConfirmation
  #bannerId?: string

  constructor(overlayRoot: HTMLElement, layers: ConfirmLayers, onHide?: () => void) {
    this.#doc = overlayRoot.ownerDocument
    this.#layers = layers
    this.#onHide = onHide
    const bar = this.#doc.createElement('div')
    bar.className = 'wos-confirm-bar'
    bar.setAttribute('role', 'alertdialog')
    bar.setAttribute('aria-modal', 'false')
    bar.hidden = true

    const copy = this.#doc.createElement('div')
    copy.className = 'wos-confirm-copy'

    const titleEl = this.#doc.createElement('div')
    titleEl.className = 'wos-confirm-title'
    const detailEl = this.#doc.createElement('div')
    detailEl.className = 'wos-confirm-detail'
    detailEl.hidden = true
    copy.append(titleEl, detailEl)

    const actionsEl = this.#doc.createElement('div')
    actionsEl.className = 'wos-confirm-actions'

    bar.append(copy, actionsEl)
    overlayRoot.append(bar)

    this.#root = bar
    this.#titleEl = titleEl
    this.#detailEl = detailEl
    this.#actionsEl = actionsEl
  }

  get activeId(): string | undefined {
    return this.#active?.id ?? this.#bannerId
  }

  request(options: ConfirmRequestOptions, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false)
    if (this.#active) return Promise.reject(new ConfirmBusyError())

    this.#bannerId = undefined
    const token = this.#nextToken++
    const layerId = `${LAYER_PREFIX}${token}`

    return new Promise<boolean>((resolve) => {
      const onAbort = () => this.#settleActive(token, false)
      signal?.addEventListener('abort', onAbort, { once: true })
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort)
      }
      this.#active = { token, id: options.id, layerId, resolve, cleanup }
      this.#layers.open(layerId)
      this.#render(options.id, options.title, options.detail, [
        {
          id: 'cancel',
          label: options.cancelLabel ?? DEFAULT_CANCEL_LABEL,
          onClick: () => this.#settleActive(token, false),
        },
        {
          id: 'confirm',
          label: options.confirmLabel,
          primary: true,
          danger: options.danger,
          onClick: () => this.#settleActive(token, true),
        },
      ])
    })
  }

  showBanner(options: BannerOptions): void {
    if (this.#active) return
    this.#bannerId = options.id
    this.#render(options.id, options.title, options.detail, options.actions)
  }

  dismissBanner(id?: string): void {
    if (this.#active) return
    if (id !== undefined && this.#bannerId !== id) return
    this.#bannerId = undefined
    this.#hide()
  }

  cancelAll(): void {
    if (this.#active) {
      this.#settleActive(this.#active.token, false)
      return
    }
    this.#bannerId = undefined
    this.#hide()
  }

  /** The layer stack dismissed a pending request (`Escape`): it settles as declined now. */
  handleLayerDismissed(layerId: string): void {
    const active = this.#active
    if (active?.layerId !== layerId) return
    this.#settle(active, false)
  }

  dispose(): void {
    this.cancelAll()
    this.#root.remove()
  }

  #settleActive(token: number, accepted: boolean): void {
    const active = this.#active
    if (!active || active.token !== token) return
    this.#layers.close(active.layerId)
    this.#settle(active, accepted)
  }

  #settle(active: ActiveConfirmation, accepted: boolean): void {
    if (this.#active !== active) return
    this.#active = undefined
    active.cleanup()
    this.#hide()
    active.resolve(accepted)
  }

  #render(
    id: string,
    title: string,
    detail: string | undefined,
    actions: readonly BannerAction[],
  ): void {
    this.#root.dataset.confirmId = id
    this.#titleEl.textContent = title
    this.#detailEl.textContent = detail ?? ''
    this.#detailEl.hidden = !detail
    this.#actionsEl.replaceChildren()
    for (const action of actions) {
      const button = this.#doc.createElement('button')
      button.type = 'button'
      button.className = this.#buttonClass(action)
      button.dataset.action = action.id
      button.textContent = action.label
      button.addEventListener('click', () => action.onClick())
      this.#actionsEl.append(button)
    }
    this.#root.hidden = false
  }

  #buttonClass(action: BannerAction): string {
    if (action.danger) return 'wos-confirm-btn is-danger'
    if (action.primary) return 'wos-confirm-btn is-primary'
    return 'wos-confirm-btn'
  }

  #hide(): void {
    const wasVisible = !this.#root.hidden
    this.#root.hidden = true
    delete this.#root.dataset.confirmId
    this.#actionsEl.replaceChildren()
    if (wasVisible) this.#onHide?.()
  }
}

export function summarizeHeldPaths(paths: readonly string[]): string {
  const limit = 3
  if (paths.length <= limit) return paths.join(', ')
  const head = paths.slice(0, limit).join(', ')
  return `${head} (+${paths.length - limit} more)`
}
