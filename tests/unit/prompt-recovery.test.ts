import { expect, mock, spyOn, test } from 'bun:test'
import { ShellReadiness } from '../../src/session/shell-startup'
import { Phase, Remedy } from '../../src/session/state'
import { FieldEvent } from '../../src/terminal/typing'
import type { Prompt } from '../../src/ui/confirm-bar'
import { consoleTarget } from '../../src/ui/console'
import { createShellHost } from '../../src/ui/page-host'
import { mountPrompts, type PromptBuilder, type PromptPresentation } from '../../src/ui/prompt-view'
import { LiveConfirm, offerPresentationRetry, RecoveryBanner } from '../../src/ui/recovery'
import { SessionStart } from '../../src/ui/session-start'
import { defaultPrompt } from '../../src/ui/shared-defaults'
import {
  createStubSession,
  desktopPage,
  openControlledFakeTerminal,
  prepareControlledFakeTerminal,
} from './fixtures/desktop'
import { FakeEvent, type FakeElement } from './wm/fake-dom'

await mock.module('../../src/terminal/terminal', () => ({
  openTerminal: openControlledFakeTerminal,
  prepareTerminal: prepareControlledFakeTerminal,
}))

function promptPage() {
  const page = desktopPage()
  const { roots, slots } = page
  const panic = document.createElement('pre')
  panic.hidden = true
  document.body.append(panic)
  const session = createStubSession({ phase: Phase.Ready, bootId: 1 })
  const writeInput = mock(async (_bytes: Uint8Array) => {})
  Object.assign(session, {
    attached: true,
    console: { readiness: ShellReadiness.Ready, ready: Promise.resolve(ShellReadiness.Ready) },
    writeInput,
  })
  const report = mock((error: unknown) => {
    offerPresentationRetry(panic, error, () => attach(), host.signal, consoleTarget.mode)
  })
  const host = createShellHost({ roots, target: consoleTarget, onPresentationError: report })
  function attach(prompts: PromptPresentation = consoleTarget.defaults.prompts) {
    return host.attach(slots, { ...consoleTarget.defaults, prompts })
  }
  async function start() {
    const open = SessionStart.prototype.open
    using load = spyOn(SessionStart.prototype, 'open')
    load.mockImplementation(function (this: SessionStart) {
      return open.call(this, async () => session)
    })
    await host.start()
  }
  return {
    ...page,
    session,
    writeInput,
    report,
    panic,
    attach,
    start,
    ask: () => session.confirmations!.confirmReset(new AbortController().signal),
    async [Symbol.asyncDispose]() {
      Object.assign(session, { state: { phase: Phase.Closed } })
      await host.shutdown()
    },
  }
}

test('a failed live reset prompt declines the request and offers one retry on the same shell', async () => {
  await using page = promptPage()
  const { roots, slots, session, panic, report } = page
  const failure = new Error('Could not draw the question')
  const dispose = mock(() => {})
  let stale: Prompt | undefined
  let binding!: AbortSignal
  const update = (prompt: Prompt | null) => {
    if (!prompt) return
    stale = prompt
    throw failure
  }
  const first = page.attach(({ bar }, signal) => {
    binding = signal
    bar.attach(() => ({ update, dispose }))
  })
  await page.start()
  const connected = session.onChange
  const field = roots.terminal.querySelector('textarea')!
  const guest = field as unknown as FakeElement
  const answer = page.ask()
  expect(report).not.toHaveBeenCalled()
  expect(await answer).toBe(false)
  expect(report).toHaveBeenCalledTimes(1)
  expect(report).toHaveBeenCalledWith(failure)
  expect(binding.aborted).toBe(true)
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(roots.stage.inert).toBe(true)
  expect(slots.touchKeys.hasAttribute('data-wos-touch')).toBe(false)
  guest.value = 'detached'
  expect(guest.dispatchEvent(new FakeEvent(FieldEvent.Input))).toBe(false)
  expect(page.writeInput).not.toHaveBeenCalled()
  expect(await page.ask()).toBe(false)
  expect(stale?.isCurrent()).toBe(false)
  const retry = panic.querySelector('button')!
  expect(retry.textContent).toBe('Retry console')
  retry.click()
  expect(panic.hidden).toBe(true)
  expect(roots.stage.inert).toBe(false)
  expect(session.onChange).toBe(connected)
  expect(roots.terminal.querySelector('textarea')).toBe(field)
  const fresh = page.ask()
  stale!.actions[1]!.onClick()
  first.dispose()
  expect(page.banner()).toBe(LiveConfirm.Reset)
  page.button()!.click()
  expect(await fresh).toBe(false)
  page.type('resumed')
  expect(page.writeInput).toHaveBeenCalledTimes(1)
  expect(report).toHaveBeenCalledTimes(1)
})

test('a failed recovery paint is replayed on replacement while initial paint failures still throw', async () => {
  await using page = promptPage()
  const { session, report, roots } = page
  const build: PromptBuilder = (slot, lifetime) => ({
    ...defaultPrompt(slot, lifetime),
    update(prompt) {
      if (prompt) throw new Error('Recovery paint failed')
    },
  })
  const broken: PromptPresentation = (ctx, signal) => {
    mountPrompts(ctx.bar, ctx, build, signal)
  }
  page.attach(broken)
  await page.start()
  Object.assign(session, { state: { phase: Phase.Failed, remedy: Remedy.Retry } })
  session.onChange!(session.state)
  await Promise.resolve()
  expect(report).toHaveBeenCalledTimes(1)
  expect(roots.stage.inert).toBe(true)
  expect(() => page.attach(broken)).toThrow('Recovery paint failed')
  expect(roots.stage.inert).toBe(true)
  await Promise.resolve()
  expect(report).toHaveBeenCalledTimes(1)
  page.panic.querySelector('button')!.click()
  expect(page.banner()).toBe(RecoveryBanner.Error)
  using open = spyOn(session, 'open')
  page.button()!.click()
  expect(open).toHaveBeenCalledTimes(1)
})

test('an obsolete prompt that throws after replacing itself cannot retire its successor', async () => {
  await using page = promptPage()
  const child = new AbortController()
  page.attach((context, signal) => {
    const update = (prompt: Prompt | null) => {
      if (!prompt) return
      child.abort()
      consoleTarget.defaults.prompts(context, signal)
      throw new Error('Retired prompt')
    }
    context.bar.attach(() => ({ update, dispose() {} }), child.signal)
  })
  await page.start()
  expect(await page.ask()).toBe(false)
  expect(page.roots.stage.inert).toBe(false)
  const next = page.ask()
  expect(page.banner()).toBe(LiveConfirm.Reset)
  page.button()!.click()
  expect(await next).toBe(false)
  expect(page.report).not.toHaveBeenCalled()
})
