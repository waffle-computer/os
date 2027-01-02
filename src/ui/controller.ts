/** Only the page's selected stage can supply terminal output to the browser driver. */
interface PageController {
  visibleLines(): readonly string[]
}

let active: PageController | undefined

export function setController(controller: PageController, signal: AbortSignal): void {
  signal.throwIfAborted()
  active = controller
  signal.addEventListener(
    'abort',
    () => {
      if (active === controller) active = undefined
    },
    { once: true },
  )
}

export const visibleLines = (): readonly string[] => active?.visibleLines() ?? []
