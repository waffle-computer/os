import { expect, mock } from 'bun:test'
import { BootDataset, type FirmwareInfo } from '../../../src/bootloader/contract'
import { FailedLoad } from '../../../src/session/load'
import { FakeEvent, type FakeDocument, type FakeElement } from '../wm/fake-dom'

export const TEST_FIRMWARE: FirmwareInfo = {
  runtimeVersion: '0.0.207',
  ghosttyVersion: '0.3.46',
  releaseTag: 'programs-v0.0.42',
  hostInterface: 8,
  familyCount: 14,
}

/** A check that missed its first deadline. The answer can race even a successful cancellation. */
export function slowBootLoad(message: string) {
  const late = Promise.withResolvers<boolean>()
  const stop = mock(() => {})
  const failure = new FailedLoad(new Error(message), Promise.resolve(false), late.promise, stop)
  return { fail: () => Promise.reject(failure), answer: late.resolve, stop }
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

export function expectConsoleAnnouncement(status: FakeElement) {
  expect(status.attributes.get('aria-live')).toBe('polite')
  expect(status.classList.contains('sr-only')).toBe(true)
  expect(status.textContent).toBe('Starting /dev/console...')
  expect(status.children).toBeEmpty()
  expect(status.dataset[BootDataset.Error]).toBeUndefined()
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
