import { afterEach, jest } from 'bun:test'
import { disposeFixtureDisks } from './fixture'

afterEach(async () => {
  jest.useRealTimers()
  await disposeFixtureDisks()
})
