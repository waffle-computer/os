/** Text chosen by a host control. Guest selections have a separate consent flow. */
export interface ClipboardLike {
  writeText(text: string): Promise<void>
}

export function resolveClipboard(
  candidate: ClipboardLike | null | undefined = globalThis.navigator?.clipboard,
) {
  return typeof candidate?.writeText === 'function' ? candidate : null
}
