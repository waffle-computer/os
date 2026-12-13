export interface InputPort {
  attached(): boolean
  idleInput?(bytes: Uint8Array): void
  writeInput(bytes: Uint8Array): Promise<void>
  report(error: unknown): void
}

export function routeInput(port: InputPort) {
  return ({ bytes }: { bytes: Uint8Array }) => {
    if (!port.attached()) return port.idleInput?.(bytes)
    void port.writeInput(bytes).catch(port.report)
  }
}
