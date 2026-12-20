import { expect, test } from 'bun:test'
import { PYTHON, PYTHON_STDLIB_KEY, type Unit } from '../../src/session/catalog'
import type { Payload } from '../../src/session/download'
import { nextFill } from '../../src/session/provision'

const payload = (name: string): Payload => ({ unit: { name } as Unit, bytes: new Uint8Array() })

test('publishing a payload waits for independent fills to drain', () => {
  const grep = payload('grep')
  const python: Payload = {
    ...payload(PYTHON),
    payloads: [{ key: PYTHON_STDLIB_KEY, sha256: '0'.repeat(64), files: [] }],
  }
  expect(nextFill([python, grep], false)).toBe(grep)
  expect(nextFill([python, grep], true)).toBe(grep)
  expect(nextFill([python], true)).toBe(python)
  expect(nextFill([python], false)).toBeUndefined()
  expect(nextFill([], true)).toBeUndefined()
})
