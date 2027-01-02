import { Show, onSettled } from 'solid-js'
import LockKeyhole from '@lucide/solid/icons/lock-keyhole'
import Palette from '@lucide/solid/icons/palette'
import PanelsTopLeft from '@lucide/solid/icons/panels-top-left'
import Power from '@lucide/solid/icons/power'
import RotateCw from '@lucide/solid/icons/rotate-cw'
import Search from '@lucide/solid/icons/search'
import Settings from '@lucide/solid/icons/settings'
import SquareTerminal from '@lucide/solid/icons/square-terminal'
import { bindMenuNavigation, MENU_ITEM_TAB_INDEX } from '../ui/shell/menu-navigation'
import { App, Panel } from './contracts'
import { DesktopActions } from './desktop-actions'
import type { Desktop } from './shell'

export function SystemMenu(props: { desktop: Desktop }) {
  let menu!: HTMLElement
  onSettled(() => {
    const d = props.desktop
    if (d.signal.aborted || d.activePanel() !== Panel.System) return
    return bindMenuNavigation(d.panelKeys, menu, () => d.dismiss(), d.signal)
  })
  function run(action: () => void) {
    const d = props.desktop
    d.dismiss()
    if (!d.signal.aborted && d.services.canOpenTerminal()) action()
  }
  return (
    <section
      class='desktop-menu system-menu'
      ref={(node) => {
        menu = node
      }}
      role='menu'
      aria-label='Waffle OS menu'
    >
      <h3>Waffle OS</h3>
      <button
        role='menuitem'
        tabindex={MENU_ITEM_TAB_INDEX}
        onClick={() => props.desktop.show(Panel.Commands)}
      >
        <Search size={16} />
        Command bar<kbd aria-hidden='true'>{props.desktop.shortcut}</kbd>
      </button>
      <Show when={props.desktop.services.canOpenTerminal()}>
        <button
          role='menuitem'
          tabindex={MENU_ITEM_TAB_INDEX}
          onClick={() => run(() => props.desktop.clients.open(App.Terminal, true))}
        >
          <SquareTerminal size={16} />
          New terminal
        </button>
      </Show>
      <button
        role='menuitem'
        tabindex={MENU_ITEM_TAB_INDEX}
        onClick={() => props.desktop.show(Panel.Workspaces)}
      >
        <PanelsTopLeft size={16} />
        Workspaces
      </button>
      <DesktopActions desktop={props.desktop} />
      <Show when={props.desktop.spaces.primary}>
        <button
          role='menuitem'
          tabindex={MENU_ITEM_TAB_INDEX}
          onClick={() => {
            props.desktop.dismiss()
            props.desktop.appearance()
          }}
        >
          <Palette size={16} />
          Themes
        </button>
        <button
          role='menuitem'
          tabindex={MENU_ITEM_TAB_INDEX}
          onClick={() => {
            props.desktop.dismiss()
            props.desktop.clients.open(App.Settings)
          }}
        >
          <Settings size={16} />
          Settings
        </button>
        <hr />
        <button
          role='menuitem'
          tabindex={MENU_ITEM_TAB_INDEX}
          onClick={() => props.desktop.show(Panel.Lock)}
        >
          <LockKeyhole size={16} />
          Lock screen
        </button>
      </Show>
      <Show when={props.desktop.services.canOpenTerminal() && props.desktop.services.system} keyed>
        {(system) => (
          <>
            <hr />
            <button
              role='menuitem'
              tabindex={MENU_ITEM_TAB_INDEX}
              onClick={() => run(system.reboot)}
            >
              <RotateCw size={16} />
              Reboot
            </button>
            <button
              role='menuitem'
              tabindex={MENU_ITEM_TAB_INDEX}
              onClick={() => run(system.powerOff)}
            >
              <Power size={16} />
              Power off
            </button>
          </>
        )}
      </Show>
    </section>
  )
}
