import type { Terminal, TerminalDataEvent } from 'ghostty-webgpu'
import type { TypedInput } from './key-input'
import { connectKeys } from './keys'
import { bindTyping } from './typing'

/** The terminal's own answers to a program: cursor position, device attributes, focus reports. */
const REPLY: TerminalDataEvent['origin'] = 'reply'

export interface InputPort {
  attached(): boolean
  /** What the user typed or pasted. */
  writeInput(bytes: Uint8Array): Promise<void>
  /** What the terminal answers a program that asked, which may be waiting for nothing else. */
  writeReply(bytes: Uint8Array): Promise<void>
  report(error: unknown): void
}

/** Keys reach the guest only while a shell is attached; host prompts live in the confirm bar. */
export function routeInput(port: InputPort, inputEnabled?: () => boolean) {
  return ({ bytes, origin }: TerminalDataEvent) => {
    if (!port.attached()) return
    if (origin !== REPLY && inputEnabled?.() === false) return
    const sent = origin === REPLY ? port.writeReply(bytes) : port.writeInput(bytes)
    void sent.catch(port.report)
  }
}

export interface TerminalPort extends InputPort {
  readonly inputEnabled?: () => boolean
  controlChanged(armed: boolean): void
}

export function connectInput(terminal: Terminal, callbacks: TerminalPort) {
  let enabled = true
  let handingOver = false
  const admitted = () => enabled && (callbacks.inputEnabled?.() ?? true)
  const typing = bindTyping(terminal.textarea!, admitted)
  const data = terminal.onData(routeInput(callbacks, () => handingOver || admitted()))
  const keys = connectKeys(terminal, callbacks.controlChanged, admitted)
  return {
    keys,
    inputEnabled: admitted,
    focus() {
      if (admitted()) terminal.focus()
    },
    setInputEnabled(value: boolean) {
      enabled = value
      if (enabled) return
      typing.retire()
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
