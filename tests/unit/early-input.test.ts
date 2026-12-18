import { expect, test } from 'bun:test'
import { INPUT_CAPACITY } from '../../src/session/terminal-io'
import { EarlyInput } from '../../src/ui/early-input'

const encode = (text: string) => new TextEncoder().encode(text)

/** What a terminal's port takes, chunk by chunk. */
async function delivered(input: EarlyInput): Promise<string[]> {
  const sent: string[] = []
  await input.deliver((bytes) => {
    sent.push(new TextDecoder().decode(bytes))
    return Promise.resolve()
  })
  return sent
}

test('the terminal takes what was typed, in order, and later writes are not kept', async () => {
  const input = new EarlyInput()
  await input.write(encode('echo a'))
  await input.write(encode('\r'))
  expect(await delivered(input)).toEqual(['echo a', '\r'])
  await input.write(encode('late'))
  expect(await delivered(input)).toEqual([])
})

test('Ctrl+C takes back what was typed before it, even when that filled the capacity', async () => {
  const input = new EarlyInput()
  await input.write(new Uint8Array(INPUT_CAPACITY).fill(0x78))
  await input.write(encode('\x03echo after\r'))
  expect(await delivered(input)).toEqual(['\x03echo after\r'])
})

test('a block that does not fit is refused whole, and what fits still goes', async () => {
  const input = new EarlyInput()
  await input.write(encode('echo kept\r'))
  expect(input.write(new Uint8Array(INPUT_CAPACITY))).rejects.toThrow('Input queue full')
  await input.write(encode('echo next\r'))
  expect(await delivered(input)).toEqual(['echo kept\r', 'echo next\r'])
})

test('typing for a terminal that never comes goes nowhere', async () => {
  const input = new EarlyInput()
  await input.write(encode('echo lost\r'))
  input.discard()
  await input.write(encode('echo later\r'))
  expect(await delivered(input)).toEqual([])
})

test('a refusal nothing could show is told when the terminal takes the rest', async () => {
  const input = new EarlyInput()
  await input.write(encode('echo kept\r'))
  input.refused()
  const sent: string[] = []
  // A port settles what it holds only near the prompt. The refusal does not wait for it.
  const delivery = input.deliver((bytes) => {
    sent.push(new TextDecoder().decode(bytes))
    return new Promise(() => {})
  })
  expect(delivery).rejects.toThrow('Input queue full')
  expect(sent).toEqual(['echo kept\r'])
})
