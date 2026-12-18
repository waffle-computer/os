import type { TerminalDataEvent } from 'ghostty-webgpu'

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
export function routeInput(port: InputPort) {
  return ({ bytes, origin }: TerminalDataEvent) => {
    if (!port.attached()) return
    const sent = origin === REPLY ? port.writeReply(bytes) : port.writeInput(bytes)
    void sent.catch(port.report)
  }
}
