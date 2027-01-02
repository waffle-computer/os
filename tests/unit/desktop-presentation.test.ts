import { expect, mock, onTestFinished, spyOn, test } from 'bun:test'
import { FailedLoad } from '../../src/session/load'
import { TerminalIo } from '../../src/session/terminal-io'
import { Phase, Wait, type State } from '../../src/session/state'
import {
  desktopSnapshot,
  desktopTarget,
  exportClipboard,
  openNewTerminal,
  setLayoutMode,
} from '../../src/ui/desktop'
import { createShellHost } from '../../src/ui/page-host'
import { NOTICE, offerPresentationRetry, RecoveryBanner } from '../../src/ui/recovery'
import { SessionStart } from '../../src/ui/session-start'
import type { DesktopPresentation, ShellUi, ShellUiContext } from '../../src/ui/shell/ui'
import { ShellWm } from '../../src/ui/shell/wm'
import { PowerMode } from '../../src/ui/stage'
import { Terminals } from '../../src/ui/terminals'
import { CardLook, LayerKind, LayoutMode, WindowKind, WmCommandKind } from '../../src/wm'
import { createTestCompositorChannels } from './compositor/multi-output-helpers'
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

test('replacing a test desktop restores the original host globals when the test ends', () => {
  const keys = ['document', 'window', 'location', 'ResizeObserver']
  const snapshot = () => keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  const original = snapshot()
  const first = desktopPage()
  const second = desktopPage()
  expect(document).not.toBe(first.roots.main.ownerDocument)
  expect(document).toBe(second.roots.main.ownerDocument)
  onTestFinished(() => expect(snapshot()).toEqual(original))
})

function presentationFixture() {
  const { roots, slots, banner, button } = desktopPage()
  const session = createStubSession({ phase: Phase.Closed })
  const { wayland, closeChannels } = createTestCompositorChannels()
  const compositor = spyOn(session, 'openWayland').mockResolvedValue(wayland)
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
    focusChanged: focus,
    closeRequested: close,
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
  const open = SessionStart.prototype.open
  const startup = spyOn(SessionStart.prototype, 'open').mockImplementation(function (
    this: SessionStart,
  ) {
    return open.call(this, async () => session)
  })
  return {
    [Symbol.dispose]() {
      startup.mockRestore()
      compositor.mockRestore()
      closeChannels()
    },
    banner,
    button,
    ui,
    compositor,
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

test('the desktop shares the page output, the first shell and the active session', async () => {
  using fixture = presentationFixture()
  const { roots, slots, presentation, session, animate, publish } = fixture
  using present = spyOn(ShellWm.prototype, 'present')
  using first = spyOn(Terminals.prototype, 'openFirst').mockResolvedValue(null)
  const target = desktopTarget(presentation)
  const host = createShellHost({ roots, target })
  try {
    const view = host.attach(slots, target.defaults)
    expect(fixture.context().signal.aborted).toBe(false)
    expect(session.desktop).toBeUndefined()
    await host.start()
    expect(session.desktop).toBe(target.desktop)
    expect(present).toHaveBeenCalledTimes(1)
    expect(present.mock.calls[0]![0].animate).toBe(animate)
    const ctx = fixture.context()
    publish({ phase: Phase.Booting, message: 'Waiting for the disk' })
    expect(slots.status.textContent).toBe('Waiting for the disk')
    expect(slots.status.hasAttribute('data-booting')).toBe(true)
    expect(ctx.session()).toBeUndefined()
    const ready = { phase: Phase.Ready, bootId: 1 }
    publish(ready)
    publish({ ...ready, synced: true })
    expect(slots.status.hasAttribute('data-booting')).toBe(false)
    expect(first).toHaveBeenCalledTimes(1)
    expect(fixture.compositor).toHaveBeenCalledTimes(1)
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

test('an attachment replays local progress but never a wait, follower or cancelled boot as loading', async () => {
  using fixture = presentationFixture()
  const { roots, slots, presentation, session, publish, ui, banner } = fixture
  const target = desktopTarget(presentation)
  const host = createShellHost({ roots, target })
  using status = spyOn(ui, 'status')
  const message = 'Opening workspace'
  try {
    const view = host.attach(slots, target.defaults)
    const starting = host.start()
    expect(status).toHaveBeenLastCalledWith('Opening terminal…', true)
    await starting
    view.dispose()
    status.mockClear()
    publish({ phase: Phase.Booting, message })
    expect(status).not.toHaveBeenCalled()
    const replacement = host.attach(slots, target.defaults)
    expect(status.mock.calls).toEqual([[message, true]])
    publish({ phase: Phase.Booting, message, wait: Wait.PreviousOwner })
    expect(status).toHaveBeenLastCalledWith(message, false)
    expect(banner()).toBe(RecoveryBanner.Waiting)
    publish({ phase: Phase.Following, message })
    expect(banner()).toBe(RecoveryBanner.Following)
    publish({ phase: Phase.Booting, message })
    expect(status).toHaveBeenLastCalledWith(message, true)
    replacement.dispose()
    publish({ phase: Phase.Booting, closing: true })
    host.attach(slots, target.defaults)
    expect(status).toHaveBeenLastCalledWith('', false)
    expect(slots.status.hasAttribute('data-booting')).toBe(false)
    publish({ phase: Phase.Booting, message })
    await session.onStopping!()
    expect(status).toHaveBeenLastCalledWith('', false)
  } finally {
    publish({ phase: Phase.Closed })
    await host.shutdown()
  }
})

test('a covered log keeps the notice and the bar shows it across reattachment', async () => {
  using fixture = presentationFixture()
  const { roots, slots, presentation, session, ui, banner, button } = fixture
  const target = desktopTarget(presentation)
  const host = createShellHost({ roots, target })
  using status = spyOn(ui, 'status')
  try {
    const view = host.attach(slots, target.defaults)
    await host.start()
    session.onSaveError!('Visible log')
    expect(host.visibleLines()).toContain('Visible log')
    expect(banner()).toBeUndefined()
    Object.assign(ui, { coversSystemLog: true })
    session.onSaveError!('Disk full')
    expect(host.visibleLines()).toContain('Disk full')
    expect(banner()).toBe(NOTICE)
    expect(status).toHaveBeenLastCalledWith('Booting', false)
    view.dispose()
    status.mockClear()
    host.attach(slots, target.defaults)
    expect(status.mock.calls).toEqual([['Booting', false]])
    expect(banner()).toBe(NOTICE)
    button()!.click()
    expect(banner()).toBeUndefined()
    expect(slots.status.hasAttribute('data-booting')).toBe(false)
  } finally {
    await host.shutdown()
  }
})

function retryHost({ roots, slots, presentation }: ReturnType<typeof presentationFixture>) {
  const panic = document.createElement('pre')
  document.body.append(panic)
  const report = (error: unknown): void =>
    offerPresentationRetry(panic, error, () => host.attach(slots, target.defaults), host.signal)
  const target = desktopTarget(presentation)
  const host = createShellHost({ roots, target, onPresentationError: report })
  return { host, panic, target }
}

test('a failed progress update retires only the presenter and Retry replays the current failure', async () => {
  using fixture = presentationFixture()
  const { slots, session, publish, ui, banner, button } = fixture
  using open = spyOn(session, 'open')
  using status = spyOn(ui, 'status')
  const { host, panic, target } = retryHost(fixture)
  try {
    host.attach(slots, target.defaults)
    await host.start()
    const original = fixture.context()
    status.mockImplementationOnce(() => {
      throw new Error('Loading view failed')
    })
    publish({ phase: Phase.Booting, message: 'Opening workspace' })
    expect(original.signal.aborted).toBe(true)
    publish({ phase: Phase.Failed, message: 'Storage unavailable' })
    await Promise.resolve()
    expect(panic.textContent).toContain('Loading view failed')
    panic.querySelector('button')!.click()
    expect(status).toHaveBeenLastCalledWith('Storage unavailable', false)
    expect(banner()).toBe(RecoveryBanner.Error)
    expect(open).toHaveBeenCalledTimes(1)
    button()!.click()
    expect(open).toHaveBeenCalledTimes(2)
    expect(status).toHaveBeenLastCalledWith('Booting', true)
  } finally {
    publish({ phase: Phase.Closed })
    await host.shutdown()
  }
})

test('the presenter handles app focus, focus restoration and close on the existing WM', async () => {
  using fixture = presentationFixture()
  const { roots, slots, presentation, focus, close } = fixture
  const target = desktopTarget(presentation)
  const host = createShellHost({ roots, target })
  try {
    host.attach(slots, target.defaults)
    await host.start()
    const ctx = fixture.context()
    const { wm } = ctx
    const id = 'files'
    const mount = document.createElement('div')
    wm.views.registerMount(id, mount)
    wm.engine.run([{ kind: WmCommandKind.AddWindow, id, windowKind: WindowKind.App }])
    expect(desktopSnapshot()?.focusedId).toBe(id)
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
  using fixture = presentationFixture()
  const { roots, slots, session, presentation } = fixture
  using open = spyOn(session, 'open')
  const mount = presentation.mount
  presentation.mount = () => {
    throw new Error('Could not mount the desktop')
  }
  const target = desktopTarget(presentation)
  const host = createShellHost({ roots, target })
  try {
    expect(() => host.attach(slots, target.defaults)).toThrow('Could not mount the desktop')
    expect(roots.stage.inert).toBe(true)
    expect(slots.touchKeys.children).toHaveLength(0)
    expect(open).not.toHaveBeenCalled()
    expect(session.onChange).toBeUndefined()
    presentation.mount = mount
    host.attach(slots, target.defaults)
    expect(roots.stage.inert).toBe(false)
    expect(fixture.context().active()).toBe(true)
  } finally {
    await host.shutdown()
  }
})

test('a retired desktop retries outside the stage and keeps the live session and client', async () => {
  using fixture = presentationFixture()
  const { roots, slots, presentation, session, publish } = fixture
  using open = spyOn(session, 'open')
  using first = spyOn(Terminals.prototype, 'openFirst').mockResolvedValue(null)
  const { host, panic, target } = retryHost(fixture)
  try {
    host.attach(slots, target.defaults)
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

test('the desktop controller survives detachment and only its own shutdown can release it', async () => {
  using fixture = presentationFixture()
  const { presentation, roots, slots } = fixture
  const target = desktopTarget(presentation, { cardLook: CardLook.Overlap })
  const original = createShellHost({ roots, target })
  try {
    const view = original.attach(slots, target.defaults)
    expect(fixture.context().wm.views.cardLook).toBe(CardLook.Overlap)
    setLayoutMode(LayoutMode.Tiling)
    view.dispose()
    expect(desktopSnapshot()?.layout).toBe(LayoutMode.Tiling)
    const replacement = desktopPage()
    const current = createShellHost({ roots: replacement.roots, target: desktopTarget() })
    try {
      setLayoutMode(LayoutMode.Scrolling)
      await original.shutdown()
      expect(desktopSnapshot()?.layout).toBe(LayoutMode.Scrolling)
    } finally {
      await current.shutdown()
    }
    expect(desktopSnapshot()).toBeUndefined()
    expect(await openNewTerminal()).toBeNull()
    expect(await exportClipboard()).toEqual({ ok: false, error: 'Desktop unavailable' })
  } finally {
    await original.shutdown()
  }
})

test('a compositor failure reaches recovery and an earlier boot cannot offer an update', async () => {
  using fixture = presentationFixture()
  const { roots, slots, publish, compositor, presentation, banner, button } = fixture
  const target = desktopTarget(presentation)
  const host = createShellHost({ roots, target })
  const proof = Promise.withResolvers<boolean>()
  const failed = new FailedLoad(
    new Error('Old desktop file'),
    Promise.resolve(false),
    proof.promise,
  )
  compositor.mockRejectedValueOnce(failed).mockRejectedValueOnce(new Error('Display failed'))
  try {
    host.attach(slots, target.defaults)
    await host.start()
    publish({ phase: Phase.Ready, bootId: 1 })
    await Promise.resolve()
    publish({ phase: Phase.Closed })
    publish({ phase: Phase.Booting })
    publish({ phase: Phase.Ready, bootId: 2 })
    proof.resolve(true)
    await proof.promise
    expect(compositor).toHaveBeenCalledTimes(2)
    expect(banner()).toBe(NOTICE)
    expect(host.visibleLines()).toContain('Display failed')
    button()!.click()
    expect(banner()).toBeUndefined()
  } finally {
    proof.resolve(false)
    publish({ phase: Phase.Closed })
    await host.shutdown()
  }
})

test('a boot admits one first window even without a presenter or when its handoff is repeated', async () => {
  using fixture = presentationFixture()
  const { roots, slots, presentation, publish, ui } = fixture
  const target = desktopTarget(presentation)
  const host = createShellHost({ roots, target })
  using first = spyOn(Terminals.prototype, 'openFirst').mockResolvedValue(null)
  const handoff = mock((admit: () => void) => {
    admit()
    admit()
  })
  ui.booted = handoff
  try {
    await host.start()
    publish({ phase: Phase.Ready, bootId: 1 })
    expect(first).toHaveBeenCalledTimes(1)
    expect(handoff).not.toHaveBeenCalled()
    host.attach(slots, target.defaults)
    expect(first).toHaveBeenCalledTimes(1)
    publish({ phase: Phase.Closed })
    publish({ phase: Phase.Booting })
    publish({ phase: Phase.Ready, bootId: 2 })
    expect(handoff).toHaveBeenCalledTimes(1)
    expect(first).toHaveBeenCalledTimes(2)
  } finally {
    publish({ phase: Phase.Closed })
    await host.shutdown()
  }
})

test('Desktop asks before closing Wayland clients and Escape leaves the guest running', async () => {
  using fixture = presentationFixture()
  const { roots, slots, presentation, publish, session } = fixture
  const target = desktopTarget(presentation)
  const host = createShellHost({ roots, target })
  using power = spyOn(session, 'requestPowerAction')
  try {
    host.attach(slots, target.defaults)
    await host.start()
    publish({ phase: Phase.Ready, bootId: 1 })
    const ctx = fixture.context()
    const { wm } = ctx
    const id = 'guest'
    const mount = document.createElement('div')
    wm.views.registerMount(id, mount)
    wm.engine.run([{ kind: WmCommandKind.AddWindow, id, windowKind: WindowKind.Wayland }])
    ctx.power(PowerMode.Reboot, true)
    expect(wm.engine.layers.at(-1)?.kind).toBe(LayerKind.Confirm)
    expect(ctx.bar.visible).toBe(true)
    wm.engine.run([{ kind: WmCommandKind.LayerEscape }])
    await Promise.resolve()
    expect(ctx.bar.visible).toBe(false)
    expect(power).not.toHaveBeenCalled()
    wm.removeWindow(id, mount)
    ctx.power(PowerMode.Reboot, true)
    expect(power).toHaveBeenCalledTimes(1)
    expect(power.mock.calls[0]![0]).toBe(PowerMode.Reboot)
  } finally {
    publish({ phase: Phase.Closed })
    await host.shutdown()
  }
})

test('a follower promoted before its first grant keeps the prepared renderer for local use', async () => {
  using fixture = presentationFixture()
  const { roots, slots, publish } = fixture
  const target = desktopTarget()
  const host = createShellHost({ roots, target })
  try {
    host.attach(slots, target.defaults)
    await host.start()
    const prepared = document.getElementsByClassName('wos-terminal-mount')[0]!
    expect(prepared.isConnected).toBe(true)
    publish({ phase: Phase.Following })
    expect(prepared.isConnected).toBe(true)
    publish({ phase: Phase.Booting })
    expect(prepared.isConnected).toBe(true)
    publish({ phase: Phase.Failed, message: 'Boot failed' })
    expect(prepared.isConnected).toBe(false)
  } finally {
    publish({ phase: Phase.Closed })
    await host.shutdown()
  }
})

test('a presenter throwing before admission still starts exactly one shell and offers Retry', async () => {
  using fixture = presentationFixture()
  const { slots, publish, ui } = fixture
  const { host, panic, target } = retryHost(fixture)
  using first = spyOn(Terminals.prototype, 'openFirst').mockResolvedValue(null)
  ui.booted = () => {
    throw new Error('Desktop handoff failed')
  }
  try {
    host.attach(slots, target.defaults)
    await host.start()
    publish({ phase: Phase.Ready, bootId: 1 })
    await Promise.resolve()
    expect(first).toHaveBeenCalledTimes(1)
    expect(panic.textContent).toContain('Desktop handoff failed')
    panic.querySelector('button')!.click()
    publish({ phase: Phase.Ready, bootId: 1 })
    expect(first).toHaveBeenCalledTimes(1)
  } finally {
    publish({ phase: Phase.Closed })
    await host.shutdown()
  }
})

test('a presenter that admits and then throws cannot open a second shell on Retry', async () => {
  using fixture = presentationFixture()
  const { slots, publish, ui, session } = fixture
  const { host, panic, target } = retryHost(fixture)
  using first = spyOn(Terminals.prototype, 'openFirst').mockResolvedValue(null)
  ui.booted = (admit) => {
    admit()
    throw new Error('Failed after admission')
  }
  try {
    host.attach(slots, target.defaults)
    await host.start()
    const original = fixture.context()
    publish({ phase: Phase.Ready, bootId: 1 })
    expect(original.signal.aborted).toBe(true)
    await Promise.resolve()
    expect(panic.textContent).toContain('Failed after admission')
    panic.querySelector('button')!.click()
    expect(fixture.context().session()).toBe(session)
    expect(first).toHaveBeenCalledTimes(1)
  } finally {
    publish({ phase: Phase.Closed })
    await host.shutdown()
  }
})

test.each(['stopped', 'setPendingClipboard'] as const)(
  'session recovery and Retry survive a %s exception during teardown',
  async (callback) => {
    using fixture = presentationFixture()
    const { slots, publish, ui, banner, button, session } = fixture
    const { host, panic, target } = retryHost(fixture)
    using open = spyOn(session, 'open')
    using update = spyOn(ui, callback).mockImplementationOnce(() => {
      throw new Error('Could not hide controls')
    })
    try {
      host.attach(slots, target.defaults)
      await host.start()
      publish({ phase: Phase.Failed, message: 'Disk unavailable' })
      expect(update).toHaveBeenCalledTimes(1)
      expect(fixture.context().signal.aborted).toBe(true)
      await Promise.resolve()
      expect(panic.textContent).toContain('Could not hide controls')
      panic.querySelector('button')!.click()
      expect(slots.status.textContent).toBe('Disk unavailable')
      expect(banner()).toBe(RecoveryBanner.Error)
      expect(open).toHaveBeenCalledTimes(1)
      button()!.click()
      expect(open).toHaveBeenCalledTimes(2)
      expect(slots.status.textContent).toBe('Booting')
    } finally {
      publish({ phase: Phase.Closed })
      await host.shutdown()
    }
  },
)

test.each([Phase.Ready, Phase.Failed])(
  'an outgoing presenter that replaces itself during %s cannot retire its successor',
  async (phase) => {
    using fixture = presentationFixture()
    const { slots, publish, ui, session, banner } = fixture
    const { host, panic, target } = retryHost(fixture)
    using first = spyOn(Terminals.prototype, 'openFirst').mockResolvedValue(null)
    try {
      const view = host.attach(slots, target.defaults)
      await host.start()
      const original = fixture.context()
      const replace = () => {
        view.dispose()
        host.attach(slots, target.defaults)
        throw new Error('Retired presenter failed')
      }
      using update = spyOn(ui, phase === Phase.Ready ? 'booted' : 'stopped')
      update.mockImplementationOnce(replace)
      publish(phase === Phase.Ready ? { phase, bootId: 1 } : { phase, message: 'Disk unavailable' })
      await Promise.resolve()
      expect(original.signal.aborted).toBe(true)
      expect(fixture.context().active()).toBe(true)
      expect(panic.querySelector('button')).toBeNull()
      expect(first).toHaveBeenCalledTimes(phase === Phase.Ready ? 1 : 0)
      if (phase === Phase.Ready) expect(fixture.context().session()).toBe(session)
      else expect(banner()).toBe(RecoveryBanner.Error)
    } finally {
      publish({ phase: Phase.Closed })
      await host.shutdown()
    }
  },
)

test('a terminal opened by the retained host appears on reattachment', async () => {
  using fixture = presentationFixture()
  const { roots, slots, publish, session } = fixture
  const target = desktopTarget()
  const host = createShellHost({ roots, target })
  Object.assign(session, {
    canRequestTerminal: true,
    openExtraTerminal: async () => ({
      io: new TerminalIo(),
      tty: '/dev/pts/2',
      generation: 1,
      async close() {},
    }),
  })
  try {
    const view = host.attach(slots, target.defaults)
    await host.start()
    publish({ phase: Phase.Ready, bootId: 1 })
    view.dispose()
    const opened = await openNewTerminal()
    expect(opened).not.toBeNull()
    expect(desktopSnapshot()?.focusedId).toBe(opened)
    host.attach(slots, target.defaults)
    expect(desktopSnapshot()?.windowIds).toEqual([opened!])
  } finally {
    publish({ phase: Phase.Closed })
    await host.shutdown()
  }
})
