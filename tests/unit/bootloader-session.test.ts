import { expect, mock, test } from 'bun:test'
import { RuntimeFileError, RuntimeFileFailure } from '@waffle-os/runtime'
import { createResetController, ResetStage } from '../../src/bootloader/reset'
import { FailedLoad, type ObserveLoad } from '../../src/session/load'
import { Phase, Remedy } from '../../src/session/state'
import { fixture } from './fixture'
import { flushMicrotasks } from './fixtures/bootloader'

/** A genuine offline reset whose runtime cannot download a file before opening the disk. */
function resetWithMissingFile() {
  const { session, fs, platform, options, boots } = fixture()
  const parent = new AbortController()
  const file = new RuntimeFileError(
    new URL('https://waffle.test/assets/machine-AbCdEf12.js'),
    RuntimeFileFailure.REFUSED,
  )
  fs.ready = () => Promise.reject(file)
  const checks: { signal: AbortSignal; answer: (updated: boolean) => void }[] = []
  const observeLoad: ObserveLoad = (_owner, load) => load()
  observeLoad.file = (error, signal) => {
    expect(error).toBe(file)
    const late = Promise.withResolvers<boolean>()
    checks.push({ signal, answer: late.resolve })
    return new FailedLoad(error, Promise.resolve(false), late.promise)
  }
  const reload = mock(async (): Promise<never> => {
    throw new Error('Navigation refused')
  })
  platform.site.reload = reload
  const stale = mock(() => {})
  const reset = createResetController({
    signal: parent.signal,
    loadSession: async () => session,
    observeLoad,
    onSessionTouched() {},
    onStaleLoad: stale,
    onBoot: async () => {},
    onStateChange() {},
  })
  return {
    reset,
    session,
    checks,
    reload,
    stale,
    options,
    boots,
    parent,
    async [Symbol.asyncDispose]() {
      reset.dispose()
      await session.close()
    },
  }
}

test('late runtime evidence replaces Retry reset and only the current Session can reload', async () => {
  await using h = resetWithMissingFile()
  await h.reset.confirmReset()
  expect(h.reset.getState().stage).toBe(ResetStage.Failed)
  expect(h.session.state.phase).toBe(Phase.Failed)
  expect(h.session.state.remedy).not.toBe(Remedy.Reload)
  expect(h.checks).toHaveLength(1)
  expect(h.checks[0]!.signal.aborted).toBe(false)
  h.checks[0]!.answer(true)
  await flushMicrotasks()
  expect(h.session.state.remedy).toBe(Remedy.Reload)
  const view = h.reset.getState()
  expect(view.stage).toBe(ResetStage.Reload)
  if (view.stage !== ResetStage.Reload) throw new Error('Expected a reload offer')
  expect(view.sessionState).toBe(h.session.state)
  expect(h.stale).not.toHaveBeenCalled()
  expect(h.reload).not.toHaveBeenCalled()
  await h.reset.retryReset()
  expect(h.options).toHaveLength(1)
  expect(h.boots).toBeEmpty()
  await h.reset.reloadUpdate()
  expect(h.reload).toHaveBeenCalledTimes(1)
  expect(h.reset.getState()).toMatchObject({
    stage: ResetStage.Reload,
    detail: 'Navigation refused',
  })
})

test('a retried reset ignores the first runtime check and keeps the second one', async () => {
  await using h = resetWithMissingFile()
  await h.reset.confirmReset()
  await h.reset.retryReset()
  expect(h.checks).toHaveLength(2)
  expect(h.checks[0]!.signal.aborted).toBe(true)
  const current = h.reset.getState()
  h.checks[0]!.answer(true)
  await flushMicrotasks()
  expect(h.reset.getState()).toBe(current)
  expect(current.stage).toBe(ResetStage.Failed)
  h.checks[1]!.answer(true)
  await flushMicrotasks()
  expect(h.reset.getState().stage).toBe(ResetStage.Reload)
  expect(h.reload).not.toHaveBeenCalled()
})

test('a queued reload for an obsolete failure cannot replace the live reset outcome', async () => {
  await using h = resetWithMissingFile()
  await h.reset.retryReset()
  expect(h.options).toBeEmpty()
  await h.reset.confirmReset()
  const failed = h.reset.getState()
  h.session.onChange?.({ ...h.session.state, remedy: Remedy.Reload })
  h.checks[0]!.answer(false)
  await flushMicrotasks()
  expect(h.reset.getState()).toBe(failed)
  await h.reset.confirmReset()
  expect(h.options).toHaveLength(1)
  expect(h.reload).not.toHaveBeenCalled()
})

test.each(['back', 'dispose'])('%s cancels the reset runtime check', async (action) => {
  await using h = resetWithMissingFile()
  await h.reset.confirmReset()
  const failed = h.reset.getState()
  if (action === 'back') h.reset.dispose()
  else h.parent.abort()
  expect(h.checks[0]!.signal.aborted).toBe(true)
  h.checks[0]!.answer(true)
  await flushMicrotasks()
  expect(h.reset.getState()).toBe(failed)
  expect(h.reload).not.toHaveBeenCalled()
  expect(h.stale).not.toHaveBeenCalled()
})
