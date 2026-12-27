import type { ResolvedTerminalAppearance, TerminalStyles } from '../terminal/appearance'

/** Where the system writes: Console mode's terminal, or the text on Desktop mode's stage. */
export interface SystemScreen {
  write(bytes: Uint8Array): void | Promise<void>
  clear(): void
  visibleLines(): readonly string[]
  dispose(): void
}

const LOG_CLASS = 'wos-system-log'
const PROPERTY = {
  Foreground: '--wos-log-foreground',
  SelectedBackground: '--wos-log-selected-background',
  SelectedForeground: '--wos-log-selected-foreground',
} as const

const KEPT = 64 * 1024
/** How far the text grows past `KEPT` before its oldest lines go, so that not every write trims it. */
const SLACK = 16 * 1024
/** A sequence cut off for longer than this isn't one. */
const PENDING_LIMIT = 4 * 1024
const NEWLINE = '\n'

/* oxlint-disable no-control-regex -- Terminal sequences are made of control characters. */
/** CSI, then the string sequences (OSC, DCS, SOS, PM, APC), then the short escapes and controls. */
const CONTROLS =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[0-~])|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g
/** What a write ended in the middle of. */
const UNFINISHED = /(?:\x1b(?:\[[0-?]*[ -/]*|[\]PX^_][^\x07\x1b]*\x1b?|[ -/]*)|\r)$/
/* oxlint-enable no-control-regex */
const RETURN = '\r'
/** Several in a row do no more than one. */
const RETURNS = /\r+/g
const LINE_ENDS = /\r?\n|\r/g

/** Guest output as plain text, across writes that split a character or a sequence. */
export class PlainText {
  readonly #decoder = new TextDecoder()
  #pending = ''

  read(bytes: Uint8Array): string {
    const output = this.#pending + this.#decoder.decode(bytes, { stream: true })
    const text = output.replace(RETURNS, RETURN)
    const cut = UNFINISHED.exec(text)
    const end = cut && text.length - cut.index < PENDING_LIMIT ? cut.index : text.length
    this.#pending = text.slice(end)
    return text.slice(0, end).replace(LINE_ENDS, NEWLINE).replace(CONTROLS, '')
  }
}

/** A mouse click with no selection: the reader isn't copying anything. */
function plainClick(event: MouseEvent, doc: Document): boolean {
  if ('pointerType' in event && event.pointerType !== 'mouse') return false
  return doc.getSelection()?.isCollapsed ?? true
}

/**
 * The system's messages as text on Desktop mode's stage: the last 64 KiB of this boot. It looks like
 * a terminal and takes no input. One text node holds it all, so a selection survives new lines.
 */
export class SystemLog implements SystemScreen {
  readonly #root: HTMLElement
  readonly #text: Text
  readonly #events = new AbortController()
  #plain = new PlainText()

  /** `clicked`: typing should go on where it was, because the click only took the focus. */
  constructor(mount: HTMLElement, styles: TerminalStyles, clicked: () => void) {
    const doc = mount.ownerDocument
    const root = doc.createElement('div')
    root.className = LOG_CLASS
    const text = doc.createElement('pre')
    this.#text = doc.createTextNode('')
    text.append(this.#text)
    root.append(text)
    mount.append(root)
    this.#root = root
    const { signal } = this.#events
    root.addEventListener('click', (event) => plainClick(event, doc) && clicked(), { signal })
    const unfollow = styles.follow((appearance) => this.#draw(appearance))
    signal.addEventListener('abort', unfollow, { once: true })
  }

  write(bytes: Uint8Array): void {
    this.#append(this.#plain.read(bytes))
  }

  /** A line from the page itself, outside the guest's terminal. */
  notice(text: string): void {
    const { data } = this.#text
    const start = data && !data.endsWith(NEWLINE) ? NEWLINE : ''
    this.#append(`${start}${text}${NEWLINE}`)
  }

  clear(): void {
    this.#plain = new PlainText()
    this.#text.data = ''
  }

  visibleLines(): readonly string[] {
    return this.#text.data.split(NEWLINE)
  }

  dispose(): void {
    this.#events.abort()
    this.#root.remove()
  }

  #append(more: string): void {
    if (!more) return
    const text = this.#text
    text.appendData(more)
    if (text.length <= KEPT + SLACK) return
    const start = text.length - KEPT
    const line = text.data.indexOf(NEWLINE, start)
    // A line longer than the slack loses its start instead of taking what is left with it.
    const whole = line >= 0 && line - start < SLACK
    text.deleteData(0, whole ? line + 1 : start)
  }

  #draw({ font, foreground, selection }: ResolvedTerminalAppearance): void {
    const { style } = this.#root
    style.fontFamily = font.family
    style.fontSize = `${font.size}px`
    style.setProperty(PROPERTY.Foreground, foreground)
    style.setProperty(PROPERTY.SelectedBackground, selection.background)
    style.setProperty(PROPERTY.SelectedForeground, selection.foreground)
  }
}
