import {
  isInterruptKey,
  isPasteShortcut,
  keyInput,
  macEdit,
  type TypedInput,
} from '../terminal/key-input'
import { stroke } from '../terminal/keys'
import { bindTyping, FieldEvent } from '../terminal/typing'
import { TypingQueue, type EarlyInput } from './early-input'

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

/** What takes over the typing: the view that opens in the field's place, or a window's own field. */
export interface FieldSuccessor {
  focus(): void
  type(input: TypedInput): void
}

/** An unseen text field that asks a soft keyboard for what Ghostty's own asks for. */
function createField(doc: Document, standInAttribute?: string): HTMLTextAreaElement {
  const field = doc.createElement('textarea')
  field.className = 'sr-only'
  if (standInAttribute) field.setAttribute(standInAttribute, '')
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

/** The view keeps its typing guard and owns blur. We own only the temporary listeners. */
function borrowField() {
  const capture = new AbortController()
  return { signal: capture.signal, dispose: () => capture.abort(), retire: undefined }
}

function holdEdit(event: Event): void {
  event.stopImmediatePropagation()
}

/**
 * Takes keys, pastes and text in order until the view can encode them. During a parser reset
 * it borrows the live textarea. Before the view opens it creates its own stand-in.
 */
export class EarlyField {
  /** The touch-key row's keys, while there is no view. */
  readonly keys = {
    press: (code: string, control?: boolean, text?: string) => this.#press(code, control, text),
    controlArmed: false,
    toggleControl: () => {},
  }
  readonly #field: HTMLTextAreaElement
  readonly #input: EarlyInput
  readonly #typed = new TypingQueue<TypedInput>()
  readonly #encoder = new TextEncoder()
  readonly #enabled: () => boolean
  readonly #typing: ReturnType<typeof bindTyping | typeof borrowField>
  readonly #borrowed: boolean
  #removed = false
  #composing = false

  constructor(
    readonly mount: HTMLElement,
    input: EarlyInput,
    inputEnabled?: () => boolean,
    acceptsEdit?: () => boolean,
    fieldOrAttribute?: HTMLTextAreaElement | string,
  ) {
    const borrowed = typeof fieldOrAttribute === 'object'
    const field = borrowed ? fieldOrAttribute : createField(mount.ownerDocument, fieldOrAttribute)
    this.#borrowed = borrowed
    this.#enabled = () => !this.#typing.signal.aborted && (inputEnabled?.() ?? true)
    this.#typing = borrowed
      ? borrowField()
      : bindTyping(field, () => this.#enabled() && (acceptsEdit?.() ?? true))
    const options = { signal: this.#typing.signal, capture: borrowed }
    field.addEventListener(FieldEvent.KeyDown, (event) => this.#key(event), options)
    field.addEventListener(FieldEvent.BeforeInput, (event) => this.#delete(event), options)
    field.addEventListener(
      FieldEvent.Input,
      (event) => this.#inserted(event as InputEvent),
      options,
    )
    field.addEventListener(FieldEvent.CompositionStart, () => this.#compose(true), options)
    field.addEventListener(FieldEvent.CompositionEnd, () => this.#compose(false), options)
    field.addEventListener(FieldEvent.Paste, (event) => this.#paste(event), options)
    if (borrowed) {
      // A soft keyboard can retain text that the previous terminal already received.
      if (field.value) field.value = ''
      // After the live typing guard but before Ghostty's native handlers. Leave browser edits
      // enabled so printable keys and compositions still produce input.
      for (const event of Object.values(FieldEvent)) {
        if (event !== FieldEvent.Blur) field.addEventListener(event, holdEdit, options)
      }
    } else mount.append(field)
    this.#field = field
    this.#input = input
  }

  focus(): void {
    if (this.#enabled()) this.#field.focus({ preventScroll: true })
  }

  /** Keeps `input` for the view, in order. */
  type(input: TypedInput): void {
    const interrupts = input.type === InputKind.Key && isInterruptKey(input.input)
    if (!this.#typed.add(input, this.#sizeOf(input), interrupts)) this.#input.refused()
  }

  #sizeOf(input: TypedInput): number {
    if (input.type === InputKind.Key) return KEY_SIZE
    const text = 'data' in input ? input.data : input.text
    return typeof text === 'string' ? this.#encoder.encode(text).length : text.length
  }

  /** Release listeners in a disappearing window without blurring or removing its active field. */
  retireDocument(): void {
    this.#typing.dispose()
  }

  /** Drop the unfinished edit, keeping everything already accepted for handoff. */
  retireInput(): void {
    if (this.#typing.signal.aborted) return
    this.#composing = false
    this.#field.value = ''
    this.#typing.retire?.()
  }

  /** Settle the last edit before a reset clears the textarea. Encode only after that reset. */
  handTo(view: FieldSuccessor, beforeEncoding?: () => void): void {
    // Focus leaving the field commits a word still being composed there, which is typed first.
    if (this.#removed) return
    if (this.#enabled() && this.#field.ownerDocument.activeElement === this.#field) view.focus()
    if (this.#removed) return
    if (this.#enabled()) this.#compose(false)
    beforeEncoding?.()
    for (const input of this.#typed.take()) view.type(input)
    this.remove()
  }

  remove(): void {
    this.#removed = true
    if (this.#typing.signal.aborted) return
    this.#typing.dispose()
    if (!this.#borrowed) this.#field.remove()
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
    this.type({ type: InputKind.Key, input })
  }

  #press(code: string, control = false, text?: string): void {
    if (!this.#enabled()) return
    const input = stroke(code, control, text)
    this.type({ type: InputKind.Key, input })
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
    this.type({ type, data })
  }
}
