import { expect, test } from 'bun:test'
import { Catalogue } from '../../src/commands/catalogue'
import { parseCli, runCli } from '../../src/commands/cli'
import { Kind, Source, refused, type Result } from '../../src/commands/contract'
import type { Command, Declaration } from '../../src/commands/declaration'
import { Open } from '../../src/commands/open'
import { Focus, List, Place } from '../../src/commands/window-actions'
import { SetTheme } from '../../src/desktop/preferences/theme-command'
import { DesktopProgram as Program } from '../../src/session/commands/desktop-command'
import { ExitCode, type HostCommandWriter } from '../../src/session/host-commands'
import { DestinationKind, Direction, LayoutMode, Region } from '../../src/wm/core'

function fixture(response: Result = { ok: true }) {
  const calls: unknown[] = []
  const signal = new AbortController().signal
  const catalogue = new Catalogue(
    () => undefined,
    () => {},
  )
  const capture = (input: unknown) => {
    calls.push(input)
    return response
  }
  catalogue.register(List, capture, signal)
  catalogue.register(Place, capture, signal)
  catalogue.register(Focus, capture, signal)
  catalogue.register(Open, capture, signal)
  catalogue.register(SetTheme, capture, signal)
  const caller = { source: Source.Guest, current: () => true, signal }
  const declarations = catalogue.declarations(caller)
  return { calls, declarations }
}

async function invoke(
  declarations: readonly Declaration[],
  argv: readonly string[],
  cmd: Program = Program.Waffle,
  refusal?: string,
) {
  const stdout: string[] = []
  const stderr: string[] = []
  const exit: number[] = []
  const writer: HostCommandWriter = {
    async stdout(text) {
      stdout.push(text)
    },
    async stderr(text) {
      stderr.push(text)
    },
    async exit(code) {
      exit.push(code)
    },
    async error(message) {
      throw new Error(message)
    },
  }
  await runCli(cmd, argv, writer, declarations, refusal)
  return { stdout, stderr, exit }
}

test('a new owner supplies help, aliases, validation, kind and dispatch without a CLI table', async () => {
  const visits: string[] = []
  const command: Command<string> = {
    id: 'sample change',
    title: 'Choose a color',
    choices: () => [{ title: 'Choose green', input: 'green' }],
    kind: Kind.Change,
    aliases: ['recolor'],
    grammar: () => ({
      usage: 'COLOR',
      parse: ([color]) =>
        color ? { ok: true, input: color } : { ok: false, error: 'Missing color.', usage: true },
    }),
  }
  const catalogue = new Catalogue(
    () => undefined,
    () => {},
  )
  const lifetime = new AbortController()
  const { signal } = lifetime
  catalogue.register(
    command,
    (color) => {
      visits.push(color)
      return { ok: true, after: color }
    },
    signal,
  )
  const caller = { source: Source.Guest, current: () => true, signal }
  const declarations = catalogue.declarations(caller)
  const help = await invoke(declarations, ['help'])
  expect(help.stdout[0]).toContain('sample change COLOR')
  expect(help.stdout[0]).toContain('recolor COLOR')
  expect(help.stdout[0]).toContain('Choose a color')
  const missing = await invoke(declarations, ['recolor'])
  expect(missing.exit).toEqual([ExitCode.Usage])
  const parsed = await parseCli(Program.Waffle, ['recolor', 'dark blue'], declarations)
  if (!parsed.ok) throw new Error(parsed.error)
  expect(parsed.kind).toBe(Kind.Change)
  expect(visits).toBeEmpty()
  expect(await parsed.run()).toEqual({ ok: true, after: 'dark blue' })
  const controls = catalogue.bind({ ...caller, source: Source.User })
  const choices = catalogue.choices(controls)
  expect(choices[0]?.title).toBe('Choose green')
  expect(await choices[0]!.run()).toEqual({ ok: true, after: 'green' })
  const denied = catalogue.declarations(caller, Kind.Look)
  expect((await invoke(denied, ['recolor', 'red'])).exit).toEqual([ExitCode.Error])
  lifetime.abort()
  expect(await parsed.run()).toMatchObject({ ok: false })
  expect(choices[0]?.available()).toBe(false)
  expect(await choices[0]!.run()).toMatchObject({ ok: false })
  expect(catalogue.choices(controls)).toBeEmpty()
  expect(visits).toEqual(['dark blue', 'green'])
})

test('window arguments use the WM regions and preserve omitted targets', async () => {
  const { calls, declarations } = fixture()
  await invoke(declarations, ['window', 'focus', 'w4'])
  await invoke(declarations, ['window', 'focus'])
  await invoke(declarations, ['window', 'place', 'Files', '--at', '-40,60'])
  await invoke(declarations, ['window', 'place', '--left-of', 'w4'])
  expect(calls).toEqual([
    { target: 'w4' },
    {},
    { target: 'Files', to: { kind: DestinationKind.Position, x: -40, y: 60 } },
    { to: { kind: DestinationKind.Beside, side: Direction.Left, windowId: 'w4' } },
  ])
  for (const region of Object.values(Region)) {
    await invoke(declarations, ['window', 'place', region])
    expect(calls.at(-1)).toEqual({ to: { kind: DestinationKind.Region, region } })
  }
})

test('open preserves literal shell arguments and keeps xdg-open path only', async () => {
  const { calls, declarations } = fixture()
  const path = './Friday notes "1" $(x).txt'
  await invoke(declarations, ['-a', 'Files', path], Program.Open)
  await invoke(declarations, ['open', '-n', '-a', 'Terminal'])
  await invoke(declarations, [path], Program.XdgOpen)
  const literal = await invoke(declarations, ['xdg-open', '--', '--json'])
  expect(literal.stdout).toEqual(['OK\n'])
  expect(calls).toEqual([
    { app: 'Files', path },
    { additional: true, app: 'Terminal' },
    { path },
    { path: '--json' },
  ])
})

test('both theme spellings resolve to the same setting and action kind', async () => {
  const { calls, declarations } = fixture()
  for (const args of [
    ['theme', 'nord'],
    ['set', 'theme', 'nord'],
  ]) {
    const parsed = await parseCli(Program.Waffle, args, declarations)
    if (!parsed.ok) throw new Error(parsed.error)
    expect(parsed.kind).toBe(Kind.Change)
    await parsed.run()
  }
  expect(calls).toEqual([{ theme: 'nord' }, { theme: 'nord' }])
})

test('malformed arguments never reach the owner and JSON errors exit with usage', async () => {
  const { calls, declarations } = fixture()
  for (const args of [
    [],
    ['list', 'extra'],
    ['list', '--json'],
    ['list\0'],
    ['window focus', 'w1'],
    ['window', 'focus', 'w1', 'w2'],
    ['window', 'place'],
    ['window', 'place', 'elsewhere'],
    ['window', 'place', '--at', '9.1,5'],
    ['window', 'place', 'w1', '--at', '1,2,3'],
    ['window', 'place', '--at', '99999999999999999999,5'],
    ['window', 'place', '--above'],
    ['theme'],
    ['theme', 'nord', 'extra'],
    ['set', 'theme', '--unsafe'],
    ['open'],
    ['open', '-a'],
    ['open', '-n', '-n', '.'],
    ['open', 'one', 'two'],
    ['open', '-a', 'Files', '-a', 'Settings'],
    ['open', '--unsafe'],
    ['open', ''],
    ['xdg-open', '-a', 'Files'],
    ['xdg-open', '--', 'one', 'two'],
  ]) {
    const out = await invoke(declarations, ['--json'].concat(args))
    expect(out.exit).toEqual([ExitCode.Usage])
    expect(out.stderr).toBeEmpty()
    expect(out.stdout).toHaveLength(1)
    expect(JSON.parse(out.stdout[0]!)).toMatchObject({ ok: false, usage: true })
  }
  expect(calls).toBeEmpty()
})

test('plain stderr and a single JSON line cannot issue terminal instructions', async () => {
  const error = 'bad\x1b]52;c;foo\x07\r\n\u009b2J\u202e\u2028'
  const { declarations } = fixture(refused(error))
  const plain = await invoke(declarations, ['list'])
  expect(plain.exit).toEqual([ExitCode.Error])
  expect(plain.stdout).toBeEmpty()
  expect(plain.stderr[0]).toStartWith('bad\\u001b')
  const json = await invoke(declarations, ['list', '--json'])
  expect(json.exit).toEqual([ExitCode.Error])
  expect(json.stderr).toBeEmpty()
  expect(json.stdout).toHaveLength(1)
  expect(JSON.parse(json.stdout[0]!)).toEqual({ ok: false, error })
  for (const line of [plain.stderr[0]!, json.stdout[0]!]) {
    expect(line).toEndWith('\n')
    expect(line.slice(0, -1)).not.toMatch(/[\p{Cc}\p{Bidi_Control}\u2028]/u)
  }
})

test('locked, stopped and retired requests skip grammar and execution, including help', async () => {
  let parsed = false
  const command: Declaration = {
    ...List,
    grammar() {
      parsed = true
      throw new Error('Unexpected parse.')
    },
  }
  for (const name of ['list', 'help']) {
    const out = await invoke([command], [name, '--json'], Program.Waffle, 'Stopped.')
    expect(out.exit).toEqual([ExitCode.Error])
    expect(out.stderr).toBeEmpty()
    expect(JSON.parse(out.stdout[0]!)).toEqual({ ok: false, error: 'Stopped.' })
  }
  expect(parsed).toBe(false)
})

test('successful edits return applied values and keep unchanged commands successful', async () => {
  const result = { ok: true, changed: false, target: 'w1', before: 'w1', after: 'w1' } as const
  const { declarations } = fixture(result)
  const out = await invoke(declarations, ['--json', 'window', 'focus', 'w1'])
  expect(out).toEqual({ stdout: [JSON.stringify(result) + '\n'], stderr: [], exit: [ExitCode.Ok] })
  const plain = await invoke(declarations, ['window', 'focus', 'w1'])
  expect(plain.stdout).toEqual(['w1  unchanged\n'])
})

test('plain listings identify active desktops, focus, hidden windows and apps without control codes', async () => {
  const win = {
    id: 'w1',
    app: 'Terminal',
    title: 'Terminal 1',
    desktop: 'd1',
    output: 'o1',
    focused: true,
    hidden: false,
    rect: { x: 0, y: 0, width: 400, height: 600 },
  }
  const { declarations } = fixture({
    ok: true,
    apps: ['Files', 'Terminal'],
    desktops: [{ id: 'd1', output: 'o1', active: true }],
    outputs: [
      { id: 'o1', layout: LayoutMode.Floating },
      { id: 'o2', layout: LayoutMode.Tiling },
    ],
    windows: [win, { ...win, id: 'w2', focused: false, hidden: true, title: 'hidden\x1b[2J' }],
  })
  const result = await invoke(declarations, ['list'])
  expect(result.stderr).toBeEmpty()
  expect(result.stdout[0]).toContain('Outputs: o1 (floating), o2 (tiling)')
  expect(result.stdout[0]).toContain('d1  o1  active')
  expect(result.stdout[0]).toContain('w1  Terminal  Terminal 1  d1  o1  focused')
  expect(result.stdout[0]).toContain('w2  Terminal  hidden\\u001b[2J  d1  o1  hidden')
  expect(result.stdout[0]).toContain('Apps: Files, Terminal')
})

test('a failed lazy import or handler still produces one failure result', async () => {
  const fail = () => {
    throw new Error('internal details')
  }
  const parser: Declaration = { ...List, grammar: fail }
  const handler: Declaration = {
    ...List,
    grammar: async () => ({ usage: '', parse: () => ({ ok: true, run: fail }) }),
  }
  for (const command of [parser, handler]) {
    const result = await invoke([command], ['list', '--json'])
    expect(result.exit).toEqual([ExitCode.Error])
    expect(result.stderr).toBeEmpty()
    expect(result.stdout).toHaveLength(1)
    expect(JSON.parse(result.stdout[0]!)).toMatchObject({ ok: false })
    expect(result.stdout[0]).not.toContain('internal details')
  }
})

test('help gives available names, examples and the rules for an omitted target', async () => {
  const { calls, declarations } = fixture()
  const help = await invoke(declarations, ['help'])
  for (const word of [
    'calling terminal',
    'Floating',
    'window focus w4',
    'nord',
    'everforest',
    'open -a Files',
    'open -n -a Terminal',
    ...Object.values(Region),
  ])
    expect(help.stdout[0]).toContain(word)
  expect(calls).toBeEmpty()
})
