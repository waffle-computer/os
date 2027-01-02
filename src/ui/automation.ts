import type { Automation, Activity } from '../commands/automation'

const NOTICE_MS = 6000

/** Host-owned controls remain reachable when a guest has opened a fullscreen window. */
export function showAutomation(main: HTMLElement, automation: Automation, signal: AbortSignal) {
  const doc = main.ownerDocument
  let timer: number | undefined
  let bar: HTMLElement | undefined
  function mount() {
    const root = doc.createElement('div')
    const text = doc.createElement('span')
    const toggle = doc.createElement('button')
    root.className = 'wos-automation'
    text.setAttribute('aria-live', 'polite')
    toggle.type = 'button'
    toggle.addEventListener('mousedown', (event) => event.preventDefault(), { signal })
    toggle.addEventListener(
      'click',
      () => {
        if (automation.signal.aborted) automation.resume()
        else automation.stop()
      },
      { signal },
    )
    root.append(text, toggle)
    main.append(root)
    bar = root
    return { text, toggle }
  }
  let controls: ReturnType<typeof mount> | undefined
  function render({ text, pending, stopped }: Activity) {
    window.clearTimeout(timer)
    if (!text) {
      if (bar) bar.hidden = true
      return
    }
    controls ??= mount()
    controls.text.textContent = text
    controls.toggle.textContent = stopped ? 'Resume' : 'Stop'
    bar!.hidden = false
    if (!pending && !stopped)
      timer = window.setTimeout(() => {
        bar!.hidden = true
      }, NOTICE_MS)
  }
  automation.observe(render, signal)
  signal.addEventListener(
    'abort',
    () => {
      window.clearTimeout(timer)
      bar?.remove()
    },
    { once: true },
  )
}
