import { mock, spyOn } from 'bun:test'
import type { Session } from '../../../src/session/session'
import { consoleTarget } from '../../../src/ui/console'
import { createShellHost } from '../../../src/ui/page-host'
import type { PromptPresentation } from '../../../src/ui/prompt-view'
import { SessionStart } from '../../../src/ui/session-start'
import type { ConsoleBuilder } from '../../../src/ui/shell/parts'
import type { FakeElement } from '../wm/fake-dom'
import { desktopPage, openControlledFakeTerminal, prepareControlledFakeTerminal } from './desktop'
import { follower } from './terminal-view'

await mock.module('../../../src/terminal/terminal', () => ({
  openTerminal: openControlledFakeTerminal,
  prepareTerminal: prepareControlledFakeTerminal,
}))

/** Use the page's real stage, bindings and session with the shared fake terminal renderer. */
export function consolePage(session: Session, onPresentationError?: (error: unknown) => void) {
  const page = desktopPage()
  const { roots, slots } = page
  const host = createShellHost({ roots, target: consoleTarget, onPresentationError })
  function attach(
    consoleMode: ConsoleBuilder = consoleTarget.defaults.consoleMode,
    prompts: PromptPresentation = consoleTarget.defaults.prompts,
  ) {
    return host.attach(slots, { ...consoleTarget.defaults, consoleMode, prompts })
  }
  async function start() {
    const open = SessionStart.prototype.open
    using startup = spyOn(SessionStart.prototype, 'open')
    startup.mockImplementation(function (this: SessionStart) {
      return open.call(this, async () => session)
    })
    await host.start()
  }
  return {
    ...page,
    signal: host.signal,
    attach,
    start,
    row: slots.touchKeys as unknown as FakeElement,
    primary: roots.terminal as unknown as FakeElement,
    [Symbol.asyncDispose]: () => host.shutdown(),
  }
}

export async function followingPage() {
  const { view, presence, session, opened } = await follower()
  const primary = view.terminal('primary')
  const extra = view.terminal('extra')
  view.publish({ console: primary.id, extras: [extra.id] })
  view.grant(extra, primary)
  presence.follow()
  await opened
  const page = consolePage(session)
  return { ...page, session, view, primaryGrant: primary, extra }
}
