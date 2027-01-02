import { Open } from '../commands/open'
import { createSignal } from 'solid-js'
import type { MirrorSet, Session } from '../session/session'
import { ShellReadiness } from '../session/shell-startup'
import {
  initialAvailability,
  LOCAL_BOOT,
  sharedTerminals,
  STOPPED,
  type ShellUi,
  type ShellUiContext,
} from '../ui/shell/ui'
import { PowerMode, type PowerModeValue } from '../ui/stage'
import type { SecondaryDesktopDocument } from '../ui/desktop-document'
import type { ShellAvailability } from '../ui/shell/parts'
import { resolveClipboard } from '../clipboard'
import {
  MAIN_OUTPUT,
  OVERVIEW_LAYER,
  WindowKind,
  WM_CATALOGUE,
  type LayerEntry,
  type WmFrame,
} from '../wm'
import { App, Panel, type DesktopHost } from './contracts'
import { browserDesktops, type BrowserDesktops } from './browser-desktops'
import { cardPicker } from './card-picker'
import { FilesModel } from './files/model'
import { onRelease } from './lifetime'
import { preferenceView } from './preference-view'
import { Settings } from './preferences'
import { programSearch } from './programs'
import type { Desktop } from './shell'
import type { mountBoot, mountControls } from './mount'

type Controls = Pick<
  Desktop,
  'activePanel' | 'dismiss' | 'overview' | 'layerDismissed' | 'perform'
> & {
  readonly clients: Pick<Desktop['clients'], 'closeRequested' | 'focus'>
}
type Mount = (...args: Parameters<typeof mountControls>) => Controls

// Match the setup limit for secondary desktops. The stylesheet already supplies a system fallback.
export const FONT_LOAD_LIMIT_MS = 15_000
const DESKTOP_FONT = '14px "Geist Variable"'
const suspendWindowKeys = WM_CATALOGUE.flatMap(({ id, keys }) =>
  keys ? [{ keys, unbind: id }] : [],
)

async function desktopFont({ main, signal }: ShellUiContext) {
  const { fonts } = main.ownerDocument
  if (!fonts) return
  const fallback = Promise.withResolvers<void>()
  const stop = () => fallback.resolve()
  const timer = setTimeout(stop, FONT_LOAD_LIMIT_MS)
  signal.addEventListener('abort', stop, { once: true })
  try {
    await Promise.race([fonts.load(DESKTOP_FONT, 'Waffle'), fallback.promise])
  } catch {
    // A failed font request leaves the system font in use.
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}

async function connectFiles(
  session: Session,
  signal: AbortSignal,
  publish: (model: FilesModel) => void,
) {
  const port = await session.openDesktopFiles(signal)
  if (signal.aborted) return port.dispose()
  const model = await FilesModel.create(port).catch(async (error: unknown) => {
    await port.dispose()
    throw error
  })
  if (signal.aborted) return model.dispose()
  onRelease(signal, () => {
    // Session also joins this close and reports any failure on shutdown.
    void model.dispose().catch(() => {})
  })
  publish(model)
}

function followFormFactor({ main, wm, signal }: ShellUiContext) {
  const previous = main.dataset.formFactor
  onRelease(signal, () => {
    if (previous === undefined) delete main.dataset.formFactor
    else main.dataset.formFactor = previous
  })
  const sync = (frame: WmFrame) => {
    const { formFactor } = frame.outputs.get(MAIN_OUTPUT)!
    if (main.dataset.formFactor !== formFactor) main.dataset.formFactor = formFactor
  }
  sync(wm.engine.frame.get())
  wm.engine.frame.subscribe(sync, signal)
}

/** The page owns every boot and terminal. Controls exist only for the live boot or mirror set. */
export class LiveDesktop implements ShellUi {
  readonly #status = createSignal('')
  readonly #shell = createSignal<ShellReadiness>(ShellReadiness.Starting)
  readonly #clipboard = createSignal(false)
  readonly #settings: Settings
  #assetsReady = false
  #boot?: AbortController
  #state = STOPPED
  readonly #controls = new Map<string, Controls>()
  #owner?: AbortController

  constructor(
    private readonly ctx: ShellUiContext,
    private readonly mount: Mount,
    private readonly showBoot: typeof mountBoot,
  ) {
    const { signal, console } = ctx
    signal.throwIfAborted()
    this.#settings = new Settings()
    const { hidden } = console
    onRelease(signal, () => {
      this.#retire()
      this.#settings.dispose()
      console.hidden = hidden
    })
    void Promise.all([this.#settings.ready, desktopFont(ctx)]).then(
      () => {
        if (signal.aborted) return
        this.#assetsReady = true
        // Admission already ran. Only the current live state can reveal controls.
        if (this.#state.live) this.#transition(this.#state)
      },
      (error: unknown) => {
        if (!signal.aborted) ctx.fail(error)
      },
    )
    followFormFactor(ctx)
    this.status(ctx.status ?? '')
    this.shellChanged(ctx.readiness ?? ShellReadiness.Starting)
    this.setPendingClipboard(Boolean(ctx.pendingClipboard))
    this.#show(initialAvailability(ctx))
    console.hidden = this.#state.live
  }

  booted(admit: () => void) {
    this.#transition(LOCAL_BOOT, admit)
  }

  following(mirrors: MirrorSet | undefined) {
    this.#transition(sharedTerminals(mirrors))
  }

  stopped() {
    this.#transition(STOPPED)
  }

  #transition(state: ShellAvailability, admit?: () => void) {
    if (this.ctx.signal.aborted) return
    if (!state.live || state.following) this.setPendingClipboard(false)
    try {
      this.#show(state)
    } catch (error) {
      this.ctx.fail(error)
    } finally {
      // Hand off the focused early field before hiding its console, even if the controls failed.
      admit?.()
      if (!this.ctx.signal.aborted) this.ctx.console.hidden = this.#state.live
    }
  }

  #show(state: ShellAvailability) {
    const { ctx } = this
    const session = state.following ? undefined : ctx.session()
    if (state.live && !state.following && !session) state = STOPPED
    const previous = this.#state
    this.#state = state
    if (state.live && !this.#assetsReady) return this.#cover()
    if (this.#controls.has(MAIN_OUTPUT) && state.live && state.following && previous.following)
      return
    this.#retire()
    if (!state.live) {
      this.shellChanged(ShellReadiness.Starting)
      if (ctx.wm.isOpen(OVERVIEW_LAYER.id)) ctx.wm.closeLayer(OVERVIEW_LAYER.id)
      return
    }

    const owner = new AbortController()
    this.#owner = owner
    const { signal } = owner
    const [files, setFiles] = createSignal<FilesModel>()
    const { services, local } = this.#services(signal, session, files)
    const desktops = browserDesktops(ctx, signal, {
      local,
      dismissPanels: () => this.#dismissPanels(),
      attach: (child, navigation) => this.#attach(child, navigation, services),
    })
    const controls = this.mount(ctx.main, ctx.stage, ctx.wm, { ...services, desktops }, signal)
    signal.throwIfAborted()
    this.#controls.set(MAIN_OUTPUT, controls)
    if (session) controls.perform(connectFiles(session, signal, setFiles))
  }

  #attach(child: SecondaryDesktopDocument, desktops: BrowserDesktops, host: DesktopHost) {
    const { stage, lifetime } = child
    const services: DesktopHost = {
      desktops,
      commands: host.commands,
      dispatch: host.commands.user(lifetime, desktops.id),
      settings: host.settings,
      prefs: host.prefs,
      cards: host.cards,
      files: () => undefined,
      canOpenTerminal: () => !lifetime.aborted && host.canOpenTerminal(),
      newTerminal: () => {
        if (!lifetime.aborted && host.canOpenTerminal())
          return host.newTerminal(desktops.id, lifetime)
      },
      restoreFocus: () => {
        if (!lifetime.aborted) host.restoreFocus()
      },
    }
    const controls = this.mount(stage.parentElement!, stage, this.ctx.wm, services, lifetime)
    lifetime.throwIfAborted()
    this.#controls.set(desktops.id, controls)
    onRelease(lifetime, () => this.#controls.delete(desktops.id))
  }

  #dismissPanels() {
    for (const controls of this.#controls.values()) controls.dismiss(false)
  }

  #cover() {
    if (this.#boot) return
    this.#boot = new AbortController()
    const { signal } = this.#boot
    const { stage, terminals, wm } = this.ctx
    // Keep the host and the terminal's single typing route active behind the splash.
    onRelease(signal, wm.keys.addKeymap(suspendWindowKeys))
    stage.addEventListener(
      'mousedown',
      (event) => {
        if (event.target !== stage) return
        const input = terminals.keyTarget(wm.engine.focusedId)
        if (input?.mount.contains(stage.ownerDocument.activeElement)) event.preventDefault()
      },
      { signal },
    )
    this.showBoot(this.ctx.main, this.#settings.snapshot().motion, signal)
  }

  #hideBoot() {
    const boot = this.#boot
    this.#boot = undefined
    boot?.abort()
  }

  #retire() {
    this.#hideBoot()
    const owner = this.#owner
    this.#controls.clear()
    this.#owner = undefined
    owner?.abort()
  }

  #services(
    signal: AbortSignal,
    session: Session | undefined,
    files: () => FilesModel | undefined,
  ) {
    const { ctx } = this
    const { views } = ctx.wm
    const [available, update] = createSignal(views.newTerminalAvailable)
    views.onNewTerminalAvailabilityChange(() => update(views.newTerminalAvailable), signal)
    const boot = session?.state.bootId
    const local = () =>
      !signal.aborted &&
      session !== undefined &&
      session === ctx.session() &&
      session.state.bootId === boot
    const canOpenTerminal = () => Boolean(local() && available() && session?.canRequestTerminal)
    const power = (mode: PowerModeValue) => {
      if (ctx.active() && canOpenTerminal()) ctx.power(mode, true)
    }
    const commands = ctx.commands()
    if (!commands) throw new Error('Desktop commands unavailable')
    const services: DesktopHost = {
      commands,
      dispatch: commands.user(signal),
      settings: this.#settings,
      prefs: preferenceView(this.#settings, signal),
      cards: cardPicker(ctx.wm, signal, ctx.onCardLookChange),
      files: () => (local() ? files() : undefined),
      programs:
        session &&
        programSearch(
          session,
          resolveClipboard(ctx.main.ownerDocument.defaultView?.navigator?.clipboard ?? null),
          () =>
            Boolean(
              local() &&
              ctx.active() &&
              this.#controls.get(MAIN_OUTPUT)?.activePanel() !== Panel.Lock,
            ),
        ),
      canOpenTerminal,
      newTerminal: (output, pending) => {
        if (canOpenTerminal()) return this.#openTerminal(output, pending)
      },
      restoreFocus: () => {
        if (!signal.aborted) ctx.restoreFocus()
      },
      setTerminalAppearance: (appearance) => {
        if (!signal.aborted) ctx.setTerminalAppearance(appearance)
      },
      progress: () => (this.#shell[0]() === ShellReadiness.Ready ? '' : this.#status[0]()),
      system: session && {
        clipboardPending: this.#clipboard[0],
        confirmClipboard: () => {
          if (ctx.active() && local() && this.#clipboard[0]()) ctx.confirmClipboard()
        },
        powerOff: () => power(PowerMode.PowerOff),
        reboot: () => power(PowerMode.Reboot),
      },
    }
    return { services, local }
  }

  newTerminal(output = MAIN_OUTPUT) {
    const commands = this.ctx.commands()
    if (!commands || !this.#owner || !this.#controls.has(output) || this.#state.following) return
    const dispatch = commands.user(this.#owner.signal, output)
    void dispatch(Open, { app: App.Terminal, additional: true, output })
  }

  #openTerminal(output = MAIN_OUTPUT, pending?: AbortSignal) {
    const { ctx } = this
    const d = this.#controls.get(output)
    if (!d || this.#state.following || d.activePanel() === Panel.Lock || !ctx.active()) return
    if (!ctx.wm.views.newTerminalAvailable || !ctx.session()?.canRequestTerminal) return
    this.#dismissPanels()
    if (this.#controls.get(output) !== d || !ctx.active() || pending?.aborted) return
    const opening = ctx.newTerminal(output, pending)
    d.perform(opening)
    return opening
  }

  closeRequested(id: string) {
    this.#controls.get(MAIN_OUTPUT)?.clients.closeRequested(id)
  }

  focusChanged(id: string | null, takeFocus: boolean) {
    if (!id || !takeFocus || this.ctx.wm.engine.get(id)?.kind !== WindowKind.App) return
    const d = this.#controls.get(MAIN_OUTPUT)
    if (!d?.activePanel()) d?.clients.focus(id)
  }

  layerDismissed(layer: LayerEntry) {
    for (const d of this.#controls.values()) if (d.layerDismissed(layer.id)) return true
    return false
  }

  toggleOverview() {
    const d = this.#controls.get(MAIN_OUTPUT)
    if (!d || d.activePanel() === Panel.Lock) return false
    return d.overview()
  }

  shellChanged(readiness: ShellReadiness) {
    this.#shell[1](readiness)
  }

  get coversSystemLog() {
    return this.#boot !== undefined
  }

  status(text: string, booting = false) {
    if (this.ctx.signal.aborted) return
    this.#status[1](text)
    if (this.#state.live || this.#state.following) return
    if (!booting) return this.#hideBoot()
    try {
      this.#cover()
    } catch (error) {
      this.#hideBoot()
      this.ctx.fail(error)
    }
  }

  setPendingClipboard(pending: boolean) {
    this.#clipboard[1](pending)
  }
}
