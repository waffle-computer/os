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
  /** Keys (`KeyboardEvent.key`, letters in any case) that run the action while the bar has focus. */
  readonly keys?: readonly string[]
  readonly onClick: () => void
}

export interface BannerOptions {
  readonly id: string
  readonly title: string
  readonly detail?: string
  readonly actions: readonly BannerAction[]
  /**
   * Recovery banners, shown when no shell is live, take keyboard focus and handle their keys,
   * also while focus rests on nothing (a browser may drop it to `<body>` when another window
   * closes). Live banners never take focus from the terminal.
   */
  readonly takeFocus?: boolean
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
const ENTER_KEY = 'Enter'
/** `KeyboardEvent.key` while an input method editor is handling the key. */
const IME_PROCESS_KEY = 'Process'
const KEYDOWN_EVENT = 'keydown'
/** Focusable by script only, so a recovery banner can hold keyboard focus. */
const SCRIPT_FOCUS_TAB_INDEX = -1

/**
 * Browser shortcuts (Ctrl/Cmd+R reloads, Ctrl+T opens a tab) and keys an input method is still
 * composing are never banner keys.
 */
function isPlainKey(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false
  return !event.isComposing && event.key !== IME_PROCESS_KEY
}

function matchesKey(action: BannerAction, key: string): boolean {
  const pressed = key.length === 1 ? key.toLowerCase() : key
  return action.keys?.includes(pressed) ?? false
}

/**
 * Host-owned `role="alertdialog"` confirmation and action bar rendered outside Ghostty, as a
 * normal flex child of `<main>` above the stage, so it pushes the console and windows down
 * instead of covering them. Serialized (at most one active confirmation); a live confirmation
 * never steals focus or global `Enter` from the terminal, cancels on `Escape` (a pending request
 * is a WM layer) or caller `AbortSignal`, and requires explicit click or keyboard focus into the
 * bar to confirm. Recovery banners take focus and handle their own keys.
 */
export class ConfirmBar {
  readonly #root: HTMLElement
  readonly #titleEl: HTMLElement
  readonly #detailEl: HTMLElement
  readonly #actionsEl: HTMLElement
  readonly #doc: Document
  readonly #layers: ConfirmLayers
  readonly #onHide?: () => void
  readonly #abort = new AbortController()
  #nextToken = 1
  #active?: ActiveConfirmation
  #bannerId?: string
  #actions: readonly BannerAction[] = []
  /** A recovery banner is up: its keys also work while nothing holds focus. */
  #ownsPageKeys = false

  /** Renders into `parent`, before `before` (appended when `null`). */
  constructor(
    parent: HTMLElement,
    layers: ConfirmLayers,
    onHide?: () => void,
    before: HTMLElement | null = null,
  ) {
    this.#doc = parent.ownerDocument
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
    bar.addEventListener(KEYDOWN_EVENT, (event) => this.#onKeyDown(event))
    this.#doc.addEventListener(KEYDOWN_EVENT, (event) => this.#onPageKeyDown(event), {
      signal: this.#abort.signal,
    })
    parent.insertBefore(bar, before)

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
    this.#ownsPageKeys = Boolean(options.takeFocus)
    if (!options.takeFocus) return
    this.#root.tabIndex = SCRIPT_FOCUS_TAB_INDEX
    this.#root.focus()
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
    this.#abort.abort()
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
    this.#actions = actions
    this.#ownsPageKeys = false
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
    if (action.danger) return 'wos-btn is-danger'
    if (action.primary) return 'wos-btn is-primary'
    return 'wos-btn'
  }

  /**
   * A focused bar runs the action bound to a key. `Enter` on one of its own buttons is left to
   * the button's native activation, so it never runs twice.
   */
  #onKeyDown(event: KeyboardEvent): void {
    const onOwnButton =
      event.target !== this.#root && this.#actionsEl.contains(event.target as Node)
    if (event.key === ENTER_KEY && onOwnButton) return
    this.#runKey(event)
  }

  /**
   * With no element focused, the key lands on `<body>`: a recovery banner takes its focus back,
   * then handles the key as if it had kept focus.
   */
  #onPageKeyDown(event: KeyboardEvent): void {
    if (!this.#ownsPageKeys || !isPlainKey(event)) return
    const target = event.target
    if (target !== this.#doc.body && target !== this.#doc.documentElement) return
    this.#root.focus()
    this.#runKey(event)
  }

  #runKey(event: KeyboardEvent): void {
    if (!isPlainKey(event)) return
    const action = this.#actions.find((candidate) => matchesKey(candidate, event.key))
    if (!action) return
    event.preventDefault()
    action.onClick()
  }

  #hide(): void {
    const wasVisible = !this.#root.hidden
    this.#root.hidden = true
    delete this.#root.dataset.confirmId
    this.#actions = []
    this.#ownsPageKeys = false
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
