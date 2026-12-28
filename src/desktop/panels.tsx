import { createSignal, Show, Switch, Match, onSettled } from 'solid-js'
import ArrowRight from '@lucide/solid/icons/arrow-right'
import LockKeyhole from '@lucide/solid/icons/lock-keyhole'
import Palette from '@lucide/solid/icons/palette'
import PanelsTopLeft from '@lucide/solid/icons/panels-top-left'
import Power from '@lucide/solid/icons/power'
import RotateCw from '@lucide/solid/icons/rotate-cw'
import Search from '@lucide/solid/icons/search'
import Settings from '@lucide/solid/icons/settings'
import SquareTerminal from '@lucide/solid/icons/square-terminal'
import { bindMenuNavigation, MENU_ITEM_TAB_INDEX } from '../ui/shell/menu-navigation'
import { CommandPanel } from './commands'
import { App, Panel } from './contracts'
import { DesktopActions } from './desktop-actions'
import { Overview } from './overview'
import { ContextMenu } from './context-menu'
import { now, today } from './clock'
import type { Desktop } from './shell'
import { WaffleMark } from './mark'

const hourCycle = 12
function Lock(props: { desktop: Desktop }) {
  const [unlock, setUnlock] = createSignal(false)
  const date = now()
  const hours = () =>
    props.desktop.services.prefs.clock24
      ? date().getHours()
      : date().getHours() % hourCycle || hourCycle
  const digits = (value: number) => String(value).padStart(2, '0')
  let area!: HTMLDivElement
  const advance = () => {
    if (unlock()) {
      props.desktop.dismiss()
      return
    }
    setUnlock(true)
    area.focus({ preventScroll: true })
  }
  function press(e: KeyboardEvent) {
    if (e.key === 'Tab' || e.isComposing) return
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) {
      // Option+Shift+Space types a nonbreaking space but can still click a focused button.
      if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space') e.preventDefault()
      return
    }
    if (e.target instanceof HTMLButtonElement && e.key !== 'Escape') return
    e.preventDefault()
    if (e.key === 'Escape') {
      area.focus()
      setUnlock(false)
      return
    }
    if (!unlock() || e.key === 'Enter' || e.key === ' ') advance()
  }
  onSettled(() => {
    area.focus({ preventScroll: true })
  })
  return (
    <div
      class='lock-screen'
      ref={(el) => {
        area = el
      }}
      onKeyDown={press}
      tabindex={-1}
      role='dialog'
      aria-label='Locked'
      aria-modal='true'
    >
      <Show
        when={unlock()}
        fallback={
          <button class='lock-clock' onClick={advance}>
            <span>
              <WaffleMark size={24} />
              {today(date(), true)}
            </span>
            <span class='lock-digits'>
              <span>{digits(hours())}</span>
              {digits(date().getMinutes())}
            </span>
            <span>
              <LockKeyhole size={17} />
              {props.desktop.spaces.phone() ? 'Tap to unlock' : 'Press any key to unlock'}
            </span>
          </button>
        }
      >
        <div class='unlock'>
          <button class='lock-back' onClick={() => setUnlock(false)}>
            Back
          </button>
          <div class='unlock-box'>
            <WaffleMark size={60} />
            <h2>Waffle OS</h2>
            <button onClick={() => props.desktop.dismiss()}>
              Unlock <ArrowRight size={16} />
            </button>
            <small>Screen lock only. Files remain accessible.</small>
          </div>
        </div>
      </Show>
    </div>
  )
}

function SystemMenu(props: { desktop: Desktop }) {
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

export function Panels(props: { desktop: Desktop }) {
  return (
    <Switch>
      <Match when={props.desktop.context} keyed>
        {(context) => <ContextMenu desktop={props.desktop} context={context} />}
      </Match>
      <Match when={props.desktop.commands} keyed>
        {(commands) => (
          <CommandPanel
            keys={props.desktop.panelKeys}
            items={commands.items()}
            onSearch={commands.searchFiles}
            shortcut={props.desktop.shortcut}
            onDismiss={() => props.desktop.dismiss()}
            onPick={(item) => props.desktop.pickCommand(item)}
          />
        )}
      </Match>
      <Match when={props.desktop.panel() === Panel.System}>
        <SystemMenu desktop={props.desktop} />
      </Match>
      <Match when={props.desktop.panel() === Panel.Workspaces}>
        <Overview desktop={props.desktop} />
      </Match>
      <Match when={props.desktop.panel() === Panel.Lock}>
        <Lock desktop={props.desktop} />
      </Match>
    </Switch>
  )
}
