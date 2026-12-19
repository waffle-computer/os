import { reloadPage } from '../session/reload'

export const UPDATED = 'Waffle was updated'
export const RELOAD = 'Reload'

/** Before a shell exists a native button owns keyboard activation. */
export function offerReload(panic: HTMLElement, detail: string, signal?: AbortSignal): void {
  if (signal?.aborted) return
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'wos-btn is-primary'
  button.textContent = RELOAD
  panic.setAttribute('role', 'alert')
  panic.replaceChildren(`${UPDATED}\n${detail}\n\n`, button)
  panic.hidden = false
  button.addEventListener(
    'click',
    () => {
      if (button.disabled || !button.isConnected) return
      button.disabled = true
      void reloadPage().catch((error: unknown) => {
        if (button.isConnected) offerReload(panic, String(error), signal)
      })
    },
    { signal },
  )
}
