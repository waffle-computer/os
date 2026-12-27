import { For, Show, createSignal, onCleanup } from 'solid-js'
import {
  PanelsTopLeft,
  LayoutDashboard,
  Columns3,
  ChevronDown,
  LockKeyhole,
  Palette,
  Layers,
} from '@lucide/solid'
import { LayoutMode } from '../wm'
import { App, Panel, pinned, type AppName } from './contracts'
import { desktopNumber, layoutTitles } from './actions'
import type { Desktop } from './shell'
import waffle from './waffle.png'

import { appIcons } from './icons'
import { openContext } from './context-menu'
import search from './icons/search.svg'

const diagrams = {
  [LayoutMode.Floating]: PanelsTopLeft,
  [LayoutMode.Tiling]: LayoutDashboard,
  [LayoutMode.Scrolling]: Columns3,
}
const TICK = 1000
export const today = (date: Date, long = false) =>
  date.toLocaleDateString('en-US', {
    weekday: long ? 'long' : 'short',
    month: long ? 'long' : 'short',
    day: 'numeric',
  })
export function now() {
  const [date, setDate] = createSignal(new Date())
  const timer = window.setInterval(() => setDate(new Date()), TICK)
  onCleanup(() => window.clearInterval(timer))
  return date
}

function Clock({ desktop: d }: { desktop: Desktop }) {
  const date = now()
  const time = () =>
    date().toLocaleTimeString('en-US', {
      hour: d.prefs().clock24 ? '2-digit' : 'numeric',
      minute: '2-digit',
      hourCycle: d.prefs().clock24 ? 'h23' : 'h12',
    })
  return (
    <div class='desktop-time flex min-w-0 items-center'>
      <span class='desktop-day'>{today(date())}</span>
      <span>{time()}</span>
    </div>
  )
}

export function TopBar({ desktop: d }: { desktop: Desktop }) {
  const output = () => d.spaces.output()
  const compact = () => d.spaces.compact()
  const Diagram = () => {
    const Icon = diagrams[output().layout]
    return <Icon size={16} />
  }
  return (
    <header class='desktop-strip desktop-top'>
      <div class='bar-group flex min-w-0 items-center'>
        <button class='brand' aria-label='Waffle OS menu' onClick={() => d.show(Panel.System)}>
          <img src={waffle} alt='' class='waffle-mark' />
        </button>
        <button
          aria-label='All workspaces'
          title='All workspaces'
          onClick={() => d.show(Panel.Workspaces)}
        >
          <PanelsTopLeft size={17} />
        </button>
        <Show when={!compact()}>
          <div class='space-tabs flex min-w-0 items-center'>
            <For each={output().workspaces.map((s) => s.id)}>
              {(id, index) => (
                <button
                  aria-label={desktopNumber(index())}
                  aria-current={output().activeWorkspaceId === id ? 'true' : undefined}
                  onClick={() => d.spaces.select(id)}
                >
                  {index() + 1}
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>
      <Clock desktop={d} />
      <div class='bar-group flex min-w-0 items-center'>
        <Show when={!compact()}>
          <button
            aria-label='Window layout'
            title='Window layout'
            onClick={() => d.show(Panel.Layout)}
          >
            {Diagram()}
            {layoutTitles[output().layout]}
            <ChevronDown size={13} />
          </button>
        </Show>
        <button aria-label='Themes' title='Themes' onClick={() => d.appearance()}>
          <Palette size={17} />
        </button>
        <button aria-label='Lock screen' title='Lock screen' onClick={() => d.show(Panel.Lock)}>
          <LockKeyhole size={16} />
        </button>
      </div>
    </header>
  )
}

function Task({ desktop: d, app }: { desktop: Desktop; app: AppName }) {
  const frame = () => d.spaces.frame()
  const running = () => Array.from(frame().windows.values()).filter((w) => w.appId === app)
  const active = () => running().some((w) => w.id === frame().focusedId)
  return (
    <button
      aria-label={app}
      class='task'
      data-app={app}
      onContextMenu={(e) => openContext(d, e, app)}
      data-running={running().length > 0 ? 'true' : undefined}
      aria-current={active() ? 'true' : undefined}
      onClick={(e) => d.clients.task(app, e.shiftKey && app === App.Terminal)}
    >
      <img src={appIcons[app]} alt='' draggable={false} />
      <span role='tooltip' class='app-tip'>
        {app}
        <Show when={running().length > 1}>
          <small>{running().length} windows</small>
        </Show>
      </span>
    </button>
  )
}

export function Taskbar({ desktop: d }: { desktop: Desktop }) {
  return (
    <nav aria-label='Taskbar' class='desktop-strip desktop-bottom app-strip'>
      <button
        aria-label='Command bar'
        aria-keyshortcuts={d.wm.views.keymap.platform === 'mac' ? 'Meta+P' : 'Alt+Shift+K'}
        onClick={() => d.show(Panel.Commands)}
      >
        <img src={search} alt='' draggable={false} />
        <span class='app-tip' role='tooltip'>
          Command bar<kbd>{d.shortcut}</kbd>
        </span>
      </button>
      <div class='tasks'>
        <For each={pinned}>{(app) => <Task desktop={d} app={app} />}</For>
      </div>
      <Show when={d.spaces.phone()}>
        <button class='bar-end' aria-label='App overview' onClick={() => d.overview()}>
          <Layers size={21} />
          <span class='app-tip' role='tooltip'>
            App overview
          </span>
        </button>
      </Show>
    </nav>
  )
}
