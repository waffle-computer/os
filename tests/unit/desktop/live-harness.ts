import { BootOutcomeKind } from '@waffle-os/runtime'
import { expect, mock, spyOn } from 'bun:test'
import { Workspaces } from '../../../src/desktop/actions'
import { Panel, TITLE_HEIGHT, type DesktopHost, type Windows } from '../../../src/desktop/contracts'
import { desktopParts } from '../../../src/desktop/decoration'
import { LiveDesktop } from '../../../src/desktop/live'
import { onRelease } from '../../../src/desktop/lifetime'
import { Phase } from '../../../src/session/state'
import type { WaylandRuntimePort } from '../../../src/session/wayland'
import { desktopTarget } from '../../../src/ui/desktop'
import { createShellHost } from '../../../src/ui/page-host'
import { SessionStart } from '../../../src/ui/session-start'
import type { DesktopPresentation, ShellUiContext } from '../../../src/ui/shell/ui'
import type { CardLookValue } from '../../../src/wm'
import { fixture } from '../fixture'
import { installPageGlobals } from '../fixtures/page-globals'
import {
  desktopPage,
  openControlledFakeTerminal,
  prepareControlledFakeTerminal,
} from '../fixtures/desktop'

await mock.module('../../../src/terminal/terminal', () => ({
  openTerminal: openControlledFakeTerminal,
  prepareTerminal: prepareControlledFakeTerminal,
}))

interface Installed {
  readonly services: DesktopHost
  readonly wm: Windows
  readonly signal: AbortSignal
  readonly spaces: Workspaces
  readonly pending: Promise<unknown>[]
}

/** Use the real Settings loader and control only the result of browser image decoding. */
export function holdWallpaper() {
  const gate = Promise.withResolvers<void>()
  const decode = mock(() => gate.promise)
  const cancel = mock(() => {})
  installPageGlobals({
    Image: class {
      decode = decode
      removeAttribute = cancel
    },
  })
  return { release: gate.resolve, cancel, decode }
}

/** Run PageHost, ShellBinding, ShellWm, Terminals and Session. Only the renderers are absent. */
export function desktop(loadFont?: FontFaceSet['load']) {
  const app = fixture()
  const page = desktopPage()
  const { roots, slots } = page
  if (loadFont) Object.assign(roots.main.ownerDocument, { fonts: { load: loadFont } })
  Object.assign(roots.main.style, { getPropertyPriority: () => '' })
  const views: Installed[] = []
  const onCardLookChange = mock((_look: CardLookValue) => {})
  const close = mock((_id: string) => {})
  const focus = mock((_id: string | null) => {})
  const overview = mock(() => true)
  const dismissed = mock((_id: string) => true)
  const failure = mock((_error: unknown) => {})
  let locked = false
  let reject = false
  let context: ShellUiContext
  let mode: LiveDesktop
  let mounted: ReturnType<typeof Promise.withResolvers<void>>
  const mountBoot = mock<ConstructorParameters<typeof LiveDesktop>[2]>(() => {})
  const mount: ConstructorParameters<typeof LiveDesktop>[1] = (
    main,
    stage,
    wm,
    services,
    signal,
  ) => {
    const spaces = new Workspaces(wm, signal, services.desktops?.id)
    const output = context.wm.outputs.get(spaces.outputId)!
    expect(stage).toBe(output.stage)
    expect(main).toBe(stage.parentElement!)
    expect(wm).toBe(context.wm)
    Object.assign(main.style, { getPropertyPriority: () => '' })
    const pending: Promise<unknown>[] = []
    views.push({ services, signal, wm, spaces, pending })
    if (spaces.primary) mounted.resolve()
    onRelease(signal, services.settings.bind(main, services.setTerminalAppearance))
    if (reject) throw new Error('Interrupted controls')
    if (spaces.primary) spaces.bindLayout(services.settings)
    return {
      clients: { closeRequested: close, focus },
      activePanel: () => (locked ? Panel.Lock : undefined),
      dismiss() {},
      overview,
      layerDismissed: dismissed,
      perform(operation) {
        pending.push(operation)
      },
    }
  }
  const presentation: DesktopPresentation = {
    titleBarHeightPx: TITLE_HEIGHT,
    parts: desktopParts,
    mount(ctx) {
      context = ctx
      mode = new LiveDesktop(ctx, mount, mountBoot)
      return mode
    },
  }
  const target = desktopTarget(presentation, { onCardLookChange })
  const create = target.create
  let stage: ReturnType<typeof create>
  target.create = (context) => {
    stage = create(context)
    return stage
  }
  const host = createShellHost({ roots, target, pageKeys: true, onPresentationError: failure })
  const attach = () => {
    mounted = Promise.withResolvers<void>()
    return { ...host.attach(slots, target.defaults), mounted: mounted.promise }
  }
  const view = attach()

  async function start(wayland?: WaylandRuntimePort) {
    const open = SessionStart.prototype.open
    using load = spyOn(SessionStart.prototype, 'open').mockImplementation(function (
      this: SessionStart,
    ) {
      return open.call(this, async () => app.session)
    })
    using compositor = spyOn(app.session, 'openWayland')
    if (wayland) compositor.mockResolvedValue(wayland)
    using boot = spyOn(app.session, 'open')
    const starting = host.start()
    expect(views).toEqual([])
    expect(roots.console.hidden).toBe(false)
    if (!context.signal.aborted) page.type('early input')
    await starting
    expect(load).toHaveBeenCalledTimes(1)
    expect(boot).toHaveBeenCalledTimes(1)
    await boot.mock.results[0]!.value
    expect(compositor).toHaveBeenCalledTimes(1)
    expect(app.session.state.phase).toBe(Phase.Ready)
    if (views[0]) await Promise.all(views[0].pending)
  }
  return {
    app,
    attach,
    view,
    page,
    host,
    start,
    mountBoot,
    views,
    close,
    onCardLookChange,
    focus,
    overview,
    dismissed,
    failure,
    context: () => context,
    mode: () => mode,
    stage: () => stage,
    lock: (value = true) => {
      locked = value
    },
    reject: () => {
      reject = true
    },
    async shutdown() {
      app.boots[0]?.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
      await host.shutdown()
    },
  }
}
