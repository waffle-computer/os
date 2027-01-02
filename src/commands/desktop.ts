import type { ShellWm } from '../ui/shell/wm'
import { MAIN_OUTPUT, WmCommandKind as Op, type WmCommand } from '../wm'
import { Automation } from './automation'
import { Catalogue } from './catalogue'
import { Source, type Dispatch, type Handler, type OpenInput } from './contract'
import { Open } from './open'
import { registerWindows } from './windows'
import { Focus, Place } from './window-actions'

type Windows = Pick<ShellWm, 'engine' | 'views'>

function gesture(wm: Windows, dispatch: Dispatch, batch: readonly WmCommand[]): void {
  for (const command of batch) {
    if (command.kind === Op.Place) {
      void dispatch(Place, { target: command.id, to: command.to, batch })
      return
    }
    if (command.kind === Op.Focus || command.kind === Op.FocusAdjacent) {
      void dispatch(Focus, { batch })
      return
    }
  }
  wm.engine.run(batch)
}

/** One catalogue per local boot, follower view or standalone desktop. Outputs share it. */
export class DesktopCommands {
  readonly catalogue: Catalogue
  readonly windowId: (id: string) => string | undefined
  readonly automation: Automation
  #apps?: () => readonly string[]

  constructor(wm: Windows, signal: AbortSignal, terminalTitle: (id: string) => string | undefined) {
    this.automation = new Automation(terminalTitle)
    this.catalogue = new Catalogue((id) => this.windowId(id), this.automation.announce)
    this.windowId = registerWindows(this.catalogue, wm, () => this.#apps?.() ?? [], signal)
    const dispatch = this.user(signal)
    wm.views.bindUserCommands((batch) => gesture(wm, dispatch, batch), signal)
  }

  user(signal: AbortSignal, output = MAIN_OUTPUT): Dispatch {
    return this.catalogue.bind({
      source: Source.User,
      signal,
      output,
      current: () => !signal.aborted,
    })
  }

  applications(apps: () => readonly string[], launch: Handler<OpenInput>, signal: AbortSignal) {
    this.catalogue.register(Open, launch, signal)
    this.#apps = apps
    signal.addEventListener(
      'abort',
      () => {
        this.#apps = undefined
      },
      { once: true },
    )
  }
}
