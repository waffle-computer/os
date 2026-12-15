import { expect, mock, test } from 'bun:test'
import type { Runtime, RuntimeTerminal, SpawnCommandOptions } from '@waffle-os/runtime'
import { Foreground, LeaderExit } from '../../src/session/foreground'
import { fixture } from './fixture'

function guest() {
  const { runtime, session, events, fs } = fixture()
  const calls: { path: string; args: string[]; options: SpawnCommandOptions }[] = []
  const opened = mock((_grid: { cols: number; rows: number }) => tty)
  const started = Promise.withResolvers<void>()
  const exit = Promise.withResolvers<unknown>()
  const room = Promise.withResolvers<void>()
  const blocked = Promise.withResolvers<void>()
  let output: ReadableStreamDefaultController<Uint8Array>
  const tty: RuntimeTerminal = {
    output: new ReadableStream<Uint8Array>({
      start(controller) {
        output = controller
      },
    }),
    resize(cols, rows) {
      events.push(`resize ${cols} ${rows}`)
    },
    write(bytes) {
      events.push('input ' + bytes)
      return bytes.length
    },
    writable() {
      blocked.resolve()
      return room.promise
    },
    close() {
      events.push('close')
      output.close()
      if (waiting) room.reject(new Error('closed'))
    },
  }
  let waiting = false
  void blocked.promise.then(() => {
    waiting = true
  })
  Object.assign(runtime, {
    openTerminal: opened,
    spawn(path: string, args: string[], options: SpawnCommandOptions) {
      expect(tty.output.locked).toBe(options.terminal === tty)
      calls.push({ path, args, options })
      started.resolve()
      return {
        result: exit.promise,
        kill() {
          events.push('kill')
          exit.resolve({ exit: null, stopRequested: 'kill' })
          return exit.promise
        },
      }
    },
  })
  return {
    session,
    events,
    fs,
    runtime,
    calls,
    tty,
    opened,
    started: started.promise,
    room,
    blocked: blocked.promise,
    emit: (...bytes: number[]) => output.enqueue(Uint8Array.from(bytes)),
    finish: () => exit.resolve({ exit: { kind: 'exited', code: 0, status: 0 } }),
  }
}

test('default interactive launch attaches all descriptors and tracks the last valid grid', async () => {
  const { session, events, calls, tty, opened, started, finish } = guest()
  await session.open()
  session.resize(99, 33)
  session.resize(0, 0)
  const result = session.runForeground('/bin/dash', ['-i'])
  await started
  expect(opened).toHaveBeenCalledWith({ cols: 99, rows: 33 })
  expect(calls).toEqual([
    {
      path: '/bin/dash',
      args: ['-i'],
      options: {
        cwd: '/home/user',
        env: {
          HOME: '/home/user',
          TERM: 'xterm-256color',
          TERMCAP: 'xterm-256color|xterm:co#80:li#24:am:ce=\\E[K:up=\\E[A:le=^H:cl=\\E[H\\E[2J:',
          SHELL: '/bin/dash',
          PATH: '/usr/bin:/bin',
          XDG_RUNTIME_DIR: '/run/user/1000',
          WAYLAND_DISPLAY: 'wayland-0',
        },
        terminal: tty,
      },
    },
  ])
  expect(session.attached).toBe(true)
  await expect(session.runForeground('ls')).rejects.toThrow('unavailable')
  session.resize(120, 44)
  session.resize(1.5, 12)
  finish()
  expect(await result).toMatchObject({ kind: 'exited', code: 0 })
  expect(events.slice(-3)).toEqual(['resize 120 44', 'close', 'flush'])
  expect(session.attached).toBe(false)
  await session.close()
})

test('PATH, cwd and explicit removals apply only to the requested launch', async () => {
  const { session, calls, finish, started, fs } = guest()
  fs.stat = async (path) => (path === '/work/tools/run' ? { kind: 'file' } : undefined)
  await session.open()
  const result = session.runForeground('run', [], {
    cwd: '/work',
    env: { PATH: 'tools:/bin', NEW: 'ok', TERM: 'dummy' },
    unset: ['TERM', 'HOME'],
  })
  await started
  expect(calls[0]?.path).toBe('/work/tools/run')
  expect(calls[0]?.options.env).toEqual({
    TERMCAP: 'xterm-256color|xterm:co#80:li#24:am:ce=\\E[K:up=\\E[A:le=^H:cl=\\E[H\\E[2J:',
    SHELL: '/bin/dash',
    PATH: 'tools:/bin',
    NEW: 'ok',
    XDG_RUNTIME_DIR: '/run/user/1000',
    WAYLAND_DISPLAY: 'wayland-0',
  })
  finish()
  await result
  expect(await session.runForeground('run', [], { unset: ['PATH'] })).toMatchObject({
    kind: 'start-failed',
  })
  expect(session.state.defaults?.env.TERM).toBe('xterm-256color')
  await session.close()
})

test('serialized partial writes resume at the accepted byte and reject paste overflow', async () => {
  const { session, tty, started, blocked, finish, room } = guest()
  await session.open()
  const result = session.runForeground('/bin/cat')
  await started
  const calls: number[][] = []
  tty.write = (bytes) => {
    calls.push(Array.from(bytes))
    if (calls.length === 1) return 1
    if (calls.length === 2) return 0
    return bytes.length
  }
  const first = session.writeInput(Uint8Array.of(1, 2, 3))
  await blocked
  const second = session.writeInput(Uint8Array.of(4))
  await expect(session.writeInput(new Uint8Array(1024 * 1024))).rejects.toThrow('queue full')
  expect(calls).toEqual([
    [1, 2, 3],
    [2, 3],
  ])
  room.resolve()
  await Promise.all([first, second])
  finish()
  await result
  await session.writeInput(Uint8Array.of(5))
  expect(calls).toEqual([[1, 2, 3], [2, 3], [2, 3], [4]])
  await session.close()
})

test('a slow sink orders chunks and prevents reprompt before delivery', async () => {
  const { session, started, finish, emit, events } = guest()
  const first = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  session.output = async (bytes) => {
    events.push('output ' + bytes)
    if (bytes[0] === 1) {
      first.resolve()
      await release.promise
      return
    }
    second.resolve()
    await done.promise
    events.push('delivered')
  }
  await session.open()
  const result = session.runForeground('/bin/ls')
  await started
  emit(1)
  emit(2)
  await first.promise
  expect(events.at(-1)).toBe('output 1')
  release.resolve()
  await second.promise
  finish()
  done.resolve()
  await result
  expect(events.indexOf('delivered')).toBeLessThan(events.indexOf('flush'))
  await session.close()
})

for (const action of ['reset', 'close', 'loss', 'abort'] as const) {
  test(`${action} cancels the guest, closes the PTY and discards blocked writes`, async () => {
    const { session, tty, started, blocked, fs, events } = guest()
    await session.open()
    tty.write = mock(() => 0)
    const controller = new AbortController()
    const result = session.runForeground('/bin/cat', [], { signal: controller.signal })
    await started
    const input = session.writeInput(Uint8Array.of(1))
    await blocked
    const pending = session.writeInput(Uint8Array.of(2))
    if (action === 'loss') fs.onOwnershipLost!()
    if (action === 'abort') controller.abort()
    if (action === 'reset') await session.resetHome()
    if (action === 'close' || action === 'loss') await session.close()
    expect(await result).toEqual({ kind: 'cancelled' })
    await Promise.all([input, pending])
    expect(tty.write).toHaveBeenCalledTimes(1)
    expect(events.filter((e) => e === 'kill' || e === 'close')).toEqual(['kill', 'close'])
    expect(tty.output.locked).toBe(false)
    if (action === 'reset')
      expect(events.indexOf('close')).toBeLessThan(events.indexOf('unlink home/user true'))
    await session.close()
  })
}

test('relative executables get a fresh PTY after start failure and signal exit', async () => {
  const { session, runtime } = guest()
  const terminals: RuntimeTerminal[] = []
  const outcomes = [
    { kind: 'start-failed', error: 'EACCES', code: 126, status: null },
    { kind: 'signaled', code: 2, status: 130 },
  ] as const
  const paths: string[] = []
  Object.assign(runtime, {
    openTerminal() {
      const channel = new TransformStream<Uint8Array, Uint8Array>()
      const tty = {
        output: channel.readable,
        resize() {},
        write: () => 0,
        writable: async () => {},
        close() {
          void channel.writable.close()
        },
      }
      terminals.push(tty)
      return tty
    },
    spawn(path: string, _args: readonly string[], options: SpawnCommandOptions) {
      expect(options.terminal).toBe(terminals.at(-1))
      paths.push(path)
      return { result: Promise.resolve({ exit: outcomes[paths.length - 1] }) }
    },
  })
  await session.open()
  for (const outcome of outcomes) {
    expect(await session.runForeground('./raw', [], { cwd: '/work', unset: ['PATH'] })).toEqual(
      outcome,
    )
    expect(terminals.at(-1)?.output.locked).toBe(false)
  }
  expect(paths).toEqual(['/work/./raw', '/work/./raw'])
  expect(new Set(terminals).size).toBe(2)
  await session.close()
})

test('a failed output sink cancels the guest and releases the reader', async () => {
  const { session, tty, started, emit, events } = guest()
  await session.open()
  session.output = async () => {
    throw new Error('renderer failed')
  }
  const result = session.runForeground('/bin/ls')
  await started
  emit(1)
  await expect(result).rejects.toThrow('renderer failed')
  expect(tty.output.locked).toBe(false)
  expect(events.slice(-3)).toEqual(['kill', 'close', 'flush'])
  await session.close()
})

test('PTY and captured launches share one lazy desktop policy and Wayland close revokes it', async () => {
  const h = guest()
  const policy = { revoke: mock(() => {}) }
  const createGraphicsSession = mock(() => policy)
  const display = await h.runtime.display()
  h.runtime.display = async () => ({ ...display, createGraphicsSession })
  await h.session.open()
  h.fs.stat = async (path) => ({ kind: path.startsWith('/run') ? 'dir' : 'file' })
  const port = await h.session.openWayland()
  expect(createGraphicsSession).not.toHaveBeenCalled()
  const foreground = h.session.runForeground('/bin/dash')
  await h.started
  h.finish()
  await foreground
  await h.session.runCaptured('/bin/pwd', [])
  expect(h.calls.map((call) => call.options.graphics)).toEqual([policy, policy])
  expect(createGraphicsSession).toHaveBeenCalledTimes(1)
  expect(policy.revoke).not.toHaveBeenCalled()
  await port.close()
  await h.session.close()
  expect(policy.revoke).toHaveBeenCalledTimes(1)
})

for (const failure of ['display', 'policy'] as const) {
  test(`a failed ${failure} still allows PTY and captured commands without graphics`, async () => {
    const h = guest()
    const display = await h.runtime.display()
    h.runtime.display = async () => {
      if (failure === 'display') throw new Error('Display unavailable')
      return {
        ...display,
        createGraphicsSession() {
          throw new Error('Policy unavailable')
        },
      }
    }
    await h.session.open()
    h.fs.stat = async (path) => ({ kind: path.startsWith('/run') ? 'dir' : 'file' })
    await h.session.openWayland()
    h.finish()
    try {
      expect(await h.session.runForeground('/bin/dash')).toMatchObject({ code: 0 })
      expect((await h.session.runCaptured('/bin/pwd', [])).exit).toMatchObject({ code: 0 })
      expect(h.calls.map((call) => call.options.graphics)).toEqual([undefined, undefined])
    } finally {
      await h.session.close()
    }
  })
}

test('Foreground.run forwards onLeaderExit when requested and omits it otherwise', async () => {
  const stop = new AbortController().signal
  const withPolicy = guest()
  withPolicy.finish()
  await new Foreground().run(
    withPolicy.runtime as unknown as Runtime,
    '/usr/bin/dash',
    ['-i'],
    { cwd: '/home/user', env: { HOME: '/home/user' }, onLeaderExit: LeaderExit.Stop },
    stop,
  )

  const defaultPolicy = guest()
  defaultPolicy.finish()
  await new Foreground().run(
    defaultPolicy.runtime as unknown as Runtime,
    '/usr/bin/ls',
    [],
    { cwd: '/home/user', env: { HOME: '/home/user' } },
    stop,
  )

  expect(withPolicy.calls).toHaveLength(1)
  expect(withPolicy.calls[0]?.options.onLeaderExit).toBe(LeaderExit.Stop)
  expect(defaultPolicy.calls).toHaveLength(1)
  expect('onLeaderExit' in defaultPolicy.calls[0]!.options).toBe(false)
})
