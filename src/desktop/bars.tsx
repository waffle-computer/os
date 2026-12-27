import { For, Show, createSignal, onCleanup } from 'solid-js'
import {
  SquareTerminal,
  Folder,
  CodeXml,
  Settings,
  PanelsTopLeft,
  LayoutDashboard,
  Columns3,
  ChevronDown,
  LockKeyhole,
  Palette,
  Monitor,
  Layers,
  Search,
} from '@lucide/solid'
import { LayoutMode } from '../wm'
import { App, Panel, pinned, type AppName } from './contracts'
import { desktopNumber, layoutTitles } from './actions'
import type { Desktop } from './shell'
import waffle from './waffle.png'

const symbols = {
  [App.Terminal]: SquareTerminal,
  [App.Files]: Folder,
  [App.Editor]: CodeXml,
  [App.Settings]: Settings,
}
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
          <Show when={!compact()}>Waffle OS</Show>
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
  const Icon = symbols[app]
  const frame = () => d.spaces.frame()
  const running = () => Array.from(frame().windows.values()).filter((w) => w.appId === app)
  const active = () => !d.peeking() && running().some((w) => w.id === frame().focusedId)
  return (
    <button
      aria-label={app}
      title={app}
      class='task'
      data-app={app}
      data-running={running().length > 0 ? 'true' : undefined}
      aria-current={active() ? 'true' : undefined}
      onClick={(e) => {
        if (d.peeking()) {
          d.togglePeek()
          d.clients.open(app)
          return
        }
        d.clients.task(app, e.shiftKey && app === App.Terminal)
      }}
    >
      <Icon size={d.spaces.phone() ? 21 : 18} />
      <Show when={!d.spaces.compact()}>
        {app}
        <Show when={running().length > 1}>
          <span class='task-count'>{running().length}</span>
        </Show>
      </Show>
    </button>
  )
}

export function Taskbar({ desktop: d }: { desktop: Desktop }) {
  const restore = () => (d.peeking() ? 'Restore windows' : 'Show desktop')
  return (
    <nav aria-label='Taskbar' class='desktop-strip desktop-bottom'>
      <button
        class='search-command'
        aria-label='Command bar'
        title={'Command bar · ' + d.shortcut}
        onClick={() => d.show(Panel.Commands)}
      >
        <Search size={18} />
        <Show when={!d.spaces.compact()}>
          <kbd>{d.shortcut}</kbd>
        </Show>
      </button>
      <div class='bar-group tasks flex min-w-0 items-center'>
        <For each={pinned}>{(app) => <Task desktop={d} app={app} />}</For>
      </div>
      <Show
        when={d.spaces.phone()}
        fallback={
          <button class='bar-end' title={restore()} aria-label={restore()} onClick={d.togglePeek}>
            <Monitor size={16} />
          </button>
        }
      >
        <button class='bar-end' aria-label='App overview' onClick={() => d.overview()}>
          <Layers size={21} />
        </button>
      </Show>
    </nav>
  )
}
