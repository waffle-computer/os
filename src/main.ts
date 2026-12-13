import { Phase, type State } from './session/state'
import { checkContext, describe } from './session/storage'
import type { Session } from './session/session'

const labels = {
  [Phase.Booting]: 'Opening workspace…',
  [Phase.Busy]: 'Workspace busy',
  [Phase.Ready]: 'Ready',
  [Phase.Running]: 'Running',
  [Phase.Resetting]: 'Resetting home…',
  [Phase.Failed]: 'Workspace unavailable',
  [Phase.Closed]: 'Closed',
}
const retry = document.querySelector<HTMLButtonElement>('#retry')!
const take = document.querySelector<HTMLButtonElement>('#take')!
const close = document.querySelector<HTMLButtonElement>('#close')!
const packages = document.querySelector<HTMLButtonElement>('#packages')!
const reset = document.querySelector<HTMLButtonElement>('#reset')!
let session: Session | undefined
let update: (() => void) | undefined

function storageText({ backend, defaults, storage }: State) {
  if (!backend || !defaults) return ''
  const details = [defaults.cwd, backend.toUpperCase()]
  const { usage, quota } = storage?.estimate ?? {}
  if (usage !== undefined) details.push(`${usage.toLocaleString()} bytes used`)
  if (quota !== undefined) details.push(`${quota.toLocaleString()} bytes quota`)
  if (storage?.persisted !== undefined)
    details.push(storage.persisted ? 'Persistent' : 'Best effort')
  return details.join(' · ')
}

function phaseText({ closing, releasing, phase, running, loading }: State) {
  if (closing) return 'Closing workspace…'
  if (releasing) return 'Releasing workspace…'
  if (running) return `Running ${running}`
  if (loading) return `Loading ${loading}`
  return labels[phase]
}

function render(state: State) {
  const { phase, releasing, resetFailed } = state
  document.querySelector('#phase')!.textContent = phaseText(state)
  document.querySelector('#message')!.textContent = state.message ?? ''
  const detail = storageText(state)
  document.querySelector('#usage')!.textContent = detail
  document.querySelector('#storage')!.textContent = state.backend?.toUpperCase() ?? ''
  document.querySelector('#error')!.textContent = state.saveError ?? ''
  const open = phase === Phase.Ready || phase === Phase.Running
  retry.hidden =
    Boolean(state.closing) ||
    Boolean(resetFailed) ||
    (phase !== Phase.Closed && phase !== Phase.Busy && phase !== Phase.Failed)
  retry.textContent = phase === Phase.Closed ? 'Reopen' : 'Retry'
  take.hidden = phase !== Phase.Busy
  document.querySelector('main')!.classList.toggle('active', open)
  close.hidden = !resetFailed
  reset.hidden = Boolean(releasing) || (!open && !resetFailed)
  packages.hidden = Boolean(releasing) || !open
  update?.()
}

async function boot() {
  render({ phase: Phase.Booting })
  try {
    checkContext(globalThis.isSecureContext, globalThis.crossOriginIsolated, self === top)
    const [app, ui] = await Promise.all([import('./session/browser'), import('./ui/desktop')])
    session = app.session
    update ??= ui.desktop(session)
    session.onChange = render
    await session.open()
  } catch (error) {
    render({
      phase: Phase.Failed,
      message: `${describe(error)} Open this page in its own HTTPS tab and retry.`,
    })
  }
}

retry.onclick = () => void boot()
take.onclick = () => void session?.takeOver()
document.addEventListener('visibilitychange', () => {
  if (document.hidden) void session?.checkpoint()
})
void boot()
