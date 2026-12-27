import { createSignal, For, Show, Switch, Match, onSettled } from 'solid-js'
import {
  ArrowRight,
  Check,
  Keyboard,
  LockKeyhole,
  PanelsTopLeft,
  Power,
  RotateCw,
  Search,
  Settings,
  SquareTerminal,
} from '@lucide/solid'
import { CommandPanel } from './commands'
import { layouts, layoutTitles } from './actions'
import { App, Panel } from './contracts'
import { SettingsPage } from './settings'
import { Overview } from './overview'
import { ContextMenu } from './context-menu'
import { now, today } from './clock'
import type { Desktop } from './shell'
import { WaffleMark } from './mark'

const hourCycle = 12
function Lock({ desktop: d }: { desktop: Desktop }) {
  const [unlock, setUnlock] = createSignal(false)
  const date = now()
  const hours = () =>
    d.prefs().clock24 ? date().getHours() : date().getHours() % hourCycle || hourCycle
  const digits = (value: number) => String(value).padStart(2, '0')
  let area!: HTMLDivElement
  const advance = () => {
    if (unlock()) {
      d.dismiss()
      return
    }
    setUnlock(true)
    area.focus({ preventScroll: true })
  }
  function press(e: KeyboardEvent) {
    if (e.key === 'Tab' || e.isComposing) return
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) {
      // A focused button would otherwise turn a modified Space or Enter into a click.
      if (e.key === 'Enter' || e.key === ' ') e.preventDefault()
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
              {d.spaces.phone() ? 'Tap to unlock' : 'Press any key to unlock'}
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
            <button onClick={() => d.dismiss()}>
              Unlock <ArrowRight size={16} />
            </button>
            <small>Screen lock only. Files remain accessible.</small>
          </div>
        </div>
      </Show>
    </div>
  )
}

function LayoutMenu({ desktop: d }: { desktop: Desktop }) {
  return (
    <section class='desktop-menu layout-menu' aria-label='Layout'>
      <h3>Window layout</h3>
      <For each={layouts}>
        {(mode) => (
          <button
            onClick={() => {
              d.dismiss()
              d.wm.setLayout(mode)
            }}
          >
            {layoutTitles[mode]}
            <Show when={mode === d.spaces.output().layout}>
              <Check size={16} />
            </Show>
          </button>
        )}
      </For>
      <hr />
      <button
        onClick={() => {
          d.dismiss()
          d.clients.openSettings(SettingsPage.Shortcuts)
        }}
      >
        <Keyboard size={16} />
        Keyboard shortcuts
      </button>
    </section>
  )
}
function SystemMenu({ desktop: d }: { desktop: Desktop }) {
  function run(action: () => void) {
    d.dismiss()
    if (!d.signal.aborted && d.services.canOpenTerminal()) action()
  }
  return (
    <section class='desktop-menu system-menu' aria-label='Waffle OS menu'>
      <h3>Waffle OS</h3>
      <button onClick={() => d.show(Panel.Commands)}>
        <Search size={16} />
        Command bar<kbd>{d.shortcut}</kbd>
      </button>
      <Show when={d.services.canOpenTerminal()}>
        <button onClick={() => run(() => d.clients.open(App.Terminal, true))}>
          <SquareTerminal size={16} />
          New terminal
        </button>
      </Show>
      <button onClick={() => d.show(Panel.Workspaces)}>
        <PanelsTopLeft size={16} />
        Workspaces
      </button>
      <button
        onClick={() => {
          d.dismiss()
          d.clients.open(App.Settings)
        }}
      >
        <Settings size={16} />
        Settings
      </button>
      <hr />
      <button onClick={() => d.show(Panel.Lock)}>
        <LockKeyhole size={16} />
        Lock screen
      </button>
      <Show when={d.services.canOpenTerminal() && d.services.system} keyed>
        {(system) => (
          <>
            <hr />
            <button onClick={() => run(system.reboot)}>
              <RotateCw size={16} />
              Reboot
            </button>
            <button onClick={() => run(system.powerOff)}>
              <Power size={16} />
              Power off
            </button>
          </>
        )}
      </Show>
    </section>
  )
}

export function Panels({ desktop: d }: { desktop: Desktop }) {
  return (
    <Switch>
      <Match when={d.context} keyed>
        {(context) => <ContextMenu desktop={d} context={context} />}
      </Match>
      <Match when={d.panel() === Panel.Commands}>
        <CommandPanel
          keys={d.wm.keys}
          items={d.commands()}
          shortcut={d.shortcut}
          onDismiss={() => d.dismiss()}
          onPick={(item) => {
            d.dismiss()
            if (!d.signal.aborted && !d.activePanel()) item.run()
          }}
        />
      </Match>
      <Match when={d.panel() === Panel.System}>
        <SystemMenu desktop={d} />
      </Match>
      <Match when={d.panel() === Panel.Layout}>
        <LayoutMenu desktop={d} />
      </Match>
      <Match when={d.panel() === Panel.Workspaces}>
        <Overview desktop={d} />
      </Match>
      <Match when={d.panel() === Panel.Lock}>
        <Lock desktop={d} />
      </Match>
    </Switch>
  )
}
