import type { FirmwareInfo } from '../../../src/bootloader/contract'
import { FakeEvent, type FakeDocument, type FakeElement } from '../wm/fake-dom'

export const TEST_FIRMWARE: FirmwareInfo = {
  runtimeVersion: '0.0.207',
  ghosttyVersion: '0.3.46',
  releaseTag: 'programs-v0.0.42',
  hostInterface: 8,
  familyCount: 14,
}

export function collectButtons(root: FakeElement): FakeElement[] {
  const found: FakeElement[] = []
  function walk(node: FakeElement): void {
    if (node.tagName === 'BUTTON') found.push(node)
    for (const child of node.children) walk(child)
  }
  walk(root)
  return found
}

export function allText(node: FakeElement): string {
  const parts: string[] = []
  if (node.textContent) parts.push(node.textContent)
  for (const child of node.children) parts.push(allText(child))
  return parts.join(' ')
}

export function pressKey(
  doc: FakeDocument,
  key: string,
  modifiers: Partial<
    Pick<FakeEvent, 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey' | 'isComposing' | 'repeat'>
  > = {},
): FakeEvent {
  const event = new FakeEvent('keydown', { key, ...modifiers })
  const target = doc.activeElement ?? doc.body
  target.dispatchEvent(event)
  return event
}

export async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}
