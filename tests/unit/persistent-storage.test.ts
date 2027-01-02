import { expect, test } from 'bun:test'
import { requestPersistence } from '../../src/session/storage'

test('a storage request can fail without disabling later requests', async () => {
  const refused = () => {
    throw new Error('Storage denied')
  }
  await requestPersistence(undefined)
  await requestPersistence({})
  await requestPersistence({
    get storage(): never {
      return refused()
    },
  })
  await requestPersistence({ storage: { persist: refused } })
  await requestPersistence({ storage: { persist: async () => refused() } })
  let calls = 0
  const storage = { persist: async () => ++calls > 1 }
  await requestPersistence({ storage })
  await requestPersistence({ storage })
  expect(calls).toBe(2)
})
