import { expect, test } from 'bun:test'
import type { Platform } from '@shaulavo/hotkeys'
import { bindDesktopKeys, Shortcut, shortcuts } from '../../../src/desktop/keys'
import { WM_CATALOGUE } from '../../../src/wm'
import { createViews } from '../wm/harness'

function guide(platform: Platform) {
  const { doc, views, abort } = createViews({ platform })
  try {
    const document = doc as unknown as Document
    const keys = views.keys(document)!
    const actions = { commands() {}, step() {}, workspaces() {} }
    bindDesktopKeys(document.body, keys, views.keymap.platform, actions, abort.signal)
    const groups = shortcuts(keys)
    expect(groups.map(({ name }) => name)).toEqual(['Desktop', 'Windows', 'Move and resize'])

    const rows = groups.flatMap((group) => group.rows)
    const ids = WM_CATALOGUE.map<string>(({ id }) => id).concat(Object.values(Shortcut))
    const bound = ids.flatMap((id) => keys.label(id) ?? [])
    const shown = rows.flatMap(({ label }) => label.split(' or '))
    expect(shown).toHaveLength(bound.length)
    expect(shown).toEqual(expect.arrayContaining(bound))
    return Object.fromEntries(
      rows.map(({ title, strokes }) => [title, strokes.map(({ parts }) => parts)]),
    )
  } finally {
    abort.abort()
  }
}

for (const platform of ['linux', 'windows'] as const) {
  test(`${platform} shows the desktop chords and keeps multiword key names together`, () => {
    const caps = guide(platform)
    expect(caps['Command bar']).toEqual([['Alt', 'Shift', 'K']])
    expect(caps['Next layout']).toEqual([['Alt', 'Shift', 'Space']])
    expect(caps['New terminal']).toEqual([['Alt', 'Shift', '↵']])
    expect(caps['Show workspaces']).toEqual([['Ctrl', 'Alt', '↑']])
    expect(caps['Switch workspace']).toEqual([['Ctrl', 'Alt', '←'], ['→']])
    expect(caps['Previous or next window']).toEqual([['Alt', 'Shift', 'H'], ['L']])
    expect(caps['Move window']).toEqual([['Alt', 'Shift', '←'], ['→'], ['↑'], ['↓']])
    expect(caps['Change width']).toEqual([['Alt', 'Shift', '−'], ['=']])
    expect(caps['Change height']).toEqual([['Alt', 'Shift', '['], [']']])
  })
}

test('Mac shows Command for the desktop and Option for window commands', () => {
  const caps = guide('mac')
  expect(caps['Command bar']).toEqual([['⌘', 'P']])
  expect(caps['Next layout']).toEqual([['⌥', '⇧', '␣']])
  expect(caps['New terminal']).toEqual([['⌥', '⇧', '↵']])
  expect(caps['Show workspaces']).toEqual([['⌃', '⌘', '↑']])
  expect(caps['Switch workspace']).toEqual([['⌃', '⌘', '←'], ['→']])
  expect(caps['Previous or next window']).toEqual([['⌥', '⇧', 'H'], ['L']])
  expect(caps['Move window']).toEqual([['⌥', '⇧', '←'], ['→'], ['↑'], ['↓']])
  expect(caps['Change width']).toEqual([['⌥', '⇧', '−'], ['=']])
  expect(caps['Change height']).toEqual([['⌥', '⇧', '['], [']']])
})

test('only bound actions appear and alternatives with different modifiers keep each chord', () => {
  const { doc, views, abort } = createViews()
  try {
    const keys = views.keys(doc as unknown as Document)!
    keys.addKeymap([
      { command: Shortcut.Palette, keys: '[BracketLeft]' },
      { command: Shortcut.Previous, keys: 'Ctrl++' },
      { command: Shortcut.Next, keys: 'Alt+L' },
    ])
    const desktop = shortcuts(keys)[0]!
    expect(desktop.rows.map(({ title }) => title)).toEqual([
      'Command bar',
      'Switch workspace',
      'Next layout',
    ])
    expect(desktop.rows[0]?.strokes).toEqual([{ parts: ['['], continuation: false }])
    expect(desktop.rows[1]).toEqual({
      title: 'Switch workspace',
      label: 'Ctrl++ or Alt+L',
      strokes: [
        { parts: ['Ctrl', '+'], continuation: false },
        { parts: ['Alt', 'L'], continuation: false },
      ],
    })
  } finally {
    abort.abort()
  }
})

test('hosted remaps keep literal plus, multiword keys and sequence boundaries intact', () => {
  const { doc, views, abort } = createViews({ platform: 'mac' })
  try {
    const keys = views.keys(doc as unknown as Document)!
    const remove = keys.addKeymap([
      { command: Shortcut.Previous, keys: 'Mod+K Mod++' },
      { command: Shortcut.Next, keys: ['Mod+K', { mod: true, code: 'NumpadAdd' }] },
    ])
    const row = () => shortcuts(keys)[0]!.rows.find(({ title }) => title === 'Switch workspace')
    expect(row()).toEqual({
      title: 'Switch workspace',
      label: '⌘ K ⌘ + or ⌘ K ⌘ Numpad Add',
      strokes: [
        { parts: ['⌘', 'K'], continuation: false },
        { parts: ['⌘', '+'], continuation: true },
        { parts: ['⌘', 'K'], continuation: false },
        { parts: ['⌘', 'Numpad Add'], continuation: true },
      ],
    })
    remove()
    expect(row()).toBeUndefined()
    expect(keys.keycaps(Shortcut.Next)).toBeNull()
  } finally {
    abort.abort()
  }
})

test('a shared terminal has no shortcut for requesting a new shell on the leader', () => {
  const { doc, views, abort } = createViews()
  try {
    const keys = views.keys(doc as unknown as Document)!
    const titles = shortcuts(keys, false).flatMap((group) => group.rows.map((row) => row.title))
    expect(titles).not.toContain('New terminal')
    expect(titles).toContain('Close window')
  } finally {
    abort.abort()
  }
})
