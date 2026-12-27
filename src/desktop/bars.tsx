import { createEffect, createMemo, For, Show } from 'solid-js'
import { Tooltip } from '@kobalte/core/tooltip'
import type { JSX } from '@solidjs/web'
import { PanelsTopLeft, Layers, ClipboardCopy, Shrink } from '@lucide/solid'
import { WmShortcut } from '../wm'
import { Panel } from './contracts'
import { desktopNumber } from './actions'
import { formatTime, now, today } from './clock'
import type { Desktop } from './shell'
import { WaffleMark } from './mark'
import { taskIcon } from './icons'
import { activateTask, taskHint, taskKey, tasks, type Task } from './tasks'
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
    const front = focusedId && windows.get(focusedId)
    return front && front.output === d.spaces.outputId && front.fullscreen ? focusedId : undefined
  }
  function exitFullScreen(id: string) {
    if (d.wm.views.executeCommand(d.doc, WmShortcut.ToggleFullscreen, id)) d.services.restoreFocus()
  }
  return (
    <header class='desktop-strip desktop-top'>
      <div class='flex min-w-0 items-center'>
        <button
          aria-label='Waffle OS menu'
          aria-haspopup='menu'
          aria-expanded={d.panel() === Panel.System ? 'true' : 'false'}
          onClick={() => d.show(Panel.System)}
        >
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
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => exitFullScreen(id)}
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
  const d = props.desktop
  const hint = createMemo(() => taskHint(d.spaces, props.task))
  const active = createMemo(() => props.task.windows.some(({ view }) => view.focused))
  let button!: HTMLButtonElement
  createEffect(active, (selected) => {
    const strip = button.parentElement
    if (selected && strip && strip.scrollWidth > strip.clientWidth)
      button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
  return (
    <TaskTip desktop={d} label={props.task.label} hint={hint()}>
      <Tooltip.Trigger
        ref={(node) => {
          button = node
        }}
        aria-label={props.task.label}
        aria-description={hint()}
        class='task'
        data-app={props.task.app}
        onContextMenu={(e) => openContext(d, e, props.task)}
        data-running={props.task.windows.length ? 'true' : undefined}
        aria-current={active() ? 'true' : undefined}
        onClick={(e) =>
          activateTask(d.spaces, props.task, (app, extra) => d.clients.open(app, extra), e.shiftKey)
        }
      >
        <img src={taskIcon(props.task.app)} alt='' draggable='false' />
      </Tooltip.Trigger>
    </TaskTip>
  )
}

export function Taskbar({ desktop: d }: { desktop: Desktop }) {
  const items = createMemo(() => tasks(d.spaces, (app) => d.clients.available(app)))
  return (
    <nav aria-label='Taskbar' class='desktop-strip desktop-bottom app-strip'>
      <TaskTip desktop={d} label='Command bar' shortcut={d.shortcut}>
        <Tooltip.Trigger
          aria-label='Command bar'
          aria-keyshortcuts={d.wm.views.keymap.platform === 'mac' ? 'Meta+P' : 'Alt+Shift+K'}
          onClick={() => d.show(Panel.Commands)}
        >
          <img src={search} alt='' draggable='false' />
        </Tooltip.Trigger>
      </TaskTip>
      <div class='tasks'>
        <For each={items()} keyed={taskKey}>
          {(task) => <TaskButton desktop={d} task={task()} />}
        </For>
      </div>
      <Show when={d.spaces.phone()}>
        <TaskTip desktop={d} label='App overview'>
          <Tooltip.Trigger class='bar-end' aria-label='App overview' onClick={() => d.overview()}>
            <Layers size={21} />
          </Tooltip.Trigger>
        </TaskTip>
      </Show>
    </nav>
  )
}
