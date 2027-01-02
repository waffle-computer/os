import { MAIN_OUTPUT, WindowKind, type WmFrame } from '../wm'
import { Source, refused, type CommandContext, type OpenInput, type Outcome } from './contract'
import { Focus } from './window-actions'

const NO_TERMINAL = 'Could not open a terminal.'

export interface TerminalLauncher {
  canOpenTerminal(): boolean
  newTerminal(output: string, signal: AbortSignal): Promise<string | null> | void
}

/** Both presentations launch on the caller's output, and reuse the active workspace's shell. */
export function openTerminal(
  host: TerminalLauncher,
  frame: () => WmFrame,
  input: OpenInput,
  context: CommandContext,
): Outcome {
  if (input.path !== undefined) return refused('Terminal cannot open a path.')
  const output = input.output ?? context.output ?? MAIN_OUTPUT
  const { windows, outputs, focusedId } = frame()
  const local = outputs.get(output)
  if (!local || !context.current()) return refused(NO_TERMINAL)
  const available = host.canOpenTerminal()
  const matches = (id: string) => {
    const view = windows.get(id)
    return (
      view?.kind === WindowKind.Terminal &&
      view.output === output &&
      (!available || view.workspaceId === local.activeWorkspaceId)
    )
  }
  const existing = focusedId && matches(focusedId) ? focusedId : local.liveWindowIds.find(matches)
  if (existing && (!input.additional || (!available && context.source === Source.User))) {
    const target = context.source === Source.User ? existing : context.windowId(existing)
    return target ? context.dispatch(Focus, { target }) : refused(NO_TERMINAL)
  }
  if (!available) return refused(NO_TERMINAL)
  const opening = host.newTerminal(output, context.signal)
  const confirm = (id: string | null) => {
    if (!id || windows.has(id) || !context.current()) return refused(NO_TERMINAL)
    const mounted = frame().windows.get(id)
    if (mounted?.kind !== WindowKind.Terminal) return refused(NO_TERMINAL)
    const target = context.windowId(id)
    if (!target) return refused(NO_TERMINAL)
    return { ok: true, target, changed: true } as const
  }
  return opening ? opening.then(confirm, () => refused(NO_TERMINAL)) : confirm(frame().focusedId)
}
