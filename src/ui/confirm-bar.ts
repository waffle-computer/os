import type { FocusNode, KeymapEntry } from '@shaulavo/hotkeys'
import type { HostedKeys } from '../wm'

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
  /** Banner keys that run the action while the bar has focus. */
  readonly commands?: readonly BannerCommandValue[]
  readonly onClick: () => void
}

export interface BannerOptions {
  readonly id: string
  readonly title: string
  readonly detail?: string
  readonly actions: readonly BannerAction[]
  /**
   * A banner with actions to offer while no shell is live takes keyboard focus and handles its
   * keys, also while focus rests on nothing (a browser may drop it to `<body>` when another window
   * closes). Notices and live banners leave focus where it is.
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

/** What a banner's keys ask for; each action lists the commands it answers. */
export const BannerCommand = {
  /** `Enter`: the banner's main action. */
  Accept: 'banner.accept',
  Retry: 'banner.retry',
} as const

export type BannerCommandValue = (typeof BannerCommand)[keyof typeof BannerCommand]

const BANNER_CONTEXT = 'Banner'

/**
 * Plain keys, letters in either case. Bindings match modifiers exactly and never during IME
 * composition, so browser shortcuts (Ctrl/Cmd+R reloads), Alt chords and keys an input method is
 * still composing never run an action.
 */
const BANNER_KEYMAP: readonly KeymapEntry[] = [
  { keys: 'Enter', command: BannerCommand.Accept, context: BANNER_CONTEXT },
  { keys: 'Shift+Enter', command: BannerCommand.Accept, context: BANNER_CONTEXT },
  { keys: 'R', command: BannerCommand.Retry, context: BANNER_CONTEXT },
  { keys: 'Shift+R', command: BannerCommand.Retry, context: BANNER_CONTEXT },
]

const DEFAULT_CANCEL_LABEL = 'Cancel'
const LAYER_PREFIX = 'confirm:'
/** Focusable by script only, so a recovery banner can hold keyboard focus. */
const SCRIPT_FOCUS_TAB_INDEX = -1

/**
 * Host-owned `role="alertdialog"` confirmation and action bar rendered outside Ghostty, as a
 * normal flex child of `<main>` above the stage, so it pushes the console and windows down
 * instead of covering them. Serialized (at most one active confirmation); a live confirmation
 * never steals focus or global `Enter` from the terminal, cancels on `Escape` (a pending request
 * is a WM layer) or caller `AbortSignal`, and requires explicit click or keyboard focus into the
 * bar to confirm. One banner can be up as well: it makes way for a confirmation and is back once
 * that has its answer. Shown with `takeFocus`, it takes focus and handles its own keys.
 */
export class ConfirmBar {
  readonly #root: HTMLElement
  readonly #titleEl: HTMLElement
  readonly #detailEl: HTMLElement
  readonly #actionsEl: HTMLElement
  readonly #doc: Document
  readonly #layers: ConfirmLayers
  readonly #keys: HostedKeys
  readonly #node: FocusNode<KeyboardEvent>
  readonly #onHide?: () => void
  readonly #releaseKeys: (() => void)[] = []
  #nextToken = 1
  #active?: ActiveConfirmation
  /** Out of sight while a confirmation is pending. */
  #banner?: BannerOptions
  #actions: readonly BannerAction[] = []
  /** While a recovery banner is up, its keys also work while nothing holds focus. */
  #pageKeys: (() => void)[] = []

  /** Renders into `parent`, before `before` (appended when `null`); its keys bind through `keys`. */
  constructor(
    parent: HTMLElement,
    layers: ConfirmLayers,
    keys: HostedKeys,
    onHide?: () => void,
    before: HTMLElement | null = null,
  ) {
    this.#doc = parent.ownerDocument
    this.#layers = layers
    this.#keys = keys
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
    parent.insertBefore(bar, before)
    this.#node = keys.dispatcher.createNode({
      parent: keys.root,
      context: BANNER_CONTEXT,
      commands: {
        [BannerCommand.Accept]: (event) => this.#runKey(BannerCommand.Accept, event.source),
        [BannerCommand.Retry]: (event) => this.#runKey(BannerCommand.Retry, event.source),
      },
    })
    this.#releaseKeys.push(
      keys.addKeymap(BANNER_KEYMAP),
      keys.dispatcher.attachElement(this.#node, bar),
    )

    this.#root = bar
    this.#titleEl = titleEl
    this.#detailEl = detailEl
    this.#actionsEl = actionsEl
  }

  request(options: ConfirmRequestOptions, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false)
    if (this.#active) return Promise.reject(new ConfirmBusyError())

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

  /** Shows a banner in place of the last one: now, or once a pending confirmation has its answer. */
  showBanner(options: BannerOptions): void {
    this.#banner = options
    if (!this.#active) this.#renderBanner(options)
  }

  dismissBanner(id: string): void {
    if (this.#banner?.id !== id) return
    this.#banner = undefined
    if (!this.#active) this.#hide()
  }

  cancelAll(): void {
    this.#banner = undefined
    if (this.#active) {
      this.#settleActive(this.#active.token, false)
      return
    }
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
    for (const release of this.#releaseKeys.splice(0)) release()
    this.#node.remove()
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
    if (this.#banner) this.#renderBanner(this.#banner)
    active.resolve(accepted)
  }

  #renderBanner(options: BannerOptions): void {
    this.#render(options.id, options.title, options.detail, options.actions)
    if (!options.takeFocus) return
    this.#ownPageKeys()
    this.#root.tabIndex = SCRIPT_FOCUS_TAB_INDEX
    this.#root.focus()
  }

  #render(
    id: string,
    title: string,
    detail: string | undefined,
    actions: readonly BannerAction[],
  ): void {
    this.#root.dataset.confirmId = id
    this.#actions = actions
    this.#releasePageKeys()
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
      button.addEventListener('click', () => {
        if (this.#actions === actions && button.isConnected && this.#actionsEl.contains(button))
          action.onClick()
      })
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
   * With no element focused, a key lands on `<body>`: the banner's keys reach it there too, so a
   * recovery banner takes its focus back and handles the key as if it had kept focus.
   */
  #ownPageKeys(): void {
    this.#releasePageKeys()
    const { dispatcher } = this.#keys
    const page = [this.#doc.body, this.#doc.documentElement]
    this.#pageKeys = page.map((el) => dispatcher.attachElement(this.#node, el))
  }

  #releasePageKeys(): void {
    for (const release of this.#pageKeys.splice(0)) release()
  }

  /** Runs the action that answers `command`; `false` leaves the key to its target. */
  #runKey(command: BannerCommandValue, event: KeyboardEvent | null): boolean {
    if (!event || !this.#root.isConnected || !this.#takesKey(command, event.target)) return false
    const action = this.#actions.find((candidate) => candidate.commands?.includes(command))
    if (!action) return false
    if (!this.#root.contains(event.target as Node)) this.#root.focus()
    action.onClick()
    return true
  }

  /**
   * The bar takes keys aimed at itself, and a recovery banner also those aimed at the page itself.
   * `Enter` on one of its own buttons is left to the button's native activation, so it never runs
   * twice.
   */
  #takesKey(command: BannerCommandValue, target: EventTarget | null): boolean {
    if (this.#root.contains(target as Node)) {
      return command !== BannerCommand.Accept || !this.#actionsEl.contains(target as Node)
    }
    if (this.#pageKeys.length === 0) return false
    return target === this.#doc.body || target === this.#doc.documentElement
  }

  #hide(): void {
    const wasVisible = !this.#root.hidden
    this.#root.hidden = true
    delete this.#root.dataset.confirmId
    this.#actions = []
    this.#releasePageKeys()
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
