import { expect, test } from 'bun:test'
import { FailedLoad } from '../../src/session/load'
import type { Session } from '../../src/session/session'
import { SessionStart } from '../../src/ui/session-start'
import { fixture } from './fixture'

function setup() {
  const opens: Session[] = []
  const offers: { message: string; reload?: () => void }[] = []
  const navigations: string[] = []
  const start = new SessionStart(
    (session) => opens.push(session),
    (message, reload) => offers.push({ message, reload }),
    () => {
      navigations.push('reload')
      throw new Error('Refused')
    },
  )
  return { start, opens, offers, navigations }
}

test('an obsolete success cannot open a second session', async () => {
  const { start, opens, offers } = setup()
  const old = Promise.withResolvers<Session>()
  const pending = start.open(() => old.promise)
  const { session } = fixture()
  await start.open(async () => session)
  old.resolve(session)
  await pending
  expect(opens).toEqual([session])
  expect(offers).toBeEmpty()
})

test('a pending probe cannot replace a newer context failure', async () => {
  const { start, opens, offers } = setup()
  const checking = Promise.withResolvers<boolean>()
  const pending = start.open(async () => {
    throw new FailedLoad(new Error('Expired'), checking.promise)
  })
  await start.open(async () => {
    throw new Error('Not isolated')
  })
  checking.resolve(true)
  await pending
  expect(opens).toBeEmpty()
  expect(offers).toHaveLength(1)
  expect(offers[0]?.message).toContain('Not isolated')
  expect(offers[0]?.reload).toBeUndefined()
})

test('a refused pre-session reload supplies a fresh explicit action and invalidates the old one', async () => {
  const { start, offers, navigations } = setup()
  await start.open(async () => {
    throw new FailedLoad(new TypeError('Expired'), Promise.resolve(true))
  })
  const initial = offers[0]!
  expect(initial.message).not.toContain('HTTPS')
  initial.reload!()
  initial.reload!()
  expect(navigations).toEqual(['reload'])
  expect(offers[1]?.message).toContain('Refused')
  offers[1]!.reload!()
  expect(navigations).toEqual(['reload', 'reload'])
})
