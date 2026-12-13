import { Phase, type State } from './session/state'
import { checkContext, describe, HOME } from './session/storage'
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
const save = document.querySelector<HTMLButtonElement>('#save')!
const reset = document.querySelector<HTMLButtonElement>('#reset')!
let session: Session | undefined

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

function phaseText({ closing, releasing, phase }: State) {
  if (closing) return 'Closing workspace…'
  if (releasing) return 'Releasing workspace…'
  return labels[phase]
}

function render(state: State) {
  const { phase, releasing, resetFailed } = state
  document.querySelector('#phase')!.textContent = phaseText(state)
  document.querySelector('#message')!.textContent = state.message ?? ''
  document.querySelector('#storage')!.textContent = storageText(state)
  document.querySelector('#error')!.textContent = state.saveError ?? ''
  const open = phase === Phase.Ready || phase === Phase.Running
  retry.hidden =
    Boolean(state.closing) ||
    Boolean(resetFailed) ||
    (phase !== Phase.Closed && phase !== Phase.Busy && phase !== Phase.Failed)
  retry.textContent = phase === Phase.Closed ? 'Reopen' : 'Retry'
  take.hidden = phase !== Phase.Busy
  close.hidden = Boolean(releasing) || (!open && !resetFailed)
  reset.hidden = close.hidden
  save.hidden = Boolean(releasing) || !open
}

async function boot() {
  render({ phase: Phase.Booting })
  try {
    checkContext(globalThis.isSecureContext, globalThis.crossOriginIsolated, self === top)
    const app = await import('./session/browser')
    session = app.session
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
close.onclick = () => void session?.close()
save.onclick = () => void session?.checkpoint()
reset.onclick = () => {
  if (confirm(`Delete everything in ${HOME}? This cannot be undone.`)) void session?.resetHome()
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) void session?.checkpoint()
})
void boot()
