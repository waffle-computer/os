import { expect, test } from 'bun:test'
import { INPUT_CAPACITY } from '../../src/session/terminal-io'
import { HeldInput } from '../../src/ui/held-input'

const encode = (text: string) => new TextEncoder().encode(text)

/** A terminal that records what it is sent, in call order. */
function terminal() {
  const writes: string[] = []
  const sink = (bytes: Uint8Array) => {
    writes.push(new TextDecoder().decode(bytes))
    return Promise.resolve()
  }
  return { writes, sink }
}

test('the first terminal takes everything typed before it, in order and once', async () => {
  const held = new HeldInput()
  const first = terminal()
  held.hold()
  await held.push(encode('time '))
  // A boot announces its progress many times; holding again keeps what was typed.
  held.hold()
  await held.push(encode('true\r'))
  expect(held.holding).toBe(true)

  // The terminal has it all before `deliver` returns, so the next key cannot overtake it.
  const delivered = held.deliver(first.sink)
  expect(first.writes).toEqual(['time ', 'true\r'])
  expect(held.holding).toBe(false)
  await delivered

  const second = terminal()
  await held.deliver(second.sink)
  expect(second.writes).toEqual([])
})

test('typing dropped with its shell never reaches the next one', async () => {
  const held = new HeldInput()
  held.hold()
  await held.push(encode('rm notes\r'))
  held.drop()
  expect(held.holding).toBe(false)
  // Nothing is on its way, so nothing is kept.
  await held.push(encode('lost'))
  held.hold()
  await held.push(encode('kept'))
  const next = terminal()
  await held.deliver(next.sink)
  expect(next.writes).toEqual(['kept'])
})

test('a paste over the limit is refused whole and leaves earlier typing alone', async () => {
  const held = new HeldInput()
  held.hold()
  await held.push(encode('echo '))
  expect(held.push(new Uint8Array(INPUT_CAPACITY))).rejects.toThrow('Input queue full')
  await held.push(encode('ok\r'))
  const shell = terminal()
  await held.deliver(shell.sink)
  expect(shell.writes).toEqual(['echo ', 'ok\r'])
})

test('a terminal that refuses the typing is reported', () => {
  const held = new HeldInput()
  held.hold()
  void held.push(encode('ls\r'))
  expect(held.deliver(() => Promise.reject(new Error('gone')))).rejects.toThrow('gone')
})
