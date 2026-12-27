import { describe, expect, test } from 'bun:test'
import {
  ARRANGE_ENTRIES,
  ArrangeAction,
  DestinationKind,
  Direction,
  Keymap,
  LayoutMode,
  MAIN_OUTPUT,
  Region,
  ShellMode,
  SplitAxis,
  WindowStateKey,
  WM_CATALOGUE,
  WmCommandKind,
  WmShortcut,
  type ArrangeActionValue,
  type ArrangeCommand,
  type LayoutModeValue,
} from '../../../src/wm'
import { FakeEvent } from './fake-dom'
import { addTerminal, createViews, MOBILE_VIEWPORT, type ViewHarness } from './harness'

const { Left, Right, Up, Down } = Direction

function press(h: ViewHarness, code: string, init: { repeat?: boolean } = {}): FakeEvent {
  const chord = { altKey: true, shiftKey: true, code }
  const down = new FakeEvent('keydown', { ...chord, ...init })
  h.doc.body.dispatchEvent(down)
  if (!init.repeat) h.doc.body.dispatchEvent(new FakeEvent('keyup', chord))
  return down
}

/** Terminals with a title each, opened in order. */
function open(layout: LayoutModeValue, ...titles: string[]): ViewHarness {
  const h = createViews({ layout })
  for (const title of titles) h.mount(addTerminal(`id-${title}`, { title }))
  return h
}

function announced(h: ViewHarness): string {
  return h.root.findFirst((el) => el.hasAttribute('aria-live'))!.textContent
}

/** What is said once `command` ran. */
function says(h: ViewHarness, command: ArrangeCommand): string {
  h.engine.run([command])
  return announced(h)
}

const step = (title: string, direction: 'left' | 'right' | 'up' | 'down'): ArrangeCommand => ({
  kind: WmCommandKind.Step,
  id: `id-${title}`,
  direction,
})
const size = (title: string, axis: 'horizontal' | 'vertical', delta: -1 | 1): ArrangeCommand => ({
  kind: WmCommandKind.Size,
  id: `id-${title}`,
  axis,
  delta,
})

describe('Catalogue', () => {
  test('every command is in it once, with a title and a shortcut of its own', () => {
    const ids = WM_CATALOGUE.map(({ id }) => id)
    const all = [...Object.values(WmShortcut), ...Object.values(ArrangeAction)]
    expect(ids.toSorted()).toEqual(all.toSorted())
    const keys = WM_CATALOGUE.flatMap((entry) => entry.keys ?? [])
    expect(new Set(keys).size).toBe(keys.length)
    const titles = WM_CATALOGUE.map(({ title }) => title)
    expect(new Set(titles).size).toBe(titles.length)
    expect(titles).not.toContain('')
  })

  test('the keymap shows its shortcuts, and none for named regions', () => {
    const labels = (platform: 'mac' | 'linux') =>
      ARRANGE_ENTRIES.map(({ id }) => new Keymap(platform).label(id))
    const shortcuts: (string | null)[] = [
      'Alt+Shift+ArrowLeft',
      'Alt+Shift+ArrowRight',
      'Alt+Shift+ArrowUp',
      'Alt+Shift+ArrowDown',
      'Alt+Shift+Minus',
      'Alt+Shift+Equal',
      'Alt+Shift+Left Bracket',
      'Alt+Shift+Right Bracket',
    ]
    expect(labels('linux')).toEqual(shortcuts.concat(Object.values(Region).map(() => null)))
    expect(labels('mac').slice(0, 2)).toEqual(['⌥ ⇧ ←', '⌥ ⇧ →'])
  })

  test('an entry is the same command whichever window it is for', () => {
    const place = (region: ArrangeRegion) => ({
      kind: WmCommandKind.Place,
      to: { kind: DestinationKind.Region, region },
    })
    const commands: Record<ArrangeActionValue, object> = {
      [ArrangeAction.StepLeft]: { kind: WmCommandKind.Step, direction: Left },
      [ArrangeAction.StepRight]: { kind: WmCommandKind.Step, direction: Right },
      [ArrangeAction.StepUp]: { kind: WmCommandKind.Step, direction: Up },
      [ArrangeAction.StepDown]: { kind: WmCommandKind.Step, direction: Down },
      [ArrangeAction.Narrower]: sized(SplitAxis.Horizontal, -1),
      [ArrangeAction.Wider]: sized(SplitAxis.Horizontal, 1),
      [ArrangeAction.Shorter]: sized(SplitAxis.Vertical, -1),
      [ArrangeAction.Taller]: sized(SplitAxis.Vertical, 1),
      [ArrangeAction.LeftHalf]: place(Region.LeftHalf),
      [ArrangeAction.RightHalf]: place(Region.RightHalf),
      [ArrangeAction.TopHalf]: place(Region.TopHalf),
      [ArrangeAction.BottomHalf]: place(Region.BottomHalf),
      [ArrangeAction.TopLeftQuarter]: place(Region.TopLeftQuarter),
      [ArrangeAction.TopRightQuarter]: place(Region.TopRightQuarter),
      [ArrangeAction.BottomLeftQuarter]: place(Region.BottomLeftQuarter),
      [ArrangeAction.BottomRightQuarter]: place(Region.BottomRightQuarter),
      [ArrangeAction.LeftThird]: place(Region.LeftThird),
      [ArrangeAction.CenterThird]: place(Region.CenterThird),
      [ArrangeAction.RightThird]: place(Region.RightThird),
    }
    for (const entry of ARRANGE_ENTRIES) {
      expect(entry.command('w')).toEqual({ ...commands[entry.id], id: 'w' } as ArrangeCommand)
    }
  })
})

type ArrangeRegion = (typeof Region)[keyof typeof Region]

function sized(axis: 'horizontal' | 'vertical', delta: -1 | 1): object {
  return { kind: WmCommandKind.Size, axis, delta }
}

describe('Arrange shortcuts', () => {
  const codes: readonly (readonly [string, ArrangeActionValue])[] = [
    ['ArrowLeft', ArrangeAction.StepLeft],
    ['ArrowRight', ArrangeAction.StepRight],
    ['ArrowUp', ArrangeAction.StepUp],
    ['ArrowDown', ArrangeAction.StepDown],
    ['Minus', ArrangeAction.Narrower],
    ['Equal', ArrangeAction.Wider],
    ['BracketLeft', ArrangeAction.Shorter],
    ['BracketRight', ArrangeAction.Taller],
  ]

  test('each runs its command for the focused window, and ends as the command alone does', () => {
    for (const layout of Object.values(LayoutMode)) {
      for (const [code, id] of codes) {
        const keyed = open(layout, 'a', 'b', 'c')
        const direct = open(layout, 'a', 'b', 'c')
        expect(press(keyed, code).defaultPrevented).toBe(true)
        const { command } = ARRANGE_ENTRIES.find((entry) => entry.id === id)!
        direct.engine.run([command('id-c')])
        expect(keyed.log.reports).toEqual(direct.log.reports)
        expect(keyed.engine.serialize()).toEqual(direct.engine.serialize())
        expect(announced(keyed)).toBe(announced(direct))
      }
    }
  })

  test('a held key arranges once', () => {
    const h = open(LayoutMode.Scrolling, 'a', 'b', 'c')
    const chord = { altKey: true, shiftKey: true, code: 'ArrowLeft' }
    h.doc.body.dispatchEvent(new FakeEvent('keydown', chord))
    expect(press(h, 'ArrowLeft', { repeat: true }).defaultPrevented).toBe(true)
    expect(h.log.reports).toHaveLength(1)
  })

  test('they are the app’s keys in Console mode, and do nothing with no window', () => {
    const h = open(LayoutMode.Scrolling, 'a', 'b')
    h.engine.run([{ kind: WmCommandKind.SetShell, shell: ShellMode.Console }])
    for (const [code] of codes) expect(press(h, code).defaultPrevented).toBe(false)
    const empty = open(LayoutMode.Scrolling)
    for (const [code] of codes) expect(press(empty, code).defaultPrevented).toBe(true)
    expect(h.log.reports.concat(empty.log.reports)).toEqual([])
  })
})

describe('Announcements', () => {
  test('say where a window went', () => {
    const columns = open(LayoutMode.Scrolling, 'vim', 'zsh', 'logs')
    expect(announced(columns)).toBe('')
    expect(says(columns, step('vim', 'right'))).toBe('vim, 2 of 3')
    expect(says(columns, size('vim', 'horizontal', 1))).toBe('vim, 67% wide')

    const tiles = open(LayoutMode.Tiling, 'vim', 'zsh', 'logs')
    expect(says(tiles, step('zsh', 'down'))).toBe('zsh swapped with logs')
    const beside = (side: 'left' | 'right' | 'up' | 'down'): ArrangeCommand => ({
      kind: WmCommandKind.Place,
      id: 'id-zsh',
      to: { kind: DestinationKind.Beside, windowId: 'id-vim', side },
    })
    expect(says(tiles, beside('left'))).toBe('zsh left of vim')
    expect(says(tiles, beside('right'))).toBe('zsh right of vim')
    expect(says(tiles, beside('up'))).toBe('zsh above vim')
    expect(says(tiles, beside('down'))).toBe('zsh below vim')
    const halves = [
      [ArrangeAction.RightHalf, 'zsh, right half'],
      [ArrangeAction.TopHalf, 'zsh, top half'],
      [ArrangeAction.BottomHalf, 'zsh, bottom half'],
      [ArrangeAction.LeftHalf, 'zsh, left half'],
      [ArrangeAction.LeftHalf, 'zsh is already there'],
    ] as const
    for (const [id, words] of halves) {
      const entry = ARRANGE_ENTRIES.find((each) => each.id === id)!
      expect(says(tiles, entry.command('id-zsh'))).toBe(words)
    }

    const floating = open(LayoutMode.Floating, 'zsh')
    expect(says(floating, step('zsh', 'left'))).toBe('zsh moved left')
    expect(says(floating, size('zsh', 'vertical', 1))).toMatch(/^zsh, \d+% tall$/)
  })

  test('say why a window stays', () => {
    const tiles = open(LayoutMode.Tiling, 'vim', 'zsh')
    expect(says(tiles, step('zsh', 'up'))).toBe('Nothing above zsh')
    expect(says(tiles, step('zsh', 'down'))).toBe('Nothing below zsh')
    expect(says(tiles, step('zsh', 'right'))).toBe('Nothing right of zsh')
    expect(says(tiles, step('vim', 'left'))).toBe('Nothing left of vim')
    expect(says(tiles, size('vim', 'vertical', 1))).toBe("vim can't get taller")
    expect(says(tiles, step('gone', 'left'))).toBe('That window is closed')
    tiles.engine.run([
      { kind: WmCommandKind.ToggleState, id: 'id-vim', state: WindowStateKey.Maximized },
    ])
    expect(says(tiles, step('zsh', 'left'))).toBe(
      'Not available while a window is maximized or full screen',
    )

    const alone = open(LayoutMode.Tiling, 'zsh')
    const { command } = ARRANGE_ENTRIES.find(({ id }) => id === ArrangeAction.LeftHalf)!
    expect(says(alone, command('id-zsh'))).toBe('Nothing beside zsh')
    expect(says(alone, size('zsh', 'horizontal', -1))).toBe("zsh can't get narrower")

    const floating = open(LayoutMode.Floating, 'zsh')
    expect(says(floating, command('id-zsh'))).toBe('zsh, left half')
    expect(says(floating, command('id-zsh'))).toBe('zsh is already there')
    while (floating.engine.check(step('zsh', 'up')) === null) says(floating, step('zsh', 'up'))
    expect(says(floating, step('zsh', 'up'))).toBe("zsh can't move further up")

    const columns = open(LayoutMode.Scrolling, 'zsh')
    expect(says(columns, step('zsh', 'up'))).toBe('Not available in Scrolling')
    columns.engine.run([
      { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: MOBILE_VIEWPORT },
    ])
    expect(says(columns, step('zsh', 'up'))).toBe('Not available on a phone')
    columns.engine.run([{ kind: WmCommandKind.SetShell, shell: ShellMode.Console }])
    expect(says(columns, step('zsh', 'left'))).toBe('Not available in Console mode')
  })

  test('one region says them all, whoever sent the command', () => {
    const h = open(LayoutMode.Scrolling, 'vim', 'zsh')
    const regions = (el = h.root): number =>
      el.children.reduce((sum, child) => sum + regions(child), Number(el.hasAttribute('aria-live')))
    press(h, 'ArrowLeft')
    expect(announced(h)).toBe('zsh, 1 of 2')
    expect(says(h, step('zsh', 'right'))).toBe('zsh, 2 of 2')
    expect(regions()).toBe(1)
  })
})
