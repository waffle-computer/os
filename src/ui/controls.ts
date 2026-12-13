import type { Session } from '../session/session'
import { Phase } from '../session/state'
import { describe } from '../session/storage'

const button = (id: string) => document.querySelector<HTMLButtonElement>('#' + id)!
const catalog = document.querySelector<HTMLDialogElement>('#catalog')!
const confirm = document.querySelector<HTMLDialogElement>('#confirm')!
const list = catalog.querySelector('ul')!
const error = catalog.querySelector('#install-error')!
const DELETE = 'delete'
const Load = { Ready: 'loaded', Loading: 'preparing', Failed: 'error' } as const
const POINTER = 'pointer'

function show(dialog: HTMLDialogElement, pointer: boolean) {
  dialog.classList.toggle(POINTER, pointer)
  dialog.showModal()
}

export function controls(session: Session, focus: () => void) {
  let decision: PromiseWithResolvers<boolean> | undefined

  function dismiss(dialog: HTMLDialogElement, remove = false) {
    dialog.close()
    if (dialog === confirm) decision?.resolve(remove)
    if (!remove) focus()
  }

  // Return focus in the gesture. The browser queues the dialog's close event
  // and can deliver the next keystroke to the toolbar before it fires.
  for (const dialog of [catalog, confirm]) {
    dialog.oncancel = (event) => {
      event.preventDefault()
      dismiss(dialog)
    }
    dialog.querySelector('form')!.onsubmit = (event) => {
      event.preventDefault()
      dismiss(
        dialog,
        event.submitter instanceof HTMLButtonElement && event.submitter.value === DELETE,
      )
    }
  }

  const reset = async (pointer = false) => {
    if (decision) return
    decision = Promise.withResolvers<boolean>()
    show(confirm, pointer)
    const remove = await decision.promise
    decision = undefined
    if (remove) await session.resetHome()
  }

  async function install(path: string) {
    error.textContent = ''
    const defaults = session.state.defaults
    try {
      await session.installProgram(path)
    } catch (reason) {
      if (defaults === session.state.defaults) error.textContent = describe(reason)
    }
  }

  function refresh() {
    const programs = session.listPrograms()
    const rows = programs.map(({ name, path, state }) => {
      const row = document.createElement('li')
      const label = document.createElement('code')
      label.textContent = name
      const action = document.createElement('button')
      action.textContent = state.kind === Load.Failed ? 'Retry' : 'Install'
      action.onclick = () => void install(path)
      action.disabled =
        session.state.phase !== Phase.Ready ||
        Boolean(session.state.loading) ||
        state.kind === Load.Loading
      row.append(label, state.kind)
      if (state.kind !== Load.Ready) row.append(action)
      return row
    })
    list.replaceChildren(...rows)
  }

  button('packages').onclick = (event) => {
    error.textContent = ''
    refresh()
    show(catalog, event.detail > 0)
  }
  button('reset').onclick = (event) => void reset(event.detail > 0)
  button('save').onclick = () => void session.checkpoint()
  button('end').onclick = button('close').onclick = () => void session.close()
  return {
    reset: () => reset(),
    update(active: boolean) {
      if (!active) {
        catalog.close()
        confirm.close()
        decision?.resolve(false)
        list.replaceChildren()
        return
      }
      if (catalog.open) refresh()
    },
  }
}
