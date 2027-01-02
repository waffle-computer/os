import { DesktopCommands } from '../commands/desktop'
import type { Component } from 'solid-js'
import { WmCommandKind } from '../wm'
import { App, Panel, TITLE_HEIGHT, type ClientProps, type DesktopServices } from './contracts'
import { cardPicker } from './card-picker'
import { desktopParts } from './decoration'
import type { Desktop } from './shell'
import '../wm/wm.css'
import '../wm/defaults.css'
import { mountControls } from './mount'
import { preferenceView } from './preference-view'

export type { DesktopServices, ClientProps, WindowEvents } from './contracts'

function openComponent(
  d: Desktop,
  app: typeof App.Terminal | typeof App.Editor,
  View: Component<ClientProps>,
) {
  const focus = (root: HTMLElement) => {
    const input = root.querySelector<HTMLElement>('[data-terminal-input]')
    if (input && d.spaces.phone()) return
    ;(input ?? root).focus({ preventScroll: true })
  }
  return d.clients.mount(
    app,
    (id) => (
      <View
        preferences={d.services.prefs}
        layout={d.spaces.output().layout}
        phone={d.spaces.phone()}
        open={(name) => d.clients.open(name)}
        commands={() => d.show(Panel.Commands)}
        lock={() => d.show(Panel.Lock)}
        close={() => d.spaces.run({ kind: WmCommandKind.Close, id })}
      />
    ),
    focus,
  )
}

/** An isolated document owns its stage, manager and clients. PageHost supplies its own. */
export function mountDesktop(root: HTMLElement, services: DesktopServices) {
  const controller = new AbortController()
  const { signal } = controller
  const doc = root.ownerDocument
  const surface = doc.createElement('div')
  const stage = doc.createElement('main')
  root.classList.add('waffle-desktop')
  surface.className = 'desktop-surface'
  stage.className = 'desktop-stage'
  stage.setAttribute('aria-label', 'Workspace')
  surface.append(stage)
  root.append(surface)
  try {
    let d: Desktop
    const wm = services.attach(
      stage,
      {
        focus: (id, explicit) => {
          if (!d || (d.context && !explicit)) return
          const active = doc.activeElement
          if (explicit || active === doc.body || surface.contains(active)) d.clients.focus(id)
        },
        close: (id) => d.clients.closeRequested(id),
        overview: () => d.overview(),
        newTerminal: () => d.clients.open(App.Terminal, true),
        dismissed: (id) => d.layerDismissed(id),
      },
      signal,
      TITLE_HEIGHT,
    )
    wm.present(
      {
        ...desktopParts(wm, root),
        inputRoots: [root],
        pageKeys: true,
        footer: { height: () => 0, picture: () => null, cover: () => {} },
      },
      signal,
    )
    const commands = new DesktopCommands(wm, signal, () => undefined)
    const host = {
      commands,
      dispatch: commands.user(signal),
      cards: cardPicker(wm, signal),
      settings: services.settings,
      prefs: preferenceView(services.settings, signal),
      setTerminalAppearance: services.setTerminalAppearance,
      files: () => services.files,
      canOpenTerminal: () => wm.views.newTerminalAvailable,
      newTerminal: () => {
        openComponent(d, App.Terminal, services.Terminal)
      },
      openEditor: (path?: string) => {
        if (path !== undefined) return null
        return openComponent(d, App.Editor, services.Editor) ?? null
      },
      restoreFocus: () => d.clients.focus(wm.engine.focusedId),
    }
    d = mountControls(root, stage, wm, host, signal)
    d.clients.open(App.Terminal)
  } catch (error) {
    dispose()
    throw error
  }
  function dispose() {
    if (signal.aborted) return
    controller.abort()
    surface.remove()
    root.classList.remove('waffle-desktop')
  }
  return dispose
}
