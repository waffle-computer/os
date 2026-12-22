import { BOOT_ABORT, MAIN_STARTED } from '../../scripts/update-contract'
import { offerReload } from './panic'
import { changed, CHECK_LIMIT_MS, documentId } from './verify'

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

async function checkEntry(entry: HTMLScriptElement): Promise<void> {
  const id = documentId()
  if (!id) return
  // Nothing else is shown for a missing entry, so there is no failure to hold back.
  const stop = AbortSignal.any([signal, AbortSignal.timeout(CHECK_LIMIT_MS)])
  if (!(await changed(entry.src, id, stop))) return
  const show = () => {
    window.dispatchEvent(new Event(BOOT_ABORT))
    const bootloader = document.getElementById('bootloader')
    if (bootloader) {
      bootloader.hidden = true
      bootloader.replaceChildren()
    }
    control = document.getElementById('panic') ?? undefined
    if (control) offerReload(control, `Could not load ${entry.src}`, signal)
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', show, { signal, once: true })
    return
  }
  show()
}
window.addEventListener('error', failed, { capture: true, signal })
