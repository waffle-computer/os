import { shareTerminal } from '@waffle-os/runtime/workspaces'
import { expect, test } from 'bun:test'
import type { BootedTerminal } from '@waffle-os/runtime'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import { INPUT_CAPACITY, TerminalIo } from '../../src/session/terminal-io'
import { localDisplay, TEXT_FORMAT } from './fixtures/terminal-display'

test('TerminalIo handles partial writes, backpressure, bounded 1 MiB paste limit, resize, and closeAndDrain', async () => {
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  const writer = stream.writable.getWriter()
  const written: number[] = []
  const resizes: { cols: number; rows: number }[] = []
  let allowWrite = false
  let blocked = Promise.withResolvers<() => void>()
  let drained = false

  const tty: BootedTerminal = {
    ready: Promise.resolve({ slavePath: '/dev/pts/0', generation: 1 }),
    output: stream.readable,
    resize(cols, rows) {
      resizes.push({ cols, rows })
    },
    write(bytes) {
      if (!allowWrite) return 0
      const count = Math.min(2, bytes.byteLength)
      written.push(...bytes.subarray(0, count))
      allowWrite = false
      return count
    },
    writable() {
      const credit = Promise.withResolvers<void>()
      blocked.resolve(() => {
        allowWrite = true
        credit.resolve()
      })
      return credit.promise
    },
    close() {
      void writer.close().catch(() => {})
    },
    async closeAndDrain() {
      drained = true
      await writer.write(new TextEncoder().encode('final-drain'))
      await writer.close()
    },
  }

  const io = new TerminalIo({ cols: 100, rows: 32 })
  const out: string[] = []
  io.output = localDisplay((bytes) => {
    out.push(new TextDecoder().decode(bytes))
  })
  io.attach(shareTerminal(tty, { checkpoint: io.checkpoint(TEXT_FORMAT) }).local)
  expect(io.attached).toBe(true)
  expect(resizes).toEqual([{ cols: 100, rows: 32 }])

  io.resize(120, 40)
  io.resize(0, 40) // invalid ignored
  expect(io.geometry).toEqual({ cols: 120, rows: 40 })
  expect(resizes).toEqual([
    { cols: 100, rows: 32 },
    { cols: 120, rows: 40 },
  ])

  await writer.write(new TextEncoder().encode(LINE_EDITOR_READS))
  expect(await io.ready).toBe(ShellReadiness.Ready)
  const sendPromise = io.send(new Uint8Array([1, 2, 3, 4]))
  await expect(io.send(new Uint8Array(INPUT_CAPACITY))).rejects.toThrow('Input queue full')

  // Unblock partial writes two bytes at a time.
  const first = await blocked.promise
  blocked = Promise.withResolvers<() => void>()
  first()
  const second = await blocked.promise
  expect(written).toEqual([1, 2])
  second()
  await sendPromise
  expect(written).toEqual([1, 2, 3, 4])

  await io.closeAndDrain()
  expect(drained).toBe(true)
  expect(io.attached).toBe(false)
  expect(out.join('')).toBe(`${LINE_EDITOR_READS}final-drain`)
})

test('TerminalIo closes itself and drops future input when the output sink rejects', async () => {
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  const writer = stream.writable.getWriter()
  let closed = false
  let wakeWritable: (() => void) | undefined

  const tty: BootedTerminal = {
    ready: Promise.resolve({ slavePath: '/dev/pts/1', generation: 2 }),
    output: stream.readable,
    resize() {},
    write() {
      return 0
    },
    writable() {
      return new Promise<void>((resolve) => {
        wakeWritable = resolve
      })
    },
    close() {
      closed = true
      wakeWritable?.()
      void writer.close().catch(() => {})
    },
    async closeAndDrain() {
      tty.close()
    },
  }

  const io = new TerminalIo()
  const errors: unknown[] = []
  const failed = Promise.withResolvers<void>()
  io.onError = (error) => {
    errors.push(error)
    failed.resolve()
  }
  io.output = localDisplay(async (bytes) => {
    if (new TextDecoder().decode(bytes) === 'trigger') throw new Error('sink exploded')
  })
  io.attach(shareTerminal(tty, { checkpoint: io.checkpoint(TEXT_FORMAT) }).local)
  await writer.write(new TextEncoder().encode(LINE_EDITOR_READS))
  expect(await io.ready).toBe(ShellReadiness.Ready)
  const inFlightSend = io.send(new Uint8Array([65, 66]))
  await writer.write(new TextEncoder().encode('trigger'))

  await failed.promise
  expect(errors).toHaveLength(1)
  expect(String(errors[0])).toContain('sink exploded')
  expect(io.attached).toBe(false)
  await inFlightSend
  expect(closed).toBe(true)
  // Subsequent writes must resolve immediately instead of hanging behind a dead reader.
  await io.send(new Uint8Array([67, 68]))
})
