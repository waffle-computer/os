/** On a frame: another window hides all of it. */
export const COVERED = 'data-wm-covered'
/** On a frame: a gesture has begun that can bring it into view. */
const EXPECTED = 'data-wm-expected'
/** The attributes that say whether the user sees a frame, or is about to. */
const SHOWN_BY = ['hidden', COVERED, EXPECTED]

/** Whether the user sees `frame`, or can the moment a gesture goes on. */
export function isFrameShown(frame: HTMLElement): boolean {
  if (frame.hasAttribute(EXPECTED)) return true
  return !frame.hidden && !frame.hasAttribute(COVERED)
}

export function expectFrame(frame: HTMLElement, expected: boolean): void {
  frame.toggleAttribute(EXPECTED, expected)
}

/**
 * Tells of the frames for which `isFrameShown` may have changed, when the task that did it ends and
 * before the browser paints.
 */
export class FrameShownObserver {
  readonly #observer: MutationObserver | undefined

  constructor(doc: Document, changed: (frame: Node) => void, signal: AbortSignal) {
    const view = doc.defaultView
    if (!view) return
    const observer = new view.MutationObserver((records) => {
      for (const frame of new Set(records.map(({ target }) => target))) changed(frame)
    })
    this.#observer = observer
    signal.addEventListener('abort', () => observer.disconnect(), { once: true })
  }

  observe(frame: HTMLElement): void {
    this.#observer?.observe(frame, { attributeFilter: SHOWN_BY })
  }
}
