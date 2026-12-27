import { expect, mock, spyOn, test } from 'bun:test'
import { Phase, type State } from '../../src/session/state'
import { defaultParts } from '../../src/ui/defaults'
import { createShellHost } from '../../src/ui/page-host'
import { offerPresentationRetry } from '../../src/ui/recovery'
import { SessionStart } from '../../src/ui/session-start'
import type { DesktopPresentation, ShellUi, ShellUiContext } from '../../src/ui/shell/ui'
import { ShellWm } from '../../src/ui/shell/wm'
import { Terminals } from '../../src/ui/terminals'
import { ShellMode, WindowKind, WmCommandKind } from '../../src/wm'
import {
  createStubSession,
  desktopPage,
  openControlledFakeTerminal,
  prepareControlledFakeTerminal,
} from './fixtures/desktop'

await mock.module('../../src/terminal/terminal', () => ({
  openTerminal: openControlledFakeTerminal,
  prepareTerminal: prepareControlledFakeTerminal,
}))

function presentationFixture() {
  const { roots, slots } = desktopPage()
  const session = createStubSession({ phase: Phase.Closed })
  const focus = mock((_id: string | null, _takeFocus: boolean) => {})
  const close = mock((_id: string) => {})
  const ui: ShellUi = {
    booted: (admit) => admit(),
    following() {},
    shellChanged() {},
    stopped() {},
    status() {},
    newTerminal() {},
    toggleOverview: () => false,
    layerDismissed: () => false,
    focusCleared() {},
    focusChanged: focus,
    closeRequested: close,
    consoleInFront: () => false,
    setPendingClipboard() {},
  }
  const animate = () => false
  let context: ShellUiContext
  let manager: ShellWm
  const presentation: DesktopPresentation = {
    titleBarHeightPx: 36,
    parts(wm, main) {
      expect(main).toBe(roots.main)
      manager = wm
      return { animate }
    },
    mount(ctx) {
      expect(ctx.wm).toBe(manager)
      expect(ctx.stage).toBe(roots.stage)
      context = ctx
      return ui
    },
  }
  function publish(state: State) {
    Object.assign(session, { state })
    session.onChange?.(state)
  }
  return {
    roots,
    slots,
    session,
    presentation,
    animate,
    focus,
    close,
    publish,
    context: () => context,
  }
}

function supplySession({ session }: ReturnType<typeof presentationFixture>) {
  const open = SessionStart.prototype.open
  return spyOn(SessionStart.prototype, 'open').mockImplementation(function (this: SessionStart) {
    return open.call(this, async () => session)
  })
}

test('the desktop shares the page output, the first shell and the active session', async () => {
  const fixture = presentationFixture()
  const { roots, slots, presentation, session, animate, publish } = fixture
  using startup = supplySession(fixture)
  using present = spyOn(ShellWm.prototype, 'present')
  using first = spyOn(Terminals.prototype, 'openFirst').mockResolvedValue(null)
  const host = createShellHost({ roots, mode: ShellMode.Desktop }, { presentation })
  try {
    const view = host.attach(slots, defaultParts)
    await host.start()
    expect(present).toHaveBeenCalledTimes(1)
    expect(present.mock.calls[0]![0].animate).toBe(animate)
    const ctx = fixture.context()
    publish({ phase: Phase.Booting, message: 'Waiting for the disk' })
    expect(slots.status.textContent).toBe('Waiting for the disk')
    expect(ctx.session()).toBeUndefined()
    const ready = { phase: Phase.Ready, bootId: 1 }
    publish(ready)
    publish({ ...ready, synced: true })
    expect(first).toHaveBeenCalledTimes(1)
    expect(ctx.session()).toBe(session)
    ctx.setTerminalAppearance({ palette: { background: '#123456' } })
    expect(roots.stage.style.getPropertyValue('--wos-terminal-background')).toBe('#123456')
    view.dispose()
    expect(ctx.signal.aborted).toBe(true)
    expect(ctx.session()).toBeUndefined()
    ctx.setTerminalAppearance()
    expect(roots.stage.style.getPropertyValue('--wos-terminal-background')).toBe('#123456')
  } finally {
    publish({ phase: Phase.Closed })
    await host.shutdown()
  }
})

test('the presenter handles app focus, focus restoration and close on the existing WM', async () => {
  const fixture = presentationFixture()
  const { roots, slots, presentation, focus, close } = fixture
  using startup = supplySession(fixture)
  const host = createShellHost({ roots, mode: ShellMode.Desktop }, { presentation })
  try {
    host.attach(slots, defaultParts)
    await host.start()
    const ctx = fixture.context()
    const { wm } = ctx
    const id = 'files'
    const mount = document.createElement('div')
    wm.views.registerMount(id, mount)
    wm.engine.run([{ kind: WmCommandKind.AddWindow, id, windowKind: WindowKind.App }])
    expect(host.controller().snapshot().focusedId).toBe(id)
    expect(focus).toHaveBeenLastCalledWith(id, true)
    focus.mockClear()
    ctx.restoreFocus()
    expect(focus).toHaveBeenCalledWith(id, true)
    wm.engine.run([{ kind: WmCommandKind.Close, id }])
    expect(close).toHaveBeenCalledWith(id)
    wm.removeWindow(id, mount)
    expect(focus.mock.calls.at(-1)?.[0]).toBeNull()
  } finally {
    await host.shutdown()
  }
})

test('a failed desktop mount releases its bindings before opening the workspace', async () => {
  const fixture = presentationFixture()
  const { roots, slots, session, presentation } = fixture
  using startup = supplySession(fixture)
  using open = spyOn(session, 'open')
  presentation.mount = () => {
    throw new Error('Could not mount the desktop')
  }
  const host = createShellHost({ roots, mode: ShellMode.Desktop }, { presentation })
  try {
    host.attach(slots, defaultParts)
    await expect(host.start()).rejects.toThrow('Could not mount the desktop')
    expect(host.signal.aborted).toBe(true)
    expect(open).not.toHaveBeenCalled()
    expect(session.onChange).toBeUndefined()
  } finally {
    await host.shutdown()
  }
})

test('a retired desktop retries outside the stage and keeps the live session and client', async () => {
  const fixture = presentationFixture()
  const { roots, slots, presentation, session, publish } = fixture
  using startup = supplySession(fixture)
  using open = spyOn(session, 'open')
  using first = spyOn(Terminals.prototype, 'openFirst').mockResolvedValue(null)
  const panic = document.createElement('pre')
  document.body.append(panic)
  const report = (error: unknown): void =>
    offerPresentationRetry(panic, error, () => host.attach(slots, defaultParts), host.signal)
  const host = createShellHost(
    { roots, mode: ShellMode.Desktop, onPresentationError: report },
    { presentation },
  )
  try {
    host.attach(slots, defaultParts)
    await host.start()
    publish({ phase: Phase.Ready, bootId: 1 })
    const original = fixture.context()
    const { wm } = original
    const mount = document.createElement('div')
    wm.addTerminal({ id: 'terminal-1', title: 'Terminal 1', mount, output: wm.outputs.main.id })
    original.fail(new Error('Frame update failed'))
    await Promise.resolve()
    expect(original.signal.aborted).toBe(true)
    expect(roots.stage.inert).toBe(true)
    expect(panic.hidden).toBe(false)
    expect(panic.textContent).toContain('Frame update failed')
    const retry = panic.querySelector('button')!
    expect(document.activeElement).toBe(retry)
    const create = presentation.mount
    presentation.mount = () => {
      throw new Error('Mount failed again')
    }
    retry.click()
    expect(panic.textContent).toContain('Mount failed again')
    presentation.mount = create
    retry.click()
    expect(roots.stage.inert).toBe(true)
    panic.querySelector('button')!.click()
    expect(panic.hidden).toBe(true)
    expect(roots.stage.inert).toBe(false)
    expect(fixture.context().wm).toBe(wm)
    expect(fixture.context().session()).toBe(session)
    expect(wm.views.mountOf('terminal-1')).toBe(mount)
    expect(first).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(1)
  } finally {
    publish({ phase: Phase.Closed })
    await host.shutdown()
  }
})
