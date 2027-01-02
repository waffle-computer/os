import { expect, mock, spyOn, test } from 'bun:test'
import { ShellReadiness } from '../../src/session/shell-startup'
import { Phase, Remedy } from '../../src/session/state'
import { ShellMode } from '../../src/shell-mode'
import { FieldEvent } from '../../src/terminal/typing'
import type { Prompt } from '../../src/ui/confirm-bar'
import { mountPrompts, type PromptBuilder, type PromptPresentation } from '../../src/ui/prompt-view'
import { LiveConfirm, offerPresentationRetry, RecoveryBanner } from '../../src/ui/recovery'
import { defaultPrompt, defaultPrompts } from '../../src/ui/shared-defaults'
import { consolePage } from './fixtures/console-page'
import { createStubSession } from './fixtures/desktop'
import { FakeEvent, type FakeElement } from './wm/fake-dom'

function promptPage() {
  const session = createStubSession(
    { phase: Phase.Ready, bootId: 1 },
    {
      onClose: () => Object.assign(session, { state: { phase: Phase.Closed } }),
    },
  )
  const writeInput = mock(async (_bytes: Uint8Array) => {})
  Object.assign(session, {
    attached: true,
    console: { readiness: ShellReadiness.Ready, ready: Promise.resolve(ShellReadiness.Ready) },
    writeInput,
  })
  const report = mock((error: unknown) => {
    offerPresentationRetry(panic, error, () => page.attach(), page.signal, ShellMode.Console)
  })
  const page = consolePage(session, report)
  const panic = document.createElement('pre')
  panic.hidden = true
  document.body.append(panic)
  return {
    ...page,
    session,
    writeInput,
    report,
    panic,
    attach: (prompts: PromptPresentation) => page.attach(undefined, prompts),
    ask: () => session.confirmations!.confirmReset(new AbortController().signal),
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

const BOOT_FAILURE = 'Workspace unavailable'
const paintError = new Error('Recovery paint failed')

function failBoot({ session }: ReturnType<typeof promptPage>) {
  const state = { phase: Phase.Failed, remedy: Remedy.Retry, message: BOOT_FAILURE }
  Object.assign(session, { state })
  session.onChange!(state)
}

const brokenPrompt: PromptBuilder = (slot, lifetime) => ({
  ...defaultPrompt(slot, lifetime),
  update(prompt) {
    if (prompt) throw paintError
  },
})

const brokenBanner: PromptPresentation = (ctx, signal) => {
  mountPrompts(ctx.bar, ctx, brokenPrompt, signal)
}

const brokenStatus: PromptPresentation = (ctx, signal) => {
  defaultPrompts(ctx, signal)
  ctx.status.subscribe(({ text }) => {
    if (text === BOOT_FAILURE) throw paintError
  }, signal)
}

for (const [part, broken] of [
  ['banner', brokenBanner],
  ['status', brokenStatus],
] as const) {
  test(`a failed ${part} update preserves Retry and still throws on initial delivery`, async () => {
    await using page = promptPage()
    const { session, report, roots } = page
    page.attach(broken)
    await page.start()
    failBoot(page)
    expect(roots.stage.inert).toBe(true)
    expect(report).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith(paintError)
    expect(() => page.attach(broken)).toThrow(paintError)
    expect(roots.stage.inert).toBe(true)
    await Promise.resolve()
    expect(report).toHaveBeenCalledTimes(1)
    page.panic.querySelector('button')!.click()
    expect(page.status.textContent).toBe(BOOT_FAILURE)
    expect(page.banner()).toBe(RecoveryBanner.Error)
    expect(page.button()?.textContent).toBe('Retry')
    using open = spyOn(session, 'open')
    page.button()!.click()
    expect(open).toHaveBeenCalledTimes(1)
  })
}

test('a retired status listener cannot fail its replacement or outlive the shell attachment', async () => {
  await using page = promptPage()
  const child = new AbortController()
  const longLived = new AbortController()
  const seen: string[] = []
  const presentation = page.attach((ctx, signal) => {
    defaultPrompts(ctx, signal)
    ctx.status.subscribe((value) => {
      if (value.text !== BOOT_FAILURE) return
      child.abort()
      ctx.status.subscribe(({ text }) => seen.push(text), longLived.signal)
      throw new Error('Retired status')
    }, child.signal)
  })
  await page.start()
  failBoot(page)
  expect(seen).toEqual([BOOT_FAILURE])
  expect(page.banner()).toBe(RecoveryBanner.Error)
  expect(page.roots.stage.inert).toBe(false)
  presentation.dispose()
  page.attach(defaultPrompts)
  page.button()!.click()
  expect(page.status.textContent).toBe('Booting')
  expect(seen).toEqual([BOOT_FAILURE])
  await Promise.resolve()
  expect(page.report).not.toHaveBeenCalled()
  longLived.abort()
})

test('an obsolete prompt that throws after replacing itself cannot retire its successor', async () => {
  await using page = promptPage()
  const child = new AbortController()
  page.attach((context, signal) => {
    const update = (prompt: Prompt | null) => {
      if (!prompt) return
      child.abort()
      defaultPrompts(context, signal)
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
