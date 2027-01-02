import { expect, spyOn, test } from 'bun:test'
import { FailedLoad } from '../../src/session/load'
import type { Session } from '../../src/session/session'
import { connectSession, SessionStart } from '../../src/ui/session-start'
import { fixture } from './fixture'
import { firstDisplay } from './fixtures/terminal-display'
import { desktopBoot } from './fixtures/desktop-boot'
import { follower } from './fixtures/terminal-view'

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

function slowCheck(late: Promise<boolean>) {
  return async () => {
    throw new FailedLoad(new Error('Expired'), Promise.resolve(false), late)
  }
}

test('a late proof turns Retry into one reload', async () => {
  const { start, offers, navigations } = setup()
  const late = Promise.withResolvers<boolean>()
  await start.open(slowCheck(late.promise))
  expect(offers.map(({ reload }) => Boolean(reload))).toEqual([false])
  late.resolve(true)
  await Bun.sleep(0)
  expect(offers.map(({ reload }) => Boolean(reload))).toEqual([false, true])
  expect(offers[1]?.message).toBe('Expired.')
  offers[1]!.reload!()
  expect(navigations).toEqual(['reload'])
})

test('a retry gives up the late proof of the import before it', async () => {
  const { start, opens, offers } = setup()
  const late = Promise.withResolvers<boolean>()
  await start.open(slowCheck(late.promise))
  const { session } = fixture()
  await start.open(async () => session)
  late.resolve(true)
  await Bun.sleep(0)
  expect(opens).toEqual([session])
  expect(offers).toHaveLength(1)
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

test('retiring the page rejects late module delivery and an outstanding reload offer', async () => {
  const { start, opens, offers, navigations } = setup()
  const old = Promise.withResolvers<Session>()
  const pending = start.open(() => old.promise)
  start.dispose()
  old.resolve(fixture().session)
  await pending
  expect(opens).toBeEmpty()
  expect(offers).toBeEmpty()
  await start.open(async () => {
    throw new FailedLoad(new Error('Expired'), Promise.resolve(true))
  })
  start.dispose()
  offers[0]!.reload!()
  expect(navigations).toBeEmpty()
})

const NO_HOOKS = {
  onChange: () => {},
  onSaveError: () => {},
  onOutputError: () => {},
  onBeforeLocalConsole: () => {},
  onPrimaryExited: () => {},
  onShellStarted: () => {},
}

test('a page owns only its own Desktop service and Console explicitly starts without one', () => {
  const { session } = fixture()
  const doc = new EventTarget() as unknown as Document
  const hooks = { ...NO_HOOKS, onStopping: async () => {} }
  const desktop = new AbortController()
  const prepareFirstShell = async () => firstDisplay().display
  connectSession(
    session,
    doc,
    { write() {} },
    { ...hooks, desktop: desktopBoot, prepareFirstShell },
    desktop.signal,
  )
  expect(session.prepareFirstShell).toBe(prepareFirstShell)
  expect(session.desktop).toBe(desktopBoot)
  const replacement = { ...desktopBoot }
  session.desktop = replacement
  desktop.abort()
  expect(session.desktop).toBe(replacement)
  expect(session.prepareFirstShell).toBeUndefined()

  const consolePage = new AbortController()
  connectSession(session, doc, { write() {} }, hooks, consolePage.signal)
  expect(session.desktop).toBeUndefined()
  consolePage.abort()
})

test('checkpointing, terminal drain and teardown belong to one page', async () => {
  const { session } = fixture()
  const doc = Object.assign(new EventTarget(), { hidden: true })
  const page = new AbortController()
  const events: string[] = []
  const checkpoint = session.checkpoint.bind(session)
  session.checkpoint = () => {
    events.push('checkpoint')
    return checkpoint()
  }
  const output = {
    write() {
      events.push('output')
    },
  }
  const hooks = {
    ...NO_HOOKS,
    onStopping: async () => {
      events.push('stop')
      await session.output!.write(new Uint8Array())
    },
  }
  await session.open()
  connectSession(session, doc as unknown as Document, output, hooks, page.signal)
  doc.dispatchEvent(new Event('visibilitychange'))
  await session.onStopping!()
  const replacement = () => {}
  session.onChange = replacement
  page.abort()
  doc.dispatchEvent(new Event('visibilitychange'))
  expect(events).toEqual(['checkpoint', 'stop', 'output'])
  expect(session.onChange).toBe(replacement)
  expect(session.output).toBeUndefined()
  expect(session.onStopping).toBeUndefined()
  expect(session.observeLoad).toBeUndefined()
  expect(session.onBeforeLocalConsole).toBeUndefined()
  await session.close()
})

test('hiding a follower does not request a checkpoint on the other tab’s boot', async () => {
  const { session, presence, opened } = await follower()
  presence.follow()
  await opened
  const doc = Object.assign(new EventTarget(), { hidden: true })
  const page = new AbortController()
  using checkpoint = spyOn(session, 'checkpoint')
  try {
    connectSession(
      session,
      doc as unknown as Document,
      { write() {} },
      { ...NO_HOOKS, onStopping: async () => {} },
      page.signal,
    )
    doc.dispatchEvent(new Event('visibilitychange'))
    expect(checkpoint).not.toHaveBeenCalled()
  } finally {
    page.abort()
    await session.close()
  }
})
