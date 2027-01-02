import { createEffect, createMemo, For, Show } from 'solid-js'
import { Tooltip } from '@kobalte/core/tooltip'
import Layers from '@lucide/solid/icons/layers'
import { App, Panel, type AppName } from './contracts'
import type { Desktop } from './shell'
import { TaskTip } from './task-tip'
import { taskIcon } from './icons'
import { activateTask, preserveWindowFocus, taskHint, taskKey, tasks, type Task } from './tasks'
import { openContext } from './context-menu'
import search from './icons/search.svg'

export { TopBar } from './top-bar'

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
