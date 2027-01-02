import {
  isInterruptKey,
  isPasteShortcut,
  keyInput,
  macEdit,
  type TypedInput,
} from '../terminal/key-input'
import { isComposing, stroke, type TerminalInputEvent } from '../terminal/keys'
import type { View } from '../terminal/terminal'
import { bindTyping, FieldEvent } from '../terminal/typing'
import type { KeyTarget } from './accessory'
import { TypingQueue, type EarlyInput } from './early-input'

const InputKind = { Key: 'key', Text: 'text', Paste: 'paste', Composition: 'composition' } as const

const PLAIN_TEXT = 'text/plain'
const NEWLINE = '\n'
const ENTER = 'Enter'
const INSERT_TEXT = 'insertText'
const LINE_BREAKS: ReadonlySet<string> = new Set(['insertLineBreak', 'insertParagraph'])
const PASTES: ReadonlySet<string> = new Set(['insertFromPaste', 'insertFromDrop'])
/** A soft keyboard's deletions. On an empty field they change nothing, so no `input` follows. */
const DELETIONS: Readonly<Record<string, string>> = {
  deleteContentBackward: 'Backspace',
  deleteContentForward: 'Delete',
}
const DELETE_KEYS = new Set(Object.values(DELETIONS))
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
  // With nowrap, WebKit turns spaces typed into this empty field into nonbreaking spaces.
  field.style.whiteSpace = 'pre'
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

/** Own one borrowed edit across a parser reset, even when its final input follows its end. */
function borrowedComposition(field: HTMLTextAreaElement, early: FieldSuccessor) {
  const listeners = new AbortController()
  const options = { signal: listeners.signal, capture: true }
  let view: FieldSuccessor | undefined
  let active: { pressed: Set<string>; result: string } | undefined
  let ended: { text: string; timer: ReturnType<typeof setTimeout> } | undefined

  function settle() {
    active = undefined
    clearTimeout(ended?.timer)
    ended = undefined
    if (view) listeners.abort()
  }

  function start() {
    settle()
    if (!view) active = { pressed: new Set(), result: '' }
  }

  function finish(text: string) {
    active = undefined
    field.value = ''
    ended = { text, timer: setTimeout(settle) }
    if (text) (view ?? early).type({ type: InputKind.Composition, text })
  }

  function end(event: CompositionEvent) {
    if (!active) return
    holdEdit(event)
    // The textarea can still contain the draft. An empty result means cancellation.
    finish(event.data)
  }

  function input(event: InputEvent) {
    const composition = event.isComposing || event.inputType?.includes('Composition')
    if (active) {
      // Reset can end the native composition silently. Ghostty takes the ordinary edit.
      if (view && !composition) return settle()
      // A parser reset can empty the textarea between the edit and the key release.
      if (active.pressed.size) active.result = field.value
      return holdEdit(event)
    }
    if (!ended) return
    // Only the first matching follow-up in this edit can repeat the commit.
    const duplicate = (composition || event.inputType === INSERT_TEXT) && field.value === ended.text
    settle()
    if (!duplicate) return
    holdEdit(event)
    field.value = ''
  }

  function newEdit() {
    if (ended || view) settle()
  }

  function key(event: KeyboardEvent) {
    if (active && !event.repeat) {
      if (event.isComposing) active.pressed.add(event.code)
      else active.pressed.delete(event.code)
    }
    if (!isComposing(event)) newEdit()
  }

  function release(event: KeyboardEvent) {
    if (!active?.pressed.delete(event.code)) return
    // A composing press can be called Process. Its release identifies the logical key.
    if (!event.isComposing && DELETE_KEYS.has(event.key)) return finish(active.result)
    if (!active.pressed.size) active.result = ''
  }

  function beforeInput(event: InputEvent) {
    if (!event.isComposing && event.inputType === INSERT_TEXT) newEdit()
  }

  field.addEventListener(FieldEvent.Blur, settle, options)
  field.addEventListener(FieldEvent.CompositionStart, start, options)
  field.addEventListener(FieldEvent.CompositionEnd, end, options)
  field.addEventListener(FieldEvent.BeforeInput, beforeInput, options)
  field.addEventListener(FieldEvent.Input, (event) => input(event as InputEvent), options)
  field.addEventListener(FieldEvent.KeyDown, key, options)
  field.addEventListener(FieldEvent.KeyUp, release, options)
  field.addEventListener(FieldEvent.Paste, newEdit, options)

  return {
    get active() {
      return active !== undefined
    },
    settle,
    dispose() {
      settle()
      listeners.abort()
    },
    handTo(successor: FieldSuccessor) {
      view = successor
      if (!active && !ended) listeners.abort()
    },
  }
}

/**
 * Takes keys, pastes and text in order until the view can encode them. During a parser reset
 * it borrows the live textarea. Before the view opens it creates its own stand-in.
 */
export class EarlyField {
  readonly keys: KeyTarget['keys']
  readonly #field: HTMLTextAreaElement
  readonly #input: EarlyInput
  readonly #typed = new TypingQueue<TypedInput>()
  readonly #encoder = new TextEncoder()
  readonly #enabled: () => boolean
  readonly #typing: ReturnType<typeof bindTyping | typeof borrowField>
  readonly #borrowedKeys?: View['keys']
  readonly #composition?: ReturnType<typeof borrowedComposition>
  #removed = false
  #composing = false

  constructor(
    readonly mount: HTMLElement,
    input: EarlyInput,
    inputEnabled?: () => boolean,
    acceptsEdit?: () => boolean,
    viewOrAttribute?: Pick<View, 'inputField' | 'keys'> | string,
  ) {
    const borrowed = typeof viewOrAttribute === 'object'
    const field = borrowed
      ? viewOrAttribute.inputField()
      : createField(mount.ownerDocument, viewOrAttribute)
    const keys = borrowed ? viewOrAttribute.keys : undefined
    this.#borrowedKeys = keys
    this.keys = {
      press: (code, control, text) => this.#press(code, control, text),
      get controlArmed() {
        return keys?.controlArmed ?? false
      },
      toggleControl: () => {
        if (this.#enabled()) keys?.toggleControl()
      },
    }
    this.#enabled = () => !this.#typing.signal.aborted && (inputEnabled?.() ?? true)
    this.#typing = borrowed
      ? borrowField()
      : bindTyping(field, () => this.#enabled() && (acceptsEdit?.() ?? true))
    if (borrowed) this.#composition = borrowedComposition(field, this)
    const options = { signal: this.#typing.signal, capture: borrowed }
    field.addEventListener(FieldEvent.KeyDown, (event) => this.#key(event), options)
    field.addEventListener(FieldEvent.BeforeInput, (event) => this.#delete(event), options)
    field.addEventListener(
      FieldEvent.Input,
      (event) => this.#inserted(event as InputEvent),
      options,
    )
    if (!borrowed) {
      field.addEventListener(FieldEvent.CompositionStart, () => this.#compose(true), options)
      field.addEventListener(FieldEvent.CompositionEnd, () => this.#compose(false), options)
    }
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
    this.#composition?.dispose()
    this.#typing.dispose()
  }

  /** Drop the unfinished edit, keeping everything already accepted for handoff. */
  retireInput(): void {
    this.#composition?.settle()
    if (this.#typing.signal.aborted) return
    this.#composing = false
    this.#field.value = ''
    this.#typing.retire?.()
  }

  /** Only a stand-in loses focus. A borrowed field's IME still owns its unfinished text. */
  handTo(view: FieldSuccessor, beforeEncoding?: () => void): void {
    if (this.#removed) return
    if (!this.#borrowedKeys && this.#enabled()) {
      if (this.#field.ownerDocument.activeElement === this.#field) view.focus()
      if (this.#removed) return
      if (this.#enabled()) this.#compose(false)
    }
    beforeEncoding?.()
    for (const input of this.#typed.take()) view.type(input)
    if (!this.#composition || !this.#enabled()) return this.remove()
    this.#removed = true
    this.#typing.dispose()
    this.#composition.handTo(view)
  }

  remove(): void {
    this.#composition?.dispose()
    this.#removed = true
    if (this.#typing.signal.aborted) return
    this.#typing.dispose()
    if (!this.#borrowedKeys) this.#field.remove()
  }

  #claimControl(input: TerminalInputEvent): boolean {
    if (!this.#borrowedKeys?.controlArmed) return false
    const key = this.#borrowedKeys.takeControl(input)
    if (!key) return false
    this.type({ type: InputKind.Key, input: key })
    return true
  }

  #key(event: KeyboardEvent): void {
    if (event.defaultPrevented) return
    if (this.#claimControl({ type: InputKind.Key, event })) return event.preventDefault()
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
    const key = { type: InputKind.Key, input: stroke(code, control, text) } as const
    if (!this.#claimControl(key)) this.type(key)
  }

  #delete(event: InputEvent): void {
    const key = DELETIONS[event.inputType]
    if (key === undefined || this.#composing || this.#composition?.active || this.#field.value)
      return
    event.preventDefault()
    this.#press(key)
  }

  #inserted(event: InputEvent): void {
    if (!this.#composing && !event.isComposing) this.#flush(event.inputType)
  }

  #compose(composing: boolean): void {
    if (!composing) this.#flush()
    this.#composing = composing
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
    if (text === NEWLINE && LINE_BREAKS.has(inputType)) return this.#press(ENTER)
    if (PASTES.has(inputType)) return this.#addText(InputKind.Paste, text)
    // A committed composition is text, even when it contains one ASCII letter.
    const plain = !this.#composing && !inputType.includes('Composition')
    if (plain && this.#claimControl({ type: InputKind.Text, data: text })) return
    this.#addText(InputKind.Text, text)
  }

  #addText(type: typeof InputKind.Paste | typeof InputKind.Text, data: string): void {
    this.type({ type, data })
  }
}
