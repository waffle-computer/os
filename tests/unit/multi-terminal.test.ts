import { expect, test } from 'bun:test'
import type { RuntimeTerminal, SpawnCommandOptions } from '@waffle-os/runtime'
import { runLauncher } from '../../src/launcher/launcher'
import { Consent, Phase } from '../../src/session/state'
import { fixture } from './fixture'

function createConcurrentHost() {
  const { runtime, session, events, fs, release } = fixture()
  const running: {
    path: string
    tty: RuntimeTerminal
    resolve: (value: unknown) => void
  }[] = []

  Object.assign(runtime, {
    openTerminal(grid: { cols: number; rows: number }) {
      events.push(`openTerminal ${grid.cols}x${grid.rows}`)
      const stream = new TransformStream<Uint8Array, Uint8Array>()
      const tty: RuntimeTerminal = {
        output: stream.readable,
        resize(cols, rows) {
          events.push(`resize ${cols}x${rows}`)
        },
        write: (bytes) => bytes.length,
        writable: async () => {},
        close() {
          events.push('close-tty')
          void stream.writable.close().catch(() => {})
        },
      }
      return tty
    },
    spawn(path: string, _args: string[], options: SpawnCommandOptions) {
      const done = Promise.withResolvers<unknown>()
      const tty = typeof options.terminal === 'object' ? options.terminal : undefined
      running.push({ path, tty: tty!, resolve: done.resolve })
      return {
        result: done.promise,
        kill() {
          events.push(`kill ${path}`)
          done.resolve({ exit: null, stopRequested: 'kill' })
          return done.promise
        },
      }
    },
  })

  return { session, events, fs, release, running }
}

test('two terminal channels run concurrent PTYs, block takeover until idle, and join on close', async () => {
  const { session, events, release, running } = createConcurrentHost()
  await session.open()

  const ch2 = session.createTerminalChannel()
  session.resize(100, 30)
  ch2.resize(60, 20)

  const job1 = session.runForeground('/bin/app1')
  const job2 = ch2.runForeground('/bin/app2')

  for (let i = 0; i < 40 && running.length < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  expect(running.length).toBe(2)
  expect(session.attached).toBe(true)
  expect(ch2.attached).toBe(true)
  expect(session.activeJobCount).toBe(2)
  expect(session.state.phase).toBe(Phase.Running)

  // Takeover must decline while any job is active.
  expect(await release()).toBe(Consent.Decline)

  // Finish only job2; session stays Running because job1 is still alive.
  running[1]!.resolve({ exit: { kind: 'exited', code: 0, status: 0 } })
  expect(await job2).toMatchObject({ kind: 'exited', code: 0 })
  expect(session.activeJobCount).toBe(1)
  expect(session.state.phase).toBe(Phase.Running)
  expect(await release()).toBe(Consent.Decline)

  // Finish job1; session returns to Ready and takeover succeeds.
  running[0]!.resolve({ exit: { kind: 'exited', code: 0, status: 0 } })
  expect(await job1).toMatchObject({ kind: 'exited', code: 0 })
  expect(session.activeJobCount).toBe(0)
  expect(session.state.phase).toBe(Phase.Ready)
  expect(await release()).toBe(Consent.Release)
  expect(events).toContain('openTerminal 100x30')
  expect(events).toContain('openTerminal 60x20')

  ch2.dispose()
  await session.close()
})

test('close cancels and joins all concurrent terminal jobs before disposal', async () => {
  const { session, events, running } = createConcurrentHost()
  await session.open()
  const ch2 = session.createTerminalChannel()

  const job1 = session.runForeground('/bin/one')
  const job2 = ch2.runForeground('/bin/two')
  for (let i = 0; i < 40 && running.length < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  expect(running.length).toBe(2)

  await session.close()
  expect(await job1).toEqual({ kind: 'cancelled' })
  expect(await job2).toEqual({ kind: 'cancelled' })
  expect(events).toContain('kill /bin/one')
  expect(events).toContain('kill /bin/two')
  expect(events.at(-1)).toBe('dispose')
  ch2.dispose()
})

test('launcher EOF and exit call closeTerminal while poweroff calls session.close', async () => {
  const { session } = fixture()
  await session.open()

  let closedTerminals = 0
  let closedSession = 0
  const origClose = session.close.bind(session)
  session.close = async () => {
    closedSession++
    return origClose()
  }

  const runOne = (answer: { kind: 'end' } | { kind: 'submit'; text: string }) =>
    runLauncher(session, {
      prompt: async () => answer,
      output: () => {},
      reset: async () => {},
      reboot: async () => {},
      closeTerminal: async () => {
        closedTerminals++
      },
    })

  // Ctrl-D (EOF) closes only that terminal when closeTerminal is provided.
  await runOne({ kind: 'end' })
  expect(closedTerminals).toBe(1)
  expect(closedSession).toBe(0)
  expect(session.state.phase).toBe(Phase.Ready)

  // Explicit exit also closes only that terminal.
  await runOne({ kind: 'submit', text: 'exit' })
  expect(closedTerminals).toBe(2)
  expect(closedSession).toBe(0)
  expect(session.state.phase).toBe(Phase.Ready)

  // Explicit poweroff always stays session-wide.
  await runOne({ kind: 'submit', text: 'poweroff' })
  expect(closedTerminals).toBe(2)
  expect(closedSession).toBe(1)
  expect(session.state.phase).toBe(Phase.Closed)
})
