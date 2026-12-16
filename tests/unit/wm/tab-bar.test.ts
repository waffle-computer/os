import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  MAIN_OUTPUT,
  WindowKind,
  WmCommandKind,
  type WindowKindValue,
} from '../../../src/wm'
import { FakeEvent, type FakeElement } from './fake-dom'
import { createViews, MOBILE_VIEWPORT, type ViewHarness } from './harness'

function createMobileHarness() {
  const h = createViews({ viewport: MOBILE_VIEWPORT })
  const addWin = (id: string, windowKind: WindowKindValue, title: string) => {
    if (h.engine.get(id)) return
    h.mount({ kind: WmCommandKind.AddWindow, id, windowKind, title, focus: true })
  }
  const switcher = h.root.findFirst((el) => el.classList.contains('wos-mobile-switcher'))!
  const windowButtons = () =>
    switcher.children.filter((el) => el.classList.contains('wos-switch-btn'))
  const newTermButton = () => switcher.findFirst((el) => el.dataset.action === 'new-terminal')!
  return { h, switcher, addWin, windowButtons, newTermButton }
}

function run(h: ViewHarness, ...commands: Parameters<ViewHarness['engine']['run']>[0]) {
  h.engine.run(commands)
  h.engine.frame.flush()
}

function pumpWindowUpdates(h: ViewHarness, id: string, count: number): void {
  for (let i = 1; i <= count; i++) {
    run(
      h,
      { kind: WmCommandKind.UpdateWindow, id, title: `glxgears frame ${i}` },
      {
        kind: WmCommandKind.SetViewport,
        output: MAIN_OUTPUT,
        viewport: { ...MOBILE_VIEWPORT, height: 844 - (i % 2) },
      },
    )
  }
}

describe('Mobile window switcher rendered from the frame', () => {
  test('stays hidden for a single window and preserves button DOM identity across updates, focus changes, and clicks', () => {
    const { h, switcher, addWin, windowButtons, newTermButton } = createMobileHarness()
    addWin('terminal-1', WindowKind.Terminal, 'tty1')
    addWin('terminal-1', WindowKind.Terminal, 'tty1')
    expect(switcher.hidden).toBe(true)

    addWin('wl-1', WindowKind.Wayland, 'glxgears')
    expect(switcher.hidden).toBe(false)

    const initialButtons = windowButtons()
    const [termBtn, wlBtn] = initialButtons as [FakeElement, FakeElement]
    const plusBtn = newTermButton()
    expect(initialButtons).toHaveLength(2)
    expect(termBtn.textContent).toBe('tty1')
    expect(wlBtn.textContent).toBe('glxgears')
    expect(wlBtn.classList.contains('is-active')).toBe(true)
    expect(termBtn.classList.contains('is-active')).toBe(false)
    expect(plusBtn.textContent).toBe('+ Term')

    let replaceCalls = 0
    const origReplaceChildren = switcher.replaceChildren.bind(switcher)
    switcher.replaceChildren = () => {
      replaceCalls++
      origReplaceChildren()
    }

    // Repeated frames (title updates, viewport nudges) keep the exact same DOM buttons.
    pumpWindowUpdates(h, 'wl-1', 10)
    expect(replaceCalls).toBe(0)
    expect(windowButtons()).toEqual([termBtn, wlBtn])
    expect(newTermButton()).toBe(plusBtn)
    expect(wlBtn.textContent).toBe('glxgears frame 10')
    expect(termBtn.listenerCount('click')).toBe(1)
    expect(wlBtn.listenerCount('click')).toBe(1)
    expect(plusBtn.listenerCount('click')).toBe(1)

    // Clicking the tty1 button switches focus cleanly.
    h.log.focusChanged.length = 0
    termBtn.dispatchEvent(new FakeEvent('click'))
    h.engine.frame.flush()
    expect(h.engine.focusedId).toBe('terminal-1')
    expect(h.log.focusChanged).toEqual(['terminal-1'])
    expect(termBtn.classList.contains('is-active')).toBe(true)
    expect(wlBtn.classList.contains('is-active')).toBe(false)
    expect(windowButtons()).toEqual([termBtn, wlBtn])

    // + Term asks for a new terminal once and keeps its identity.
    plusBtn.dispatchEvent(new FakeEvent('click'))
    expect(h.newTerminals).toBe(1)
    expect(newTermButton()).toBe(plusBtn)

    // A third window appends a button before + Term without replacing existing buttons.
    addWin('terminal-2', WindowKind.Terminal, 'tty2')
    const afterThird = windowButtons()
    expect(afterThird).toHaveLength(3)
    expect(afterThird[0]).toBe(termBtn)
    expect(afterThird[1]).toBe(wlBtn)
    expect(afterThird[2]!.textContent).toBe('tty2')
    expect(switcher.children.at(-1)).toBe(plusBtn)

    // Closing the middle window removes only its button.
    const term2Btn = afterThird[2]!
    run(h, { kind: WmCommandKind.RemoveWindow, id: 'wl-1' })
    expect(windowButtons()).toEqual([termBtn, term2Btn])
    expect(wlBtn.parentElement).toBeNull()
    expect(switcher.children.at(-1)).toBe(plusBtn)

    // Closing down to one window hides the switcher again.
    run(h, { kind: WmCommandKind.RemoveWindow, id: 'terminal-2' })
    expect(switcher.hidden).toBe(true)

    // A window closed on the desktop form factor leaves no stale button behind.
    addWin('wl-2', WindowKind.Wayland, 'studio')
    addWin('terminal-3', WindowKind.Terminal, 'tty3')
    expect(windowButtons()).toHaveLength(3)
    const desktop = { ...DEFAULT_VIEWPORT, width: 1280, height: 800 }
    run(h, { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: desktop })
    expect(switcher.hidden).toBe(true)
    run(h, { kind: WmCommandKind.RemoveWindow, id: 'wl-2' })
    run(h, { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: MOBILE_VIEWPORT })
    expect(switcher.hidden).toBe(false)
    expect(windowButtons().map((b) => b.dataset.windowId)).toEqual(['terminal-1', 'terminal-3'])
    expect(switcher.children.at(-1)).toBe(plusBtn)
    expect(term2Btn.parentElement).toBeNull()

    // Detaching the views aborts every click listener.
    h.abort.abort()
    expect(termBtn.listenerCount('click')).toBe(0)
    expect(plusBtn.listenerCount('click')).toBe(0)
    plusBtn.dispatchEvent(new FakeEvent('click'))
    expect(h.newTerminals).toBe(1)
  })
})
