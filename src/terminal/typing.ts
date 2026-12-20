import { isPasteShortcut } from './key-input'

export const FieldEvent = {
  KeyDown: 'keydown',
  KeyUp: 'keyup',
  Paste: 'paste',
  CompositionStart: 'compositionstart',
  CompositionEnd: 'compositionend',
  BeforeInput: 'beforeinput',
  Input: 'input',
} as const

function decline(event: Event): void {
  event.preventDefault()
  event.stopImmediatePropagation()
}

/** Keep unfinished browser edits with the presentation that admitted them. */
export function bindTyping(field: HTMLTextAreaElement, enabled: () => boolean) {
  const listeners = new AbortController()
  const options = { capture: true, signal: listeners.signal }
  const pressed = new Set<string>()
  let pastePending = false
  let cancelledPaste = false
  let cancelledComposition = false

  field.addEventListener(
    FieldEvent.KeyDown,
    (event) => {
      if (!enabled() || (event.repeat && !pressed.has(event.code))) return decline(event)
      pressed.add(event.code)
      pastePending = isPasteShortcut(event)
      cancelledPaste = false
    },
    options,
  )
  field.addEventListener(
    FieldEvent.KeyUp,
    (event) => {
      pressed.delete(event.code)
      if (!enabled()) decline(event)
    },
    options,
  )
  field.addEventListener(
    FieldEvent.Paste,
    (event) => {
      if (!enabled() || cancelledPaste) decline(event)
      pastePending = false
      cancelledPaste = false
    },
    options,
  )
  field.addEventListener(
    FieldEvent.CompositionStart,
    (event) => {
      cancelledComposition = !enabled()
      if (cancelledComposition) decline(event)
    },
    options,
  )
  field.addEventListener(
    FieldEvent.CompositionEnd,
    (event) => {
      if (enabled() && !cancelledComposition) return
      decline(event)
      field.value = ''
    },
    options,
  )
  const edit = (event: InputEvent) => {
    const composing = event.isComposing || event.inputType?.includes('Composition')
    if (enabled() && !(composing && cancelledComposition)) return
    decline(event)
    if (event.type === FieldEvent.Input) field.value = ''
  }
  field.addEventListener(FieldEvent.BeforeInput, edit, options)
  field.addEventListener(FieldEvent.Input, (event) => edit(event as InputEvent), options)

  function discardEdits() {
    pressed.clear()
    cancelledPaste ||= pastePending
    cancelledComposition = true
  }

  return {
    signal: listeners.signal,
    discardEdits,
    retire() {
      discardEdits()
      field.blur()
    },
    dispose: () => listeners.abort(),
  }
}
