import { describe, expect, test } from 'bun:test'
import { createFloatingWindowManager, WindowKind, WindowTree } from '../../../src/wm'
import { FakeDocument, FakeEvent, stubGlobalWindow, type FakeElement } from './fake-dom'

function createMobileHarness() {
  const doc = new FakeDocument()
  const root = doc.createElement('div')
  const focusChanged: (string | null)[] = []
  let newTerminalClicks = 0

  const tree = new WindowTree<HTMLElement>(
    {
      onFocusChanged: (id) => focusChanged.push(id),
      onNewTerminal: () => {
        newTerminalClicks++
      },
    },
    { width: 390, height: 844 },
  )
  tree.swapManager(createFloatingWindowManager(), root as unknown as HTMLElement)

  const addWin = (id: string, kind: (typeof WindowKind)[keyof typeof WindowKind], title: string) =>
    tree.addWindow({
      id,
      kind,
      title,
      mount: doc.createElement('div') as unknown as HTMLElement,
      focus: true,
    })

  const switcher = root.findFirst((el) => el.classList.contains('wos-mobile-switcher'))!
  const windowButtons = () =>
    switcher.children.filter((el) => el.classList.contains('wos-switch-btn'))
  const newTermButton = () => switcher.findFirst((el) => el.dataset.action === 'new-terminal')!

  return {
    root,
    tree,
    switcher,
    addWin,
    windowButtons,
    newTermButton,
    focusChanged,
    newTerminalClicks: () => newTerminalClicks,
  }
}

function pumpWindowUpdates(tree: WindowTree<HTMLElement>, id: string, count: number): void {
  for (let i = 1; i <= count; i++) {
    tree.updateWindow(id, { title: `glxgears frame ${i}` })
    tree.updateViewport({ height: 844 - (i % 2) })
  }
}

describe('Mobile window switcher reconciliation', () => {
  test('stays hidden for a single window and preserves button DOM identity across updates, focus changes, and clicks', () => {
    const restoreWindow = stubGlobalWindow()
    const h = createMobileHarness()
    try {
      h.addWin('terminal-1', WindowKind.Terminal, 'tty1')
      expect(h.switcher.hidden).toBe(true)

      h.addWin('wl-1', WindowKind.Wayland, 'glxgears')
      expect(h.switcher.hidden).toBe(false)

      const initialButtons = h.windowButtons()
      const [termBtn, wlBtn] = initialButtons as [FakeElement, FakeElement]
      const plusBtn = h.newTermButton()
      expect(initialButtons).toHaveLength(2)
      expect(termBtn.textContent).toBe('tty1')
      expect(wlBtn.textContent).toBe('glxgears')
      expect(wlBtn.classList.contains('is-active')).toBe(true)
      expect(termBtn.classList.contains('is-active')).toBe(false)
      expect(plusBtn.textContent).toBe('+ Term')

      let replaceCalls = 0
      const origReplaceChildren = h.switcher.replaceChildren.bind(h.switcher)
      h.switcher.replaceChildren = () => {
        replaceCalls++
        origReplaceChildren()
      }

      // Repeated renders (title updates, viewport nudges, focus flips) must keep the exact same DOM buttons.
      pumpWindowUpdates(h.tree, 'wl-1', 10)
      expect(replaceCalls).toBe(0)
      expect(h.windowButtons()).toEqual([termBtn, wlBtn])
      expect(h.newTermButton()).toBe(plusBtn)
      expect(wlBtn.textContent).toBe('glxgears frame 10')
      expect(termBtn.listenerCount('click')).toBe(1)
      expect(wlBtn.listenerCount('click')).toBe(1)
      expect(plusBtn.listenerCount('click')).toBe(1)

      // Clicking tty1 switcher button while updates arrive switches focus cleanly.
      h.focusChanged.length = 0
      termBtn.dispatchEvent(new FakeEvent('click'))
      expect(h.tree.focusedId).toBe('terminal-1')
      expect(h.focusChanged).toEqual(['terminal-1'])
      expect(termBtn.classList.contains('is-active')).toBe(true)
      expect(wlBtn.classList.contains('is-active')).toBe(false)
      expect(h.windowButtons()).toEqual([termBtn, wlBtn])

      // Clicking + Term invokes onNewTerminal once and keeps button identity intact.
      plusBtn.dispatchEvent(new FakeEvent('click'))
      expect(h.newTerminalClicks()).toBe(1)
      expect(h.newTermButton()).toBe(plusBtn)

      // Adding a third window appends a new button before + Term without replacing existing buttons.
      h.addWin('terminal-2', WindowKind.Terminal, 'tty2')
      const afterThird = h.windowButtons()
      expect(afterThird).toHaveLength(3)
      expect(afterThird[0]).toBe(termBtn)
      expect(afterThird[1]).toBe(wlBtn)
      expect(afterThird[2]!.textContent).toBe('tty2')
      expect(h.switcher.children.at(-1)).toBe(plusBtn)

      // Closing the middle window removes only its button and preserves sibling identities.
      const term2Btn = afterThird[2]!
      h.tree.removeWindow('wl-1')
      expect(h.windowButtons()).toEqual([termBtn, term2Btn])
      expect(wlBtn.parentElement).toBeNull()
      expect(h.switcher.children.at(-1)).toBe(plusBtn)

      // Closing down to one window hides the switcher again.
      h.tree.removeWindow('terminal-2')
      expect(h.switcher.hidden).toBe(true)

      // Closing a window on desktop cleans up its switcher button before switching back to mobile.
      h.addWin('wl-2', WindowKind.Wayland, 'studio')
      h.addWin('terminal-3', WindowKind.Terminal, 'tty3')
      expect(h.windowButtons()).toHaveLength(3)
      h.tree.updateViewport({ width: 1280, height: 800 })
      expect(h.switcher.hidden).toBe(true)
      h.tree.removeWindow('wl-2')
      h.tree.updateViewport({ width: 390, height: 844 })
      expect(h.switcher.hidden).toBe(false)
      expect(h.windowButtons().map((b) => b.dataset.windowId)).toEqual(['terminal-1', 'terminal-3'])
      expect(h.switcher.children.at(-1)).toBe(plusBtn)
      expect(term2Btn.parentElement).toBeNull()

      // Detaching the manager aborts all click listeners cleanly.
      h.tree.dispose()
      expect(termBtn.listenerCount('click')).toBe(0)
      expect(plusBtn.listenerCount('click')).toBe(0)
      plusBtn.dispatchEvent(new FakeEvent('click'))
      expect(h.newTerminalClicks()).toBe(1)
    } finally {
      h.tree.dispose()
      restoreWindow()
    }
  })
})
