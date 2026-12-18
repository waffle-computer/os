import { expect, test } from 'bun:test'
import { routeInput } from '../../src/terminal/input'

const bytes = (text: string) => new TextEncoder().encode(text)

function setup(attached: boolean) {
  const calls: string[] = []
  const record = (kind: string) => (sent: Uint8Array) => {
    calls.push(`${kind} ${new TextDecoder().decode(sent)}`)
    return Promise.resolve()
  }
  const route = routeInput({
    attached: () => attached,
    writeInput: record('input'),
    writeReply: record('reply'),
    report: () => calls.push('error'),
  })
  return { calls, route }
}

test("the terminal's answers take their own way to the program", () => {
  const { calls, route } = setup(true)
  route({ bytes: bytes('ls'), origin: 'input' })
  route({ bytes: bytes('\x1b[1;1R'), origin: 'reply' })
  expect(calls).toEqual(['input ls', 'reply \x1b[1;1R'])
})

test('with no shell attached nothing is written', () => {
  const { calls, route } = setup(false)
  route({ bytes: bytes('ls'), origin: 'input' })
  route({ bytes: bytes('\x1b[1;1R'), origin: 'reply' })
  expect(calls).toEqual([])
})
