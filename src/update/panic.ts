import { reloadPage } from '../session/reload'

export const UPDATED = 'Waffle was updated'
export const RELOAD = 'Reload'
export const RETRY = 'Retry'
/** Shown while a failed console waits to learn whether an update removed the page's files. */
export const CHECKING_UPDATE = 'The console could not open. Checking for an update…'

interface Offer {
  readonly title: string
  readonly label: string
}

const UPDATE: Offer = { title: UPDATED, label: RELOAD }
/** The page has no code yet, so only a new document can try again. */
const START: Offer = { title: 'Waffle OS could not start', label: RETRY }

/**
 * Before a shell exists a native button owns keyboard activation. Each offer reloads the page, and
 * says so through `pressed` first. An offer that replaces a focused one keeps the focus.
 */
function show(
  panic: HTMLElement,
  offer: Offer,
  detail: string,
  signal?: AbortSignal,
  pressed?: () => void,
): void {
  if (signal?.aborted) return
  const focused = panic.contains(document.activeElement)
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'wos-btn is-primary'
  button.textContent = offer.label
  panic.setAttribute('role', 'alert')
  panic.replaceChildren(`${offer.title}\n${detail}\n\n`, button)
  panic.hidden = false
  if (focused) button.focus()
  button.addEventListener(
    'click',
    () => {
      if (button.disabled || !button.isConnected) return
      button.disabled = true
      pressed?.()
      void reloadPage().catch((error: unknown) => {
        if (button.isConnected) show(panic, offer, String(error), signal, pressed)
      })
    },
    { signal },
  )
}

export function offerReload(panic: HTMLElement, detail: string, signal?: AbortSignal): void {
  show(panic, UPDATE, detail, signal)
}

export function offerRetry(
  panic: HTMLElement,
  detail: string,
  signal: AbortSignal,
  pressed: () => void,
): void {
  show(panic, START, detail, signal, pressed)
}
