export interface InputPort {
  attached(): boolean
  writeInput(bytes: Uint8Array): Promise<void>
  report(error: unknown): void
}

/** Keys reach the guest only while a shell is attached; host prompts live in the confirm bar. */
export function routeInput(port: InputPort) {
  return ({ bytes }: { bytes: Uint8Array }) => {
    if (!port.attached()) return
    void port.writeInput(bytes).catch(port.report)
  }
}
