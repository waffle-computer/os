import { describe } from '../session/storage'
import type { EarlyInput } from './early-input'
import { keySequence, type KeyPress } from './key-bytes'

const FieldEvent = {
  KeyDown: 'keydown',
  BeforeInput: 'beforeinput',
  Input: 'input',
  CompositionEnd: 'compositionend',
  Paste: 'paste',
} as const

const PLAIN_TEXT = 'text/plain'
const NEWLINES = /\r?\n/g
const RETURN = '\r'
const TAB_CODE = 'Tab'
const TAB = '\t'
const CODE_LETTER = /^Key([A-Z])$/
/** An input method's own edits; their text also arrives once the composition ends. */
const COMPOSITION = 'Composition'

/** What a soft keyboard's edits send on a field that holds nothing, as the keys they stand for. */
const SOFT_EDITS: Readonly<Record<string, string>> = {
  deleteContentBackward: '\x7f',
  deleteContentForward: '\x1b[3~',
  insertLineBreak: RETURN,
  insertParagraph: RETURN,
}

/** What the field's view says, once there is one. */
export interface FieldSuccessor {
  focus(): void
  notice(text: string): void
}

/** A touch key pressed while there is no view: no modifiers but its own Ctrl. */
function touchKey(code: string, control: boolean): KeyPress {
  const letter = CODE_LETTER.exec(code)?.[1]
  return {
    key: letter?.toLowerCase() ?? code,
    code,
    ctrlKey: control,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    isComposing: false,
    getModifierState: () => false,
  }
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
 * Takes the keyboard in a terminal's place until its view opens: an unseen text field. Keys a
 * terminal sends as sequences (Enter, Backspace, the arrows, Ctrl and Alt chords) are written as
 * it writes them. Text, paste and what an input method or a soft keyboard inserts land in the
 * field as in any other and are written from there, so the field keeps nothing for long. Tab
 * leaves it, and shortcuts a terminal lets through stay the browser's.
 */
export class EarlyField {
  /** The touch-key row's keys, while there is no view. */
  readonly keys = {
    press: (code: string, control = false) => this.#press(code, control),
    toggleControl: () => {},
  }
  readonly #field: HTMLTextAreaElement
  readonly #input: EarlyInput
  readonly #encoder = new TextEncoder()
  /** Why a write was refused, for the view to say. */
  #refused: unknown

  constructor(mount: HTMLElement, input: EarlyInput) {
    const field = createField(mount.ownerDocument)
    field.addEventListener(FieldEvent.KeyDown, (event) => this.#key(event))
    field.addEventListener(FieldEvent.BeforeInput, (event) => this.#softEdit(event))
    field.addEventListener(FieldEvent.Input, (event) => this.#inserted(event as InputEvent))
    field.addEventListener(FieldEvent.CompositionEnd, () => this.#flush(null))
    field.addEventListener(FieldEvent.Paste, (event) => this.#paste(event))
    mount.append(field)
    this.#field = field
    this.#input = input
  }

  focus(): void {
    this.#field.focus({ preventScroll: true })
  }

  /** The view opened in the field's place: it takes the keyboard if the field had it. */
  handTo(view: FieldSuccessor): void {
    // Focus leaving the field commits a word still being composed there, which is written first.
    if (this.#field.ownerDocument.activeElement === this.#field) view.focus()
    this.#flush(null)
    this.remove()
    if (this.#refused !== undefined) view.notice(describe(this.#refused))
  }

  remove(): void {
    this.#field.remove()
  }

  #key(event: KeyboardEvent): void {
    if (event.defaultPrevented) return
    const sequence = keySequence(event)
    if (sequence === undefined) return
    event.preventDefault()
    this.#write(sequence)
  }

  /** Deleting or a new line on a soft keyboard, which sends no key a terminal would know. */
  #softEdit(event: InputEvent): void {
    const sequence = SOFT_EDITS[event.inputType]
    if (sequence === undefined || event.isComposing || this.#field.value) return
    event.preventDefault()
    this.#write(sequence)
  }

  #inserted(event: InputEvent): void {
    if (event.isComposing) return
    // A soft keyboard may say what it inserted without inserting it.
    this.#flush(event.inputType.includes(COMPOSITION) ? null : event.data)
  }

  #paste(event: ClipboardEvent): void {
    const text = event.clipboardData?.getData(PLAIN_TEXT)
    if (!text) return
    event.preventDefault()
    this.#write(text)
  }

  #press(code: string, control: boolean): void {
    const sequence = code === TAB_CODE ? TAB : keySequence(touchKey(code, control))
    if (sequence !== undefined) this.#write(sequence)
  }

  /** Writes what landed in the field, else `data`, and empties it. */
  #flush(data: string | null): void {
    const text = this.#field.value || data
    this.#field.value = ''
    if (text) this.#write(text)
  }

  #write(text: string): void {
    const bytes = this.#encoder.encode(text.replace(NEWLINES, RETURN))
    this.#input.write(bytes).catch((error: unknown) => {
      this.#refused = error
    })
  }
}
