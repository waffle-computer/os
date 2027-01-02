import { createSignal } from 'solid-js'
import type { SecondaryDesktopDocument } from '../ui/desktop-document'
import { DesktopWindows, type DesktopChoices } from '../ui/shell/desktop-windows'
import type { DesktopOutput } from '../ui/shell/outputs'
import type { ShellUiContext } from '../ui/shell/ui'
import { MAIN_OUTPUT, Presentation, WindowKind, WmCommandKind } from '../wm'
import { Panel } from './contracts'

interface DesktopLink {
  readonly id: string
  readonly name: string
  focus(): void
  readonly moveLabel?: string
  readonly moveKey?: symbol
  move?: () => void | Promise<boolean>
}

export interface BrowserDesktops {
  readonly id: string
  readonly controls?: HTMLElement
  open?(event: MouseEvent): void
  links(front: string | undefined): readonly DesktopLink[]
  dismissPanels(): void
}

interface Host {
  local(): boolean
  dismissPanels(): void
  attach(child: SecondaryDesktopDocument, desktops: BrowserDesktops): void
}

/** One group per boot or follower view. The shell retains ownership of the documents and clients. */
export function browserDesktops(
  ctx: ShellUiContext,
  signal: AbortSignal,
  host: Host,
): BrowserDesktops {
  const { wm, main } = ctx
  const [revision, refresh] = createSignal(undefined, { equals: false })
  const active = () => !signal.aborted && ctx.active() && !wm.isOpen(Panel.Lock)
  const local = () =>
    active() && host.local() && wm.engine.layers.every((layer) => layer.id === Panel.System)
  const group = new DesktopWindows(
    { ...ctx, signal, active },
    () => refresh(undefined),
    (child, output, choices) => {
      host.attach(child, { ...navigation(output, () => choices), controls: child.controls })
    },
  )
  // Opening the menu clears keyboard focus on every output. Remember which guest had it.
  let focused = wm.engine.focusedId
  wm.engine.frame.subscribe((frame) => {
    if (!wm.isOpen(Panel.System)) focused = frame.focusedId
    if (frame.outputs.get(MAIN_OUTPUT)?.presentation !== Presentation.Windows) group.close()
  }, signal)
  wm.views.onMountChange((id) => {
    if (id !== focused || !wm.isOpen(Panel.System)) return
    focused = null
    refresh(undefined)
  }, signal)

  function focus(source: DesktopOutput, target: DesktopOutput) {
    if (!active() || !source.current() || !target.current()) return
    target.stage.ownerDocument.defaultView?.focus()
    if (!active() || !target.current()) return
    const id = wm.engine.frame.get().outputs.get(target.id)?.recentIds[0]
    if (id) wm.views.runUserCommands([{ kind: WmCommandKind.Focus, id }])
  }

  function linkTo(
    source: DesktopOutput,
    target: DesktopOutput,
    front: string | undefined,
    moveTerminal?: () => void,
  ): DesktopLink {
    const { id, name } = target
    const link = { id, name, focus: () => focus(source, target) }
    if (moveTerminal) return { ...link, move: moveTerminal, moveLabel: 'Move terminal to ' + name }
    if (!front || front !== focused || wm.engine.get(front)?.kind !== WindowKind.Wayland)
      return link
    const choice = ctx.waylandTransfers.choice(front, source, target, local)
    return choice ? { ...link, ...choice, moveLabel: 'Move window to ' + name } : link
  }

  function navigation(
    source: DesktopOutput,
    get: () => DesktopChoices | undefined,
  ): BrowserDesktops {
    function links(front: string | undefined) {
      revision()
      const choices = get()
      if (!choices || source.lifetime.aborted) return []
      const { targets, moves } = choices.links(front)
      return targets.map((target, index) => linkTo(source, target, front, moves?.[index]?.move))
    }
    return { id: source.id, links, dismissPanels: host.dismissPanels }
  }

  const desktops = navigation(wm.outputs.main, () => group.main)
  const view = main.ownerDocument.defaultView
  if (!view || typeof view.open !== 'function') return desktops
  return {
    ...desktops,
    open(event) {
      if (!event.isTrusted || !active()) return
      const activation = view.navigator.userActivation
      if (activation && !activation.isActive) return
      void group.open()
    },
  }
}
