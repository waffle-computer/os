import { expect, test } from 'bun:test'
import { ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import { consolePage, followingPage } from './fixtures/console-page'
import { createStubSession, openFakeTerminal, setFakeTerminalOpener } from './fixtures/desktop'
import { changed, encode, geometry } from './fixtures/terminal-view'
import { FakeEvent } from './wm/fake-dom'

/** Drive the Console at its session boundary. The parser can outlive input permission. */
function mirror() {
  const session = createStubSession(
    { phase: Phase.Following },
    { onClose: () => Object.assign(session, { state: { phase: Phase.Closed } }) },
  )
  const first = Promise.withResolvers<ShellReadiness>()
  const console = { readiness: ShellReadiness.Starting as ShellReadiness, ready: first.promise }
  Object.assign(session, { mirrors: { console, extras: [] } })
  const page = consolePage(session)
  const parser = new AbortController()
  const bytes = encode('first')
  const frame = { ...geometry, generation: 1, isCurrent: true }
  function display() {
    const output = session.output
    if (!output || !('frame' in output)) throw new Error('Missing Console display')
    return output
  }
  return {
    ...page,
    parser,
    async start() {
      page.attach()
      await page.start()
      await display().frame({ ...frame, isCut: true, at: 0, bytes }, parser.signal)
    },
    change(readiness: ShellReadiness) {
      console.readiness = readiness
      session.onChange!(session.state)
      first.resolve(readiness)
    },
    finish() {
      const last = { ...frame, isCut: false, at: bytes.length, bytes: encode('last') } as const
      return display().frame(last, parser.signal)
    },
  }
}

test('Console retires input while a revealed parser finishes its final delivery', async () => {
  await using page = mirror()
  const { primary, parser } = page
  await page.start()
  page.change(ShellReadiness.Ready)
  const field = primary.querySelector('textarea')!
  expect(primary.inert).toBe(false)
  expect(field.ownerDocument.activeElement).toBe(field)

  page.change(ShellReadiness.Ended)
  expect(primary.inert).toBe(true)
  expect(field.dispatchEvent(new FakeEvent('input'))).toBe(false)
  expect(primary.style.visibility).toBe('')
  await page.finish()
  page.change(ShellReadiness.Ended)
  expect(primary.style.visibility).toBe('')

  parser.abort()
  expect(primary.style.visibility).toBe('hidden')
  page.change(ShellReadiness.Ended)
  expect(primary.style.visibility).toBe('hidden')
})

test('ending before the first reveal cannot uncover a Console parser', async () => {
  await using page = mirror()
  await page.start()
  page.change(ShellReadiness.Ended)
  await page.finish()
  expect(page.primary.inert).toBe(true)
  expect(page.primary.style.visibility).toBe('hidden')
})

/** Hold the display acknowledgement after the initial cut has already made the mirror ready. */
function pauseDelivery() {
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  setFakeTerminalOpener(async (mount, port) => {
    const view = await openFakeTerminal(mount, port)
    const apply = view.frame
    view.frame = async (frame, signal) => {
      if (frame.isCut) return apply(frame, signal)
      started.resolve()
      await resume.promise
      await apply(frame, signal)
    }
    return view
  })
  return {
    started: started.promise,
    [Symbol.dispose]() {
      resume.resolve()
      setFakeTerminalOpener()
    },
  }
}

test.each([false, true])(
  'cycling skips an extra during its last delivery (already selected = %s)',
  async (inFront) => {
    await using page = await followingPage()
    using held = pauseDelivery()
    const { primary, primaryGrant, extra, view, session } = page
    page.attach()
    await page.start()
    primaryGrant.push()
    extra.push()
    extra.push(encode('last'))
    await Promise.all([session.console.ready, held.started])
    const next = page.row.findFirst((button) => button.textContent === 'Next terminal')!
    if (inFront) next.click()
    const selected = primary.ownerDocument.activeElement
    extra.end()
    view.grant(primaryGrant)
    expect(session.mirrors?.extras).toHaveLength(1)
    expect(primary.inert).toBe(inFront)
    expect(next.hidden).toBe(!inFront)
    if (inFront) {
      expect(selected?.parentElement?.style.visibility).toBe('')
      expect(selected?.parentElement?.inert).toBe(true)
    }
    next.click()
    expect(primary.inert).toBe(false)
    expect(primary.ownerDocument.activeElement).toBe(primary.querySelector('textarea'))
    expect(next.hidden).toBe(true)
    expect(extra.closes).toBe(0)
  },
)

test('losing the selected extra falls back past a draining primary', async () => {
  await using page = await followingPage()
  using held = pauseDelivery()
  const { view, session, primaryGrant, extra, primary } = page
  const other = view.terminal('other')
  view.publish({ console: primaryGrant.id, extras: [extra.id, other.id] })
  view.grant(primaryGrant, extra, other)
  page.attach()
  await page.start()
  extra.push()
  other.push()
  primaryGrant.push()
  primaryGrant.push(encode('last'))
  await held.started
  const next = page.row.findFirst((button) => button.textContent === 'Next terminal')!
  next.click()
  const previous = primary.ownerDocument.activeElement!
  const draining = changed(session, () => session.console.readiness === ShellReadiness.Ended)
  primaryGrant.end()
  view.grant(extra, other)
  await draining
  // Both directions wrap past the primary while it still holds its last frame.
  const back = { altKey: true, shiftKey: true, key: 'H', code: 'KeyH' }
  previous.dispatchEvent(new FakeEvent('keydown', back))
  previous.dispatchEvent(new FakeEvent('keyup', back))
  const survivor = primary.ownerDocument.activeElement
  expect(survivor).not.toBe(previous)
  next.click()
  expect(primary.ownerDocument.activeElement).toBe(previous)
  const removed = changed(session, () => session.mirrors?.extras.length === 1)
  view.regrant(other)
  await removed
  expect(session.mirrors?.console?.readiness).toBe(ShellReadiness.Ended)
  expect(primary.style.visibility).toBe('hidden')
  expect(primary.ownerDocument.activeElement).toBe(survivor)
  expect(survivor?.tagName).toBe('TEXTAREA')
  expect(survivor?.parentElement?.inert).toBe(false)
  expect(next.hidden).toBe(true)
})
