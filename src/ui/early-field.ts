import {
  isInterruptKey,
  isPasteShortcut,
  keyInput,
  macEdit,
  type TypedInput,
} from '../terminal/key-input'
import { stroke } from '../terminal/keys'
import { TypingQueue, type EarlyInput } from './early-input'

const FieldEvent = {
  KeyDown: 'keydown',
  BeforeInput: 'beforeinput',
  Input: 'input',
  CompositionStart: 'compositionstart',
  CompositionEnd: 'compositionend',
  Paste: 'paste',
} as const
const InputKind = { Key: 'key', Text: 'text', Paste: 'paste' } as const

const PLAIN_TEXT = 'text/plain'
const NEWLINE = '\n'
const ENTER = 'Enter'
const LINE_BREAKS: ReadonlySet<string> = new Set(['insertLineBreak', 'insertParagraph'])
const PASTES: ReadonlySet<string> = new Set(['insertFromPaste', 'insertFromDrop'])
/** A soft keyboard's deletions. On an empty field they change nothing, so no `input` follows. */
const DELETIONS: Readonly<Record<string, string>> = {
  deleteContentBackward: 'Backspace',
  deleteContentForward: 'Delete',
}
/** More bytes than any key sends. */
const KEY_SIZE = 16

/** The view that opens in the field's place. */
export interface FieldSuccessor {
  focus(): void
  type(input: TypedInput): void
}

/** An unseen text field that asks a soft keyboard for what Ghostty's own asks for. */
function createField(doc: Document): HTMLTextAreaElement {
  const field = doc.createElement('textarea')
  field.className = 'sr-only'
  field.setAttribute('aria-label', 'Terminal input')
  // The field is empty at each letter, which a keyboard would take for the start of a sentence.
  field.setAttribute('autocapitalize', 'off')
  field.setAttribute('autocorrect', 'off')
  field.setAttribute('autocomplete', 'off')
  field.spellcheck = false
  // iOS zooms the page into a focused field with smaller text.
  field.style.fontSize = '16px'
  return field
}

/**
 * Takes the keyboard in a terminal's place until its view opens: an unseen text field. It keeps
 * the keys, pastes and text as they come, in order, and the view encodes them as if they had been
 * typed there. The field holds no text for long: what lands in it is taken out at once.
 */
export class EarlyField {
  /** The touch-key row's keys, while there is no view. */
  readonly keys = {
    press: (code: string, control = false) => this.#press(code, control),
    toggleControl: () => {},
  }
  readonly #field: HTMLTextAreaElement
  readonly #input: EarlyInput
  readonly #typed = new TypingQueue<TypedInput>()
  readonly #encoder = new TextEncoder()
  #composing = false

  constructor(mount: HTMLElement, input: EarlyInput) {
    const field = createField(mount.ownerDocument)
    field.addEventListener(FieldEvent.KeyDown, (event) => this.#key(event))
    field.addEventListener(FieldEvent.BeforeInput, (event) => this.#delete(event))
    field.addEventListener(FieldEvent.Input, (event) => this.#inserted(event as InputEvent))
    field.addEventListener(FieldEvent.CompositionStart, () => this.#compose(true))
    field.addEventListener(FieldEvent.CompositionEnd, () => this.#compose(false))
    field.addEventListener(FieldEvent.Paste, (event) => this.#paste(event))
    mount.append(field)
    this.#field = field
    this.#input = input
  }

  focus(): void {
    this.#field.focus({ preventScroll: true })
  }

  /** The view opened in the field's place: it takes the typing, and the keyboard if the field had it. */
  handTo(view: FieldSuccessor): void {
    // Focus leaving the field commits a word still being composed there, which is typed first.
    if (this.#field.ownerDocument.activeElement === this.#field) view.focus()
    this.#compose(false)
    for (const input of this.#typed.take()) view.type(input)
    this.remove()
  }

  remove(): void {
    this.#field.remove()
  }

  #key(event: KeyboardEvent): void {
    if (event.defaultPrevented) return
    // Holding the shortcut down pastes once.
    if (event.repeat && isPasteShortcut(event)) event.preventDefault()
    const edit = macEdit(event)
    if (edit !== undefined) {
      event.preventDefault()
      this.#addText(InputKind.Text, edit)
      return
    }
    const input = keyInput(event)
    if (!input) return
    event.preventDefault()
    this.#add({ type: InputKind.Key, input }, KEY_SIZE, isInterruptKey(input))
  }

  #press(code: string, control = false): void {
    const input = stroke(code, control)
    this.#add({ type: InputKind.Key, input }, KEY_SIZE, isInterruptKey(input))
  }

  #delete(event: InputEvent): void {
    const key = DELETIONS[event.inputType]
    if (key === undefined || this.#composing || this.#field.value) return
    event.preventDefault()
    this.#press(key)
  }

  #inserted(event: InputEvent): void {
    if (!this.#composing && !event.isComposing) this.#flush(event.inputType)
  }

  #compose(composing: boolean): void {
    this.#composing = composing
    if (!composing) this.#flush()
  }

  #paste(event: ClipboardEvent): void {
    const text = event.clipboardData?.getData(PLAIN_TEXT)
    if (!text) return
    event.preventDefault()
    this.#addText(InputKind.Paste, text)
  }

  /**
   * Takes what landed in the field. One edit may report itself in several `input` events, each
   * after all of its text is in: the first takes it, and the rest find nothing.
   */
  #flush(inputType = ''): void {
    const text = this.#field.value
    this.#field.value = ''
    if (!text) return
    if (text === NEWLINE && LINE_BREAKS.has(inputType)) this.#press(ENTER)
    else this.#addText(PASTES.has(inputType) ? InputKind.Paste : InputKind.Text, text)
  }

  #addText(type: typeof InputKind.Paste | typeof InputKind.Text, data: string): void {
    this.#add({ type, data }, this.#encoder.encode(data).length, false)
  }

  #add(input: TypedInput, size: number, interrupts: boolean): void {
    if (!this.#typed.add(input, size, interrupts)) this.#input.refused()
  }
}
