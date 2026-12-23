import { BOOT_ABORT, MAIN_STARTED } from '../../scripts/update-contract'
import { offerReload, offerRetry } from './panic'
import { changed, CHECK_LIMIT_MS, DEADLINE_MS, documentId, within } from './verify'

const controller = new AbortController()
const { signal } = controller
let control: HTMLElement | undefined

window.addEventListener(
  MAIN_STARTED,
  () => {
    controller.abort()
    if (!control) return
    control.hidden = true
    control.replaceChildren()
    control.removeAttribute('role')
  },
  { once: true },
)

function failed(event: Event): void {
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src]')
  if (!event.isTrusted || !entry || event.target !== entry) return
  window.removeEventListener('error', failed, true)
  void checkEntry(entry)
}

/** The page has the element that shows a failure once the document is parsed. */
function parsed(): Promise<void> {
  if (document.readyState !== 'loading') return Promise.resolve()
  return new Promise((resolve) => {
    document.addEventListener('DOMContentLoaded', () => resolve(), { signal, once: true })
  })
}

async function show(offer: (panic: HTMLElement) => void): Promise<void> {
  await parsed()
  if (signal.aborted) return
  window.dispatchEvent(new Event(BOOT_ABORT))
  const bootloader = document.getElementById('bootloader')
  if (bootloader) {
    bootloader.hidden = true
    bootloader.replaceChildren()
  }
  control = document.getElementById('panic') ?? undefined
  if (control) offer(control)
}

/**
 * Without a proven update the user can only try again. A later proof replaces that offer, unless the
 * user has taken it: the page is already loading again then.
 */
async function checkEntry(entry: HTMLScriptElement): Promise<void> {
  const id = documentId()
  const retried = new AbortController()
  const stop = AbortSignal.any([signal, retried.signal, AbortSignal.timeout(CHECK_LIMIT_MS)])
  const updated = id ? changed(entry.src, id, stop) : Promise.resolve(false)
  const detail = `Could not load ${entry.src}`
  if (!(await within(updated, DEADLINE_MS)))
    await show((panic) => offerRetry(panic, detail, signal, () => retried.abort()))
  if (await updated) await show((panic) => offerReload(panic, detail, signal))
}
window.addEventListener('error', failed, { capture: true, signal })
