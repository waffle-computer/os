import { expect, test, mock } from 'bun:test'
import { runLauncher } from '../../src/launcher/launcher'
import { parseLine } from '../../src/launcher/parse'
import { routeInput } from '../../src/terminal/input'
import { fixture } from './fixture'

test('literal argv keeps quotes, concatenation, escapes and empty values', () => {
  expect(parseLine(String.raw`echo 'a b' c\ d '' "" x"y" \$HOME '*' "~" '~' '\t' \~`)).toEqual({
    name: 'echo',
    args: ['a b', 'c d', '', '', 'xy', '$HOME', '*', '~', '~', '\\t', '~'],
  })
  expect(parseLine(`export A="hello world" B= C='~' D='x=y'`)).toEqual({
    name: 'export',
    args: ['A=hello world', 'B=', 'C=~', 'D=x=y'],
  })
  expect(parseLine('  ')).toBeUndefined()
})

test('reject unsupported syntax before running any command', () => {
  for (const line of [
    "echo 'broken",
    'echo | cat',
    'echo >foo',
    '<foo cat',
    '(pwd)',
    'pwd && ls',
    'pwd || ls',
    'pwd;',
    'pwd &',
    'pwd; ls',
    'pwd\nls',
    'pwd\r',
    'echo "$HOME"',
    'echo $HOME',
    'echo $(pwd)',
    'echo `pwd`',
    'echo ~',
    'echo ~/foo',
    'echo *',
    'echo a?',
    'echo [ab]',
    'echo {a,b}',
    'echo <(ls)',
    'A=b ls',
    'declare A=b',
    'export A=~',
    'export A=$HOME',
    'export A="$(pwd)"',
    'export A+=b',
    'export A=(a b)',
    'if true; then pwd; fi',
  ])
    expect(() => parseLine(line), line).toThrow()
})

test('only the attached foreground receives passed-through keys and replies', () => {
  const writeInput = mock(async (_bytes: Uint8Array) => {})
  let active = false
  const data = routeInput({ attached: () => active, writeInput, report: () => {} })
  for (const key of ['\x1bOP', '\x1b[6~', '\x1a', '\x1b[1;1R'])
    data({ bytes: new TextEncoder().encode(key) })
  expect(writeInput).not.toHaveBeenCalled()
  active = true
  const bytes = Uint8Array.of(3)
  data({ bytes })
  active = false
  data({ bytes })
  expect(writeInput).toHaveBeenCalledTimes(1)
  expect(writeInput).toHaveBeenCalledWith(bytes)
})

test('interrupt reprompts and builtin output precedes the next read', async () => {
  const { session } = fixture()
  await session.open()
  const lines: string[] = []
  const answers = [{ kind: 'interrupt' }, { kind: 'submit', text: 'pwd' }, { kind: 'end' }] as const
  let index = 0
  await runLauncher(session, {
    prompt: async (prompt) => {
      lines.push(prompt)
      return answers[index++]!
    },
    output: (text) => lines.push(text),
    reset: async () => {},
    reboot: async () => {},
  })
  const label = '\x1b[36m~\x1b[0m \x1b[90m$\x1b[0m '
  expect(lines.slice(1)).toEqual([label, label, '/home/user\r\n', label])
  expect(session.state.phase).toBe('closed')
})

test('abort joins an outstanding prompt without closing a new session', async () => {
  const { session } = fixture()
  await session.open()
  const controller = new AbortController()
  const prompt = mock(async (_label: string, signal?: AbortSignal) => {
    controller.abort()
    signal!.throwIfAborted()
    return { kind: 'end' } as const
  })
  await runLauncher(session, {
    prompt,
    output: () => {},
    reset: async () => {},
    reboot: async () => {},
    signal: controller.signal,
  })
  expect(prompt).toHaveBeenCalledTimes(1)
  expect(session.state.phase).toBe('ready')
  await session.close()
})

test('cd checks the directory, exports update atomically and clear runs as a guest', async () => {
  const { session, fs } = fixture()
  fs.stat = async (path) => (path === '/home/user/docs' ? { kind: 'dir', path } : undefined)
  await session.open()
  const commands = [
    'cd docs',
    'pwd',
    'cd missing',
    'export TERM=dumb BAD-NAME=x',
    'unset HOME TERM',
    'export PATH=/usr/bin MSG="a b"',
    'export',
    'pkg install ls',
    'clear',
    'reset',
    'yes',
  ]
  const runForeground = mock(async () => ({ kind: 'exited', code: 1, status: 1 }) as const)
  const installProgram = mock(async () => {})
  const reset = mock(async () => {})
  const lines: string[] = []
  await runLauncher(
    {
      state: session.state,
      resolveDirectory: session.resolveDirectory.bind(session),
      runForeground,
      installProgram,
      cleanImages: async () => {},
      listPrograms: () => [],
      close: () => session.close(),
      checkpoint: () => session.checkpoint(),
      status: () => session.status(),
    },
    {
      prompt: async () => ({ kind: 'submit', text: commands.shift()! }),
      output: (text) => lines.push(text.trim()),
      reset,
      reboot: async () => {},
    },
  )
  expect(lines).toContain('/home/user/docs')
  expect(lines).toContain('Not a directory: missing')
  expect(lines).toContain('MSG=a b')
  expect(lines.some((line) => line.startsWith('TERM='))).toBe(false)
  expect(lines).toContain('clear exited with status 1')
  expect(installProgram).toHaveBeenCalledWith('ls')
  expect(runForeground).toHaveBeenCalledWith('clear', [], {
    cwd: '/home/user/docs',
    env: { PATH: '/usr/bin', PWD: '/home/user/docs', MSG: 'a b' },
    unset: new Set(['HOME', 'TERM']),
    signal: undefined,
  })
  expect(reset).toHaveBeenCalledTimes(1)
})

test('status uses live geometry and poweroff flushes and releases home', async () => {
  const { session, events } = fixture()
  await session.open()
  session.resize(93, 31)
  const lines: string[] = []
  const commands = ['status', 'save', 'poweroff']
  await runLauncher(session, {
    prompt: async () => ({ kind: 'submit', text: commands.shift()! }),
    output: (text) => lines.push(text),
    reset: async () => {},
    reboot: async () => {},
  })
  expect(lines.join('')).toContain('/home/user on OPFS')
  expect(lines.join('')).toContain('Programs: 0/0 installed, 0 pending, 0 failed')
  expect(lines.join('')).toContain('Terminal: 93x31')
  expect(events.slice(-3)).toEqual(['flush', 'flush', 'dispose'])
})

test('each failed save produces one notice and no success line', async () => {
  const { session, fs } = fixture()
  await session.open()
  const lines: string[] = []
  const output = (line: string) => lines.push(line.trim())
  session.onSaveError = output
  fs.flush = async () => {
    throw new Error('quota')
  }
  const commands = ['save', 'save', 'poweroff']
  await runLauncher(session, {
    prompt: async () => ({ kind: 'submit', text: commands.shift()! }),
    output,
    reset: async () => {},
    reboot: async () => {},
  })
  expect(lines.slice(1)).toEqual(['Could not save. quota', 'Could not save. quota'])
})

for (const answer of ['interrupt', '', 'n', 'yes please', 'y', 'YeS']) {
  test(`reset confirmation with ${JSON.stringify(answer)} only accepts explicit consent`, async () => {
    const { session } = fixture()
    await session.open()
    const reset = mock(async () => {})
    const reboot = mock(async () => {})
    const prompts: string[] = []
    const commands = ['reset', answer, 'reboot']
    await runLauncher(session, {
      prompt: async (label) => {
        prompts.push(label)
        const text = commands.shift()!
        if (text === 'interrupt') return { kind: 'interrupt' }
        return { kind: 'submit', text }
      },
      output: () => {},
      reset,
      reboot,
    })
    expect(prompts[1]).toBe('Delete everything in /home/user and reboot? [y/N] ')
    const consent = answer === 'y' || answer === 'YeS'
    expect(reset).toHaveBeenCalledTimes(Number(consent))
    expect(reboot).toHaveBeenCalledTimes(Number(!consent))
    await session.close()
  })
}
