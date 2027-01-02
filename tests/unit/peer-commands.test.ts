import { BootOutcomeKind } from '@waffle-os/runtime'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { GuestCommand, TerminalOrigin } from '../../src/session/commands/desktop-command'
import { createMockBootedTerminal, fixture } from './fixture'
import { useDesktop } from './fixtures/desktop-boot'
import { localDisplay } from './fixtures/terminal-display'

const request = { cmd: 'waffle', argv: ['list'], cwd: '/home/user' }
const geometry = { cols: 96, rows: 36 }
const pid = 81
let app: ReturnType<typeof fixture>

beforeEach(() => {
  app = fixture()
})

afterEach(async () => {
  app.boots.at(-1)?.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
  await app.session.close()
})

function run(payload: object = request) {
  const client = app.hostHub!.connect({ pid })
  client.send(JSON.stringify(payload) + '\n')
  return client
}

async function firstTerminal() {
  const init = app.hostHub!.connect({ pid: 1, generation: 1 })
  init.send('{"role":"init-lifecycle"}\n')
  const { console } = JSON.parse((await init.readLine())!) as {
    console: { tty: string; generation: number }
  }
  init.send(JSON.stringify({ ...console, event: 'tty-started', pid: 42 }) + '\n')
  const port = await app.session.firstShell!.open(geometry, {
    output: localDisplay(),
    onExited() {},
  })
  return { init, port: port! }
}

function proc(path: string) {
  const stats = new Map([
    ['/proc/81/stat', '81 (waffle) S 79 81 79 34832 0'],
    ['/proc/79/stat', '79 (nested) S 63 79 79 34832 0'],
    ['/proc/63/stat', '63 (a ) detached shell) S 42 63 63 0 0'],
    ['/proc/42/stat', '42 (bash) S 1 42 42 34817 0'],
  ])
  const text = stats.get(path)
  return text && new TextEncoder().encode(text)
}

test('the command socket passes the peer PID, exact cwd, alias and quoted words to Desktop', async () => {
  useDesktop(app.session)
  await app.session.open()
  const calls: GuestCommand[] = []
  app.session.desktopCommands = (call, writer) => {
    calls.push(call)
    return writer.exit(0)
  }
  const cwd = '/home/user/Friday notes'
  const argv = ['--', './a file "$X" & 🐝.txt']
  for (const cmd of ['waffle', 'open', 'xdg-open']) {
    const client = run({ cmd, argv, cwd, pid: 1, terminal: 'w1', origin: 'user' })
    expect(JSON.parse((await client.readLine())!)).toEqual({ type: 'exit', code: 0 })
    expect(calls.at(-1)).toMatchObject({ cmd, argv, cwd, pid })
    expect(await client.readLine()).toBeUndefined()
  }
  expect(calls).toHaveLength(3)
})

test('Console cannot dispatch desktop calls even if a page callback is present', async () => {
  await app.session.open()
  app.session.desktopCommands = (_, writer) => writer.exit(0)
  const client = run()
  expect(JSON.parse((await client.readLine())!)).toMatchObject({ type: 'error', code: 1 })
  expect(await client.readLine()).toBeUndefined()
})

test('invalid paths, malformed words and unknown programs never reach Desktop', async () => {
  useDesktop(app.session)
  await app.session.open()
  app.session.desktopCommands = (_, writer) => writer.exit(0)
  for (const fields of [
    { cwd: '.' },
    { cwd: '/home/user\0secret' },
    { argv: ['abc\ud800'] },
    { argv: ['\0'] },
    { cmd: '\u001b[2J' },
  ]) {
    const client = run({ ...request, ...fields })
    const frame = JSON.parse((await client.readLine())!) as { message: string }
    expect(frame).toMatchObject({ type: 'error', code: 2 })
    expect(frame.message).not.toContain('\u001b')
    expect(await client.readLine()).toBeUndefined()
  }
})

test('the nearest login shell survives setsid and a nested PTY, but its ID cannot follow reuse', async () => {
  useDesktop(app.session)
  Object.assign(app.fs, { readFile: async (path: string) => proc(path) })
  await app.session.open()
  const { init, port } = await firstTerminal()
  const matched = Promise.withResolvers<TerminalOrigin | undefined>()
  const resume = Promise.withResolvers<void>()
  app.session.desktopCommands = async (call, writer) => {
    matched.resolve(await call.origin())
    await resume.promise
    await writer.exit(0)
  }
  const client = run()
  const source = await matched.promise
  expect(source?.io).toBe(port.io)
  expect(source?.current()).toBe(true)
  await port.close()
  expect(JSON.parse((await init.readLine())!)).toMatchObject({ event: 'close-tty' })
  const next = createMockBootedTerminal(port.tty, port.generation + 1)
  Object.assign(app.boots[0]!.system, { openTerminal: () => next.terminal })
  const replacement = await app.session.openExtraTerminal(geometry, {
    output: localDisplay(),
    onExited() {},
  })
  expect(replacement?.tty).toBe(port.tty)
  expect(replacement?.generation).toBe(next.generation)
  expect(source?.current()).toBe(false)
  resume.resolve()
  await client.closed
})

test('an orphan with a familiar PTY, a cycle or a missing parent supplies no target', async () => {
  useDesktop(app.session)
  let parent = 1
  Object.assign(app.fs, {
    async readFile(path: string) {
      if (path === '/proc/81/stat')
        return new TextEncoder().encode(`81 (waffle) S ${parent} 81 81 34817 0`)
    },
  })
  await app.session.open()
  await firstTerminal()
  app.session.desktopCommands = async (call, writer) => {
    await writer.exit((await call.origin()) === undefined ? 0 : 1)
  }
  for (parent of [1, pid, 80]) {
    const client = run()
    expect(JSON.parse((await client.readLine())!)).toEqual({ type: 'exit', code: 0 })
    await client.closed
  }
})

for (const event of ['cancel', 'eof', 'shutdown']) {
  test(`a pending origin read cannot outlive ${event}`, async () => {
    useDesktop(app.session)
    const reading = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const reads: string[] = []
    Object.assign(app.fs, {
      async readFile(path: string) {
        reads.push(path)
        reading.resolve()
        await resume.promise
        return proc(path)
      },
    })
    await app.session.open()
    await firstTerminal()
    const cancelled = Promise.withResolvers<void>()
    const origin = Promise.withResolvers<TerminalOrigin | undefined>()
    app.session.desktopCommands = async (call) => {
      call.signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
      origin.resolve(await call.origin())
    }
    const client = run()
    await reading.promise
    if (event === 'cancel') client.send('{"type":"cancel"}\n')
    if (event === 'eof') client.close()
    if (event === 'shutdown') void app.session.close()
    await cancelled.promise
    await client.closed
    resume.resolve()
    expect(await origin.promise).toBeUndefined()
    expect(reads).toEqual(['/proc/81/stat'])
  })
}

test('large listings stream complete Unicode frames within the socket queue', async () => {
  useDesktop(app.session)
  await app.session.open()
  const text = 'x' + '🎹'.repeat(48_000)
  app.session.desktopCommands = async (_, writer) => {
    await writer.stdout(text)
    await writer.exit(0)
  }
  const client = run()
  const chunks: string[] = []
  for (;;) {
    const frame = JSON.parse((await client.readLine())!) as
      | { type: 'stdout'; data: string }
      | { type: 'exit'; code: number }
    if (frame.type !== 'stdout') {
      expect(frame).toEqual({ type: 'exit', code: 0 })
      break
    }
    expect(frame.data.isWellFormed()).toBe(true)
    chunks.push(frame.data)
  }
  expect(chunks.join('')).toBe(text)
  expect(await client.readLine()).toBeUndefined()
})

test('missing cwd leaves status available and refuses open before it touches the desktop', async () => {
  useDesktop(app.session)
  await app.session.open()
  const status = run({ cmd: 'status', argv: [] })
  expect(JSON.parse((await status.readLine())!)).toMatchObject({ type: 'stdout' })
  expect(JSON.parse((await status.readLine())!)).toEqual({ type: 'exit', code: 0 })
  const message = 'Working directory unavailable. Change to a directory in Home and retry.'
  let opened = false
  app.session.desktopCommands = async () => {
    opened = true
  }
  const plain = run({ cmd: 'open', argv: ['.'] })
  expect(JSON.parse((await plain.readLine())!)).toEqual({ type: 'error', message, code: 1 })
  const json = run({ cmd: 'open', argv: ['.', '--json'] })
  const line = JSON.parse((await json.readLine())!) as { type: string; data: string }
  expect(line.type).toBe('stdout')
  expect(JSON.parse(line.data)).toEqual({ ok: false, error: message })
  expect(JSON.parse((await json.readLine())!)).toEqual({ type: 'exit', code: 1 })
  expect(opened).toBe(false)
})
