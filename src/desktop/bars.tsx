import { createEffect, createMemo, For, Show } from 'solid-js'
import { Tooltip } from '@kobalte/core/tooltip'
import type { JSX } from '@solidjs/web'
import ClipboardCopy from '@lucide/solid/icons/clipboard-copy'
import Layers from '@lucide/solid/icons/layers'
import PanelsTopLeft from '@lucide/solid/icons/panels-top-left'
import Shrink from '@lucide/solid/icons/shrink'
import { App, Panel, type AppName } from './contracts'
import { desktopNumber, type WindowTarget } from './actions'
import { formatTime, now, today } from './clock'
import type { Desktop } from './shell'
import { WaffleMark } from './mark'
import { taskIcon } from './icons'
import { activateTask, preserveWindowFocus, taskHint, taskKey, tasks, type Task } from './tasks'
import { openContext } from './context-menu'
import search from './icons/search.svg'

function Clock(props: { clock24: boolean }) {
  const date = now()
  return (
    <div class='desktop-time flex items-center'>
      <span class='desktop-day'>{today(date())}</span>
      <span>{formatTime(date(), props.clock24)}</span>
    </div>
  )
}

export function TopBar(props: { desktop: Desktop }) {
  const output = () => props.desktop.spaces.output()
  const clock24 = createMemo(() => props.desktop.services.prefs.clock24)
  const fullScreen = createMemo(() => props.desktop.spaces.fullScreenTarget(), {
    equals: (previous, next) => previous?.key === next?.key,
  })
  function exitFullScreen(target: WindowTarget) {
    const d = props.desktop
    if (d.spaces.exitFullScreen(d.doc, target)) d.services.restoreFocus()
  }
  return (
    <header class='desktop-strip desktop-top'>
      <div class='flex min-w-0 items-center'>
        <button
          aria-label='Waffle OS menu'
          aria-haspopup='menu'
          aria-expanded={props.desktop.panel() === Panel.System ? 'true' : 'false'}
          onClick={() => props.desktop.show(Panel.System)}
        >
          <WaffleMark size={18} />
        </button>
        <button
          aria-label='All workspaces'
          title='All workspaces'
          onClick={() => props.desktop.show(Panel.Workspaces)}
        >
          <PanelsTopLeft size={16} />
        </button>
        <Show when={!props.desktop.spaces.compact()}>
          <div class='space-tabs flex min-w-0 items-center'>
            <For each={output().workspaces.map((s) => s.id)}>
              {(id, index) => (
                <button
                  aria-label={desktopNumber(index())}
                  aria-current={output().activeWorkspaceId === id ? 'true' : undefined}
                  onMouseDown={preserveWindowFocus}
                  onClick={() => props.desktop.spaces.select(id)}
                >
                  {index() + 1}
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>
      <div class='flex items-center'>
        <Show when={props.desktop.services.system?.clipboardPending()}>
          <button
            aria-label='Copy to clipboard'
            title='Copy to clipboard'
            onClick={() => props.desktop.services.system?.confirmClipboard()}
          >
            <ClipboardCopy size={17} />
          </button>
        </Show>
        <Show when={fullScreen()} keyed>
          {(target) => (
            <button
              aria-label='Exit full screen'
              title='Exit full screen'
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => exitFullScreen(target)}
            >
              <Shrink size={17} />
            </button>
          )}
        </Show>
        <Clock clock24={clock24()} />
      </div>
    </header>
  )
}

function TaskTip(props: {
  desktop: Desktop
  label: string
  hint?: string
  shortcut?: string
  children: JSX.Element
}) {
  return (
    <Tooltip placement='top' gutter={10} openDelay={280} closeDelay={90} skipDelayDuration={350}>
      {props.children}
      <Tooltip.Portal mount={props.desktop.stage.parentElement!}>
        <Tooltip.Content class='app-tip'>
          <bdi>{props.label}</bdi>
          <Show when={props.hint}>
            <small>{props.hint}</small>
          </Show>
          <Show when={props.shortcut}>
            <kbd>{props.shortcut}</kbd>
          </Show>
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip>
  )
}

function TaskButton(props: { desktop: Desktop; task: Task }) {
  const hint = createMemo(() => taskHint(props.desktop.spaces, props.task))
  const active = createMemo(() => props.task.windows.some(({ view }) => view.focused))
  function activate(event: MouseEvent) {
    const d = props.desktop
    activateTask(d.spaces, props.task, (app, extra) => d.clients.open(app, extra), event.shiftKey)
  }
  let button!: HTMLButtonElement
  createEffect(active, (selected) => {
    const strip = button.parentElement
    if (selected && strip && strip.scrollWidth > strip.clientWidth)
      button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
  return (
    <TaskTip desktop={props.desktop} label={props.task.label} hint={hint()}>
      <Tooltip.Trigger
        ref={(node) => {
          button = node
        }}
        aria-label={props.task.label}
        aria-description={hint()}
        class='task'
        data-app={props.task.app}
        onContextMenu={(event: MouseEvent) => openContext(props.desktop, event, props.task)}
        data-running={props.task.windows.length ? 'true' : undefined}
        aria-current={active() ? 'true' : undefined}
        onMouseDown={preserveWindowFocus}
        onClick={activate}
      >
        <img src={taskIcon(props.task.app)} alt='' draggable='false' />
      </Tooltip.Trigger>
    </TaskTip>
  )
}

export function Taskbar(props: { desktop: Desktop }) {
  // A follower's terminal availability can read the entire frame.
  const terminal = createMemo(() => props.desktop.clients.available(App.Terminal), { lazy: true })
  const available = (app: AppName) =>
    app === App.Terminal ? terminal() : props.desktop.clients.available(app)
  const items = createMemo(() => tasks(props.desktop.spaces, available))
  return (
    <nav aria-label='Taskbar' class='desktop-strip desktop-bottom app-strip'>
      <TaskTip desktop={props.desktop} label='Command bar' shortcut={props.desktop.shortcut}>
        <Tooltip.Trigger
          aria-label='Command bar'
          aria-keyshortcuts={
            props.desktop.wm.views.keymap.platform === 'mac' ? 'Meta+P' : 'Alt+Shift+K'
          }
          onClick={() => props.desktop.show(Panel.Commands)}
        >
          <img src={search} alt='' draggable='false' />
        </Tooltip.Trigger>
      </TaskTip>
      <div class='tasks'>
        <For each={items()} keyed={taskKey}>
          {(task) => <TaskButton desktop={props.desktop} task={task()} />}
        </For>
      </div>
      <Show when={props.desktop.spaces.phone()}>
        <TaskTip desktop={props.desktop} label='App overview'>
          <Tooltip.Trigger
            class='bar-end'
            aria-label='App overview'
            onClick={() => props.desktop.overview()}
          >
            <Layers size={21} />
          </Tooltip.Trigger>
        </TaskTip>
      </Show>
    </nav>
  )
}
