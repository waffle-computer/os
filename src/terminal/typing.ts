import { isPasteShortcut } from './key-input'

export const FieldEvent = {
  Blur: 'blur',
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

// A browser may deliver a paste to the textarea that acquired focus after the shortcut.
const cancelledPastes = new WeakSet<HTMLTextAreaElement>()

export function carryCancelledPaste(
  from: HTMLTextAreaElement | undefined,
  to: HTMLTextAreaElement,
) {
  if (from && cancelledPastes.delete(from)) cancelledPastes.add(to)
}

/** Keep unfinished browser edits with the presentation that admitted them. */
export function bindTyping(field: HTMLTextAreaElement, enabled: () => boolean) {
  const listeners = new AbortController()
  const options = { capture: true, signal: listeners.signal }
  const pressed = new Set<string>()
  let pastePending = false
  let cancelledComposition = false
  // A compositionend can leave Ghostty waiting for a final input event
  // even when the textarea is empty. Only blur proves that edit retired.
  let composedSinceBlur = false

  function onBlur() {
    pressed.clear()
    composedSinceBlur = false
  }
  field.addEventListener(FieldEvent.Blur, onBlur, options)

  field.addEventListener(
    FieldEvent.KeyDown,
    (event) => {
      if (!enabled() || (event.repeat && !pressed.has(event.code))) return decline(event)
      pressed.add(event.code)
      if (!isPasteShortcut(event)) return
      pastePending = true
      cancelledPastes.delete(field)
    },
    options,
  )
  field.addEventListener(
    FieldEvent.KeyUp,
    (event) => {
      if (!pressed.delete(event.code) || !enabled()) decline(event)
    },
    options,
  )
  field.addEventListener(
    FieldEvent.Paste,
    (event) => {
      pastePending = false
      if (cancelledPastes.delete(field) || !enabled()) decline(event)
    },
    options,
  )
  field.addEventListener(
    FieldEvent.CompositionStart,
    (event) => {
      cancelledComposition = !enabled()
      if (cancelledComposition) return decline(event)
      composedSinceBlur = true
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
    const compositionEdit = event.isComposing || event.inputType?.includes('Composition')
    if (enabled() && !(compositionEdit && cancelledComposition)) return
    decline(event)
    if (event.type === FieldEvent.Input) field.value = ''
  }
  field.addEventListener(FieldEvent.BeforeInput, edit, options)
  field.addEventListener(FieldEvent.Input, (event) => edit(event as InputEvent), options)

  return {
    signal: listeners.signal,
    retire({ keepIdleFocus = false } = {}) {
      // Blur also interrupts Ghostty's composition and releases held keys.
      // Finish that work while the outgoing input route is still disabled.
      const blur = !keepIdleFocus || composedSinceBlur || pressed.size > 0 || field.value !== ''
      pressed.clear()
      if (pastePending) cancelledPastes.add(field)
      pastePending = false
      cancelledComposition = true
      if (blur) field.blur()
    },
    dispose: () => listeners.abort(),
  }
}
