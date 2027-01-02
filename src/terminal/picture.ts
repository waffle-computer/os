import type { Terminal } from 'ghostty-webgpu'

const READY = 'ready'
const RELEASED = 'released'
const TEXT_CLASS = 'wos-terminal-text'
/** The first failure can have ended a replacement renderer. Asking again starts the next one. */
const ATTEMPTS = 2

type PictureTerminal = Pick<
  Terminal,
  'appearance' | 'geometry' | 'prepareSurface' | 'readLines' | 'releaseSurface' | 'submittedFrame'
>

/**
 * The picture of a terminal that can be out of sight. If drawing it again has to wait, for instance
 * for a lost GPU, the terminal's text stands over the empty canvas until the picture is there.
 */
export class TerminalPicture {
  #released = false
  /** The wait for the picture. Aborted once the terminal hides again or closes. */
  #showing: AbortController | undefined
  #text: HTMLElement | undefined

  constructor(
    private readonly terminal: PictureTerminal,
    private readonly mount: () => HTMLElement,
    private readonly report: (error: unknown) => void,
    /** A restored mirror can be inside a held frame with no safe live rows. */
    private readonly displayed?: () => readonly string[],
  ) {}

  /** Gives the graphics memory back. Nothing is drawn until `show`, but all else goes on. */
  release(): void {
    this.dispose()
    this.#released = this.terminal.releaseSurface() === RELEASED
  }

  /** Draws a released terminal as it is now, before it returns if it can. */
  show(): void {
    if (!this.#released || this.#showing) return
    const drawing = this.terminal.prepareSurface()
    if (drawing === READY) return this.#drawn()
    this.#showing = new AbortController()
    this.refreshText()
    void this.#wait(drawing, this.#showing.signal)
  }

  /** Brings the text up to date after output. */
  refreshText(): void {
    if (!this.#showing && !this.#text) return
    this.#text ??= this.#createText()
    if (this.displayed) {
      this.#text.textContent = this.displayed().join('\n')
      return
    }
    const { rows, scrollbar } = this.terminal.geometry()
    const lines = this.terminal.readLines(scrollbar.offset, scrollbar.offset + rows)
    this.#text.textContent = lines.map(({ text }) => text).join('\n')
  }

  dispose(): void {
    this.#showing?.abort()
    this.#showing = undefined
    this.#removeText()
  }

  async #wait(first: ReturnType<Terminal['prepareSurface']>, signal: AbortSignal): Promise<void> {
    let drawing = first
    let failure: unknown = new Error('The terminal could not be drawn')
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await drawing
        if (signal.aborted) return
        if (result === READY) return this.#drawn()
      } catch (error) {
        if (signal.aborted) return
        failure = error
      }
      if (attempt === ATTEMPTS) break
      drawing = this.terminal.prepareSurface()
    }
    // The text stays and follows the output. The next `show` tries again.
    this.#showing = undefined
    this.report(failure)
  }

  #drawn(): void {
    this.#released = false
    this.#showing = undefined
    this.#removeText()
  }

  #removeText(): void {
    this.#text?.remove()
    this.#text = undefined
  }

  #createText(): HTMLElement {
    const mount = this.mount()
    const text = mount.ownerDocument.createElement('pre')
    const { font, theme } = this.terminal.appearance
    text.className = TEXT_CLASS
    text.setAttribute('aria-hidden', 'true')
    text.style.font = `${font.weight} ${font.size}px ${font.family}`
    // A controlled grid keeps its native cell size across documents. Submitted cells use CSS pixels.
    const displayed = this.terminal.submittedFrame
    text.style.lineHeight = displayed ? `${displayed.grid.cellHeight}px` : String(font.lineHeight)
    const { foreground } = theme
    if (foreground) text.style.color = `rgb(${foreground.r} ${foreground.g} ${foreground.b})`
    mount.append(text)
    return text
  }
}
