import type { ShellWm } from '../ui/shell/wm'
import {
  ArrangeResultKind,
  DestinationKind,
  describeReport,
  OVERVIEW_LAYER,
  Refusal,
  WmCommandKind as Op,
  type PlaceCommand,
  type WindowView,
} from '../wm'
import type { Catalogue } from './catalogue'
import {
  Source,
  refused,
  type CommandContext,
  type FocusInput,
  type PlaceInput,
  type Result,
} from './contract'
import { Focus, List, Place } from './window-actions'
import { WindowNames } from './window-names'

type Windows = Pick<ShellWm, 'engine' | 'views'>
const STALE = 'That window is no longer available. Run waffle list to see open windows.'

function mounted({ views }: Windows, view: WindowView): boolean {
  const mount = views.mountOf(view.id)
  return mount !== undefined && views.registered(view.id, mount) === view.output
}

function focus(wm: Windows, view: WindowView, context: CommandContext): Result {
  const { engine, views } = wm
  const { windowId } = context
  const key = views.mountKey(view.id)
  const target = windowId(view.id)
  if (!target || !mounted(wm, view)) return refused(STALE)
  const blocked = engine.layers.some(
    (layer) => layer.holdsFocus && !layer.dismissOnOutside && layer.id !== OVERVIEW_LAYER.id,
  )
  if (blocked) return refused('Finish the current prompt before switching windows.')
  const before = engine.focusedId && windowId(engine.focusedId)
  engine.run(views.focusCommands(view))
  engine.frame.flush()
  if (key !== views.mountKey(view.id) || engine.focusedId !== view.id) return refused(STALE)
  return { ok: true, target, changed: before !== target, before, after: target }
}

function placementError(wm: Windows, view: WindowView, context: CommandContext) {
  if (!mounted(wm, view)) return STALE
  if (!view.visible)
    return `That window is hidden. Run waffle window focus ${context.windowId(view.id)}.`
}

function place(
  wm: Windows,
  names: WindowNames,
  view: WindowView,
  input: PlaceInput,
  context: CommandContext,
): Result {
  const { engine, views } = wm
  const { id, rect: before } = view
  const target = context.windowId(id)
  const key = views.mountKey(id)
  const error = placementError(wm, view, context)
  if (error) return refused(error)
  let { to } = input
  if (to.kind === DestinationKind.Beside) {
    const other = names.resolve(context, to.windowId)
    if (typeof other === 'string') return refused(other)
    const why = placementError(wm, other, context)
    if (why) return refused(why)
    to = { ...to, windowId: other.id }
  }
  const command: PlaceCommand = { kind: Op.Place, id, to }
  const reason = engine.check(command)
  if (reason === Refusal.AlreadyThere)
    return { ok: true, target, changed: false, before, after: before }
  if (reason) {
    const result = { kind: ArrangeResultKind.Refused, reason } as const
    return refused(describeReport({ command, result }, engine.frame.get()))
  }
  engine.run([command])
  engine.frame.flush()
  const after = engine.frame.get().windows.get(id)?.rect
  if (!after || views.mountKey(id) !== key) return refused(STALE)
  return { ok: true, target, changed: true, before, after }
}

export function registerWindows(
  registry: Pick<Catalogue, 'register'>,
  wm: Windows,
  apps: () => readonly string[],
  signal: AbortSignal,
) {
  const { engine } = wm
  const names = new WindowNames(wm, signal)
  const run = (input: FocusInput | PlaceInput, context: CommandContext): Result => {
    if (signal.aborted || context.signal.aborted || !context.current()) return refused(STALE)
    if (input.batch) {
      if (context.source !== Source.User) return refused('Only a gesture can send a window batch.')
      engine.run(input.batch)
      return { ok: true }
    }
    if (!engine.canRunImmediately) return refused('Try again after the current window action.')
    const view = names.resolve(context, input.target)
    if (typeof view === 'string') return refused(view)
    if ('to' in input) return place(wm, names, view, input, context)
    return focus(wm, view, context)
  }
  registry.register(List, () => ({ ok: true, ...names.list(apps()) }), signal)
  registry.register(Focus, run, signal)
  registry.register(Place, run, signal)
  return names.windowId
}
