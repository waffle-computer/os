import type { Terminal, TerminalDataEvent } from 'ghostty-webgpu'
import type { TypedInput } from './key-input'
import { connectKeys } from './keys'
import { bindTyping } from './typing'

/** The terminal's own answers to a program: cursor position, device attributes, focus reports. */
const REPLY: TerminalDataEvent['origin'] = 'reply'
const Route = { Active: 'active', Retiring: 'retiring', Covered: 'covered' } as const
type RouteValue = (typeof Route)[keyof typeof Route]

export interface InputPort {
  attached(): boolean
  /** Only the local display answers, including while its shell is still opening. */
  canReply(): boolean
  /** What the user typed or pasted. */
  writeInput(bytes: Uint8Array): Promise<void>
  /** What the terminal answers a program that asked, which may be waiting for nothing else. */
  writeReply(bytes: Uint8Array): Promise<void>
  report(error: unknown): void
}

/** Keys reach the guest only while a shell is attached; host prompts live in the confirm bar. */
export function routeInput(port: InputPort, inputEnabled?: () => boolean) {
  return ({ bytes, origin }: TerminalDataEvent) => {
    const reply = origin === REPLY
    if (reply ? !port.canReply() : !port.attached() || inputEnabled?.() === false) return
    const sent = reply ? port.writeReply(bytes) : port.writeInput(bytes)
    void sent.catch(port.report)
  }
}

export interface TerminalPort extends InputPort {
  readonly inputEnabled?: () => boolean
  readonly acceptsEdit?: () => boolean
  controlChanged(armed: boolean): void
}

/** The canvas selection belongs to Ghostty, so document.getSelection() cannot see it. */
export function bindSelectionMenu(terminal: Terminal, signal: AbortSignal) {
  terminal.element!.addEventListener(
    'contextmenu',
    (event) => {
      if (terminal.selectionCoordinates()) event.preventDefault()
    },
    { signal },
  )
}

function bindPresentation(terminal: Terminal, edit: () => boolean) {
  const typing = bindTyping(terminal.textarea!, edit)
  bindSelectionMenu(terminal, typing.signal)
  return typing
}

export function connectInput(
  terminal: Terminal,
  callbacks: TerminalPort,
  subscribe: Terminal['onData'] = (listener) => terminal.onData(listener),
) {
  let enabled = true
  let handingOver = false
  let route: RouteValue = Route.Active
  // On document loss, decline fresh DOM edits immediately. Ghostty still owns settlement
  // of the old keyboard claim until moveTo switches the binding.
  const eligible = () => enabled && route !== Route.Covered && (callbacks.inputEnabled?.() ?? true)
  const admitted = () => route === Route.Active && eligible()
  const edit = () => admitted() && (callbacks.acceptsEdit?.() ?? true)
  let typing = bindPresentation(terminal, edit)
  const data = subscribe(routeInput(callbacks, () => handingOver || eligible()))
  const keys = connectKeys(terminal, callbacks.controlChanged, eligible)
  return {
    keys,
    inputEnabled: admitted,
    /** A temporary input collector can borrow the guarded field without moving focus. */
    inputField: () => terminal.textarea!,
    retireRoute() {
      route = Route.Retiring
      keys.reset()
    },
    covered() {
      route = Route.Covered
      typing.dispose()
      keys.reset()
    },
    reveal() {
      typing = bindPresentation(terminal, edit)
      // A composition started on the previous document cannot finish on this field.
      typing.retire()
      route = Route.Active
    },
    focus() {
      if (admitted()) terminal.focus()
    },
    setInputEnabled(value: boolean, options?: { keepIdleFocus?: boolean }) {
      enabled = value
      if (enabled) return
      if (route === Route.Active) typing.retire(options)
      keys.reset()
    },
    /** Already accepted by the early field. The local encoder emits its data synchronously. */
    type(input: TypedInput) {
      handingOver = true
      try {
        terminal.sendGeneratedInput(input)
      } finally {
        handingOver = false
      }
    },
    dispose() {
      enabled = false
      typing.dispose()
      keys.dispose()
      data.dispose()
    },
  }
}
