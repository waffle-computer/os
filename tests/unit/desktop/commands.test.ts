import { expect, test } from 'bun:test'
import {
  commandList,
  commandSearch,
  CommandGroup,
  CommandIcon,
  type CommandItem,
} from '../../../src/desktop/commands/list'
import {
  ARRANGE_ENTRIES,
  ArrangeAction,
  WM_CATALOGUE,
  WmShortcut,
  type CatalogueEntry,
} from '../../../src/wm'

const base = { target: 'first', execute() {}, lock() {} }

test('the catalogue contributes every command once and keeps its opening target', () => {
  const calls: [CatalogueEntry['id'], string | null][] = []
  const source = {
    ...base,
    execute(id: CatalogueEntry['id'], target: string | null) {
      calls.push([id, target])
    },
  }
  const commands = commandList(source).filter((item) => item.command)
  source.target = 'replacement'
  expect(calls).toEqual([])
  expect(commands).toHaveLength(WM_CATALOGUE.length)
  for (const { id, title } of WM_CATALOGUE) {
    const item = commands.find((row) => row.command === id)!
    expect(item.title).toBe(title)
    item.run()
  }
  const untargeted = new Set<CatalogueEntry['id']>([
    WmShortcut.NewTerminal,
    WmShortcut.ToggleOverview,
    WmShortcut.CycleLayout,
  ])
  expect(calls).toEqual(WM_CATALOGUE.map(({ id }) => [id, untargeted.has(id) ? null : 'first']))
})

test('an empty desktop retains system commands without offering window mutations', () => {
  const items = commandList({ ...base, target: null })
  expect(items.map((item) => item.title)).toEqual([
    'New Terminal',
    'Lock screen',
    'App Overview',
    'Next Layout',
  ])
})

test('each provider supplies independently selectable rows even for identical names', () => {
  const picked: string[] = []
  const item = (title: string, key = title): CommandItem => ({ title, run: () => picked.push(key) })
  const items = commandList({
    ...base,
    apps: [{ ...item('Files'), icon: CommandIcon.Files }],
    settings: [item('Appearance')],
    themes: [item('Tokyo Night')],
    windows: [item('Focus Shell')],
    workspaces: [item('Switch to Research')],
    layouts: [item('Floating')],
    files: [item('notes', 'project/notes'), item('notes', 'home/notes')],
    lock: () => picked.push('lock'),
  })
  expect(items[0]?.icon).toBe(CommandIcon.Files)
  expect(picked).toEqual([])
  for (const row of items) if (!row.command) row.run()
  expect(picked).toEqual([
    'Files',
    'Appearance',
    'Tokyo Night',
    'lock',
    'Focus Shell',
    'Switch to Research',
    'Floating',
    'project/notes',
    'home/notes',
  ])
})

test('search ranks exact titles above group hits, and searches aliases, paths and fuzzy terms', () => {
  const file = { title: 'café.md', hint: '/docs', keywords: '/docs/café.md', run() {} }
  const items = commandList({
    ...base,
    apps: [{ title: 'Files', run() {} }],
    settings: [{ title: 'Appearance', keywords: 'wallpaper', run() {} }],
    files: [file],
  })
  const search = commandSearch(items)
  const suggestions = items.filter((item) => item.group !== CommandGroup.Files)
  expect(search('  ')).toEqual(suggestions)
  expect(search('  FILES ')[0]?.title).toBe('Files')
  expect(search('settings wallpaper')[0]?.title).toBe('Appearance')
  expect(search('trm')[0]?.command).toBe(WmShortcut.NewTerminal)
  expect(search('snap left')[0]?.command).toBe(ArrangeAction.LeftHalf)
  expect(search('/docs cafe')[0]?.title).toBe(file.title)
  expect(search('never-a-match')).toEqual([])
  const matches = search('arrange').map((item) => item.command)
  for (const entry of ARRANGE_ENTRIES) expect(matches).toContain(entry.id)
  expect(search('')).toEqual(suggestions)
})

test('an executable and its aliases share one search result and leave default actions alone', () => {
  const providers = {
    ...base,
    files: [{ title: 'notes', hint: '~/notes', run() {} }],
    programs: [
      {
        title: 'python',
        hint: '/usr/local/bin/python',
        aliases: ['/bin/python3', '/usr/bin/python3'],
        run() {},
      },
      { title: 'dash', hint: '/usr/bin/dash', aliases: ['/bin/dash', '/bin/sh'], run() {} },
    ],
  }
  const commands = commandList(providers)
  const search = commandSearch(commands)
  const programs = (query: string) =>
    search(query).filter((item) => item.group === CommandGroup.Programs)
  expect(search('  ')).toEqual(
    commands.filter(
      (item) => item.group !== CommandGroup.Programs && item.group !== CommandGroup.Files,
    ),
  )
  const [python] = programs('python')
  expect(python).toMatchObject({ hint: '/usr/local/bin/python', icon: CommandIcon.Copy })
  for (const term of [
    'python',
    'PYTHON3',
    '/usr/local/bin/python',
    '/bin/python3',
    '/usr/bin/python3',
  ]) {
    expect(programs(term)).toEqual([python!])
  }
  expect(programs('sh').map((item) => item.title)).toEqual(['dash'])
  expect(programs('usr')).toEqual([])
  expect(programs('rm')).toEqual([])
  expect(programs('python3; echo injected')).toEqual([])
  expect(programs('')).toEqual([])
})
