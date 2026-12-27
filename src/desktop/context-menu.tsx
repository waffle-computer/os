import { For, Show, onSettled } from 'solid-js'
import {
  AppWindow,
  Folder,
  LockKeyhole,
  Palette,
  PanelsTopLeft,
  Settings,
  SquareTerminal,
  X,
  type LucideIcon,
} from '@lucide/solid'
import { App, Panel, type AppName } from './contracts'
import type { Desktop } from './shell'
import { desktopNumber } from './actions'
import { appIcons } from './icons'

interface Choice {
  title: string
  icon: LucideIcon
  run(): void
  hint?: string
  separate?: boolean
}

export interface Context {
  point: { x: number; y: number }
  app?: AppName
  choices: readonly Choice[]
}

const Shortcut = {
  Up: 'context.up',
  Down: 'context.down',
  First: 'context.first',
  Last: 'context.last',
} as const

function desktopChoices(d: Desktop): Choice[] {
  return [
    { title: 'New terminal', icon: SquareTerminal, run: () => d.clients.open(App.Terminal, true) },
    { title: 'Open Files', icon: Folder, run: () => d.clients.open(App.Files) },
    {
      title: 'Workspaces',
      icon: PanelsTopLeft,
      run: () => d.show(Panel.Workspaces),
      separate: true,
    },
    { title: 'Change wallpaper', icon: Palette, run: () => d.appearance() },
    { title: 'Settings', icon: Settings, run: () => d.clients.open(App.Settings) },
    { title: 'Lock screen', icon: LockKeyhole, run: () => d.show(Panel.Lock), separate: true },
  ]
}

function appChoices(d: Desktop, app: AppName) {
  const frame = d.wm.engine.frame.get()
  const output = d.spaces.current()
  const matches = Array.from(frame.windows.values()).filter((w) => w.appId === app)
  const choices: Choice[] = matches.map((w) => ({
    title: w.label,
    hint: desktopNumber(output.workspaces.findIndex((space) => space.id === w.workspaceId)),
    icon: AppWindow,
    run: () => d.spaces.focus(w.id),
  }))
  if (app === App.Terminal)
    choices.push({
      title: 'New terminal',
      icon: SquareTerminal,
      run: () => d.clients.open(app, true),
      separate: matches.length > 0,
    })
  if (!choices.length)
    choices.push({ title: 'Open ' + app, icon: AppWindow, run: () => d.clients.open(app) })
  const front = matches.find((w) => w.id === frame.focusedId) ?? matches[0]
  if (front)
    choices.push({
      title: 'Close window',
      icon: X,
      run: () => d.clients.close(front.id),
      separate: app !== App.Terminal,
    })
  return choices
}

export function openContext(d: Desktop, e: MouseEvent, app?: AppName) {
  if (e.defaultPrevented || d.activePanel()) return
  e.preventDefault()
  const host = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const point =
    e.clientX || e.clientY
      ? { x: e.clientX, y: e.clientY }
      : { x: host.left + host.width / 2, y: host.top }
  d.context = { point, app, choices: app ? appChoices(d, app) : desktopChoices(d) }
  d.show(Panel.Context)
}

const INSET = 8
export function ContextMenu({ desktop: d, context }: { desktop: Desktop; context: Context }) {
  let menu!: HTMLElement
  function position() {
    const host = menu.parentElement!.getBoundingClientRect()
    const x = context.point.x - host.x,
      y = context.point.y - host.y
    const top = y + menu.offsetHeight + INSET > host.height ? y - menu.offsetHeight : y
    menu.style.left = Math.max(INSET, Math.min(x, host.width - menu.offsetWidth - INSET)) + 'px'
    menu.style.top = Math.max(INSET, Math.min(top, host.height - menu.offsetHeight - INSET)) + 'px'
  }
  onSettled(() => {
    position()
    const observer = new ResizeObserver(position)
    observer.observe(menu.parentElement!)
    observer.observe(menu)
    const items = Array.from(menu.querySelectorAll('button'))
    const focus = (index: number) => items.at(index % items.length)?.focus({ preventScroll: true })
    const step = (offset: number) =>
      focus(items.findIndex((n) => n === d.doc.activeElement) + offset)
    const keys = d.wm.keys.scope(menu, {
      bindings: [
        { keys: 'ArrowUp', command: Shortcut.Up },
        { keys: 'ArrowDown', command: Shortcut.Down },
        { keys: 'Home', command: Shortcut.First },
        { keys: 'End', command: Shortcut.Last },
      ],
      commands: {
        [Shortcut.Up]: () => step(-1),
        [Shortcut.Down]: () => step(1),
        [Shortcut.First]: () => focus(0),
        [Shortcut.Last]: () => focus(-1),
      },
    })
    focus(0)
    return () => {
      observer.disconnect()
      keys.dispose()
    }
  })
  return (
    <section
      class='desktop-menu context-menu'
      ref={(n) => {
        menu = n
      }}
      role='menu'
      aria-label={context.app ?? 'Desktop'}
    >
      <Show when={context.app}>
        {(app) => (
          <h3>
            <img src={appIcons[app()]} alt='' />
            {app()}
          </h3>
        )}
      </Show>
      <For each={context.choices}>
        {(choice) => {
          const Icon = choice.icon
          return (
            <>
              <Show when={choice.separate}>
                <hr />
              </Show>
              <button
                role='menuitem'
                onClick={() => {
                  d.dismiss()
                  choice.run()
                }}
              >
                <Icon size={16} />
                <span>{choice.title}</span>
                <Show when={choice.hint}>
                  <small>{choice.hint}</small>
                </Show>
              </button>
            </>
          )
        }}
      </For>
    </section>
  )
}
