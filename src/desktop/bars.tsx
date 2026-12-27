import { createMemo, For, Show } from 'solid-js'
import { PanelsTopLeft, Layers, ClipboardCopy, Shrink } from '@lucide/solid'
import { WmShortcut } from '../wm'
import { App, matchesApp, Panel, pinned, type AppName } from './contracts'
import { desktopNumber } from './actions'
import { formatTime, now, today } from './clock'
import type { Desktop } from './shell'
import { WaffleMark } from './mark'
import { appIcons } from './icons'
import { openContext } from './context-menu'
import search from './icons/search.svg'

function Clock({ desktop: d }: { desktop: Desktop }) {
  const date = now()
  const time = () => formatTime(date(), d.prefs().clock24)
  return (
    <div class='desktop-time flex items-center'>
      <span class='desktop-day'>{today(date())}</span>
      <span>{time()}</span>
    </div>
  )
}

export function TopBar({ desktop: d }: { desktop: Desktop }) {
  const output = () => d.spaces.output()
  const fullScreen = () => {
    const { windows, focusedId } = d.spaces.frame()
    return focusedId && windows.get(focusedId)?.fullscreen ? focusedId : undefined
  }
  return (
    <header class='desktop-strip desktop-top'>
      <div class='flex min-w-0 items-center'>
        <button aria-label='Waffle OS menu' onClick={() => d.show(Panel.System)}>
          <WaffleMark size={18} />
        </button>
        <button
          aria-label='All workspaces'
          title='All workspaces'
          onClick={() => d.show(Panel.Workspaces)}
        >
          <PanelsTopLeft size={16} />
        </button>
        <Show when={!d.spaces.compact()}>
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
      <div class='flex items-center'>
        <Show when={d.services.system?.clipboardPending()}>
          <button
            aria-label='Copy to clipboard'
            title='Copy to clipboard'
            onClick={() => d.services.system?.confirmClipboard()}
          >
            <ClipboardCopy size={17} />
          </button>
        </Show>
        <Show when={fullScreen()} keyed>
          {(id) => (
            <button
              aria-label='Exit full screen'
              title='Exit full screen'
              onClick={() => d.wm.views.executeCommand(d.doc, WmShortcut.ToggleFullscreen, id)}
            >
              <Shrink size={17} />
            </button>
          )}
        </Show>
        <Clock desktop={d} />
      </div>
    </header>
  )
}

function Task({ desktop: d, app }: { desktop: Desktop; app: AppName }) {
  const frame = () => d.spaces.frame()
  const running = createMemo(() =>
    Array.from(d.spaces.output().liveWindowIds, (id) => frame().windows.get(id)!).filter((w) =>
      matchesApp(w, app),
    ),
  )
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
        <For each={pinned.filter((app) => d.clients.available(app))}>
          {(app) => <Task desktop={d} app={app} />}
        </For>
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
