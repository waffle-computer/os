import { expect, test } from 'bun:test'
import { ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import { consolePage } from './fixtures/console-page'
import { createStubSession } from './fixtures/desktop'
import { encode, geometry } from './fixtures/terminal-view'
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
