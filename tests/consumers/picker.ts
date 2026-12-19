import {
  WindowKind,
  WmCommandKind as Command,
  type PickerActions,
  type PickerParts,
  type WmViews,
  type WmCommand,
} from '../../src/wm'
import { button, mounts, run } from './tabs'

function counter(label: string) {
  const output = document.createElement('output')
  output.setAttribute('aria-label', label)
  output.value = '0'
  return output
}

function content(target: HTMLButtonElement) {
  const face = target.ownerDocument.createElement('span')
  face.className = 'picker-face'
  const text = target.ownerDocument.createElement('strong')
  face.append(text)
  target.append(face)
  return text
}

/** A host can launch immediately or offer a choice after the picker has closed. */
export function pickerExample(views: WmViews, signal: AbortSignal) {
  const requests = counter('Chooser requests')
  const retired = counter('Retired tiles')
  let calls = 0
  let disposed = 0
  let pending: PickerActions | undefined
  const quick = document.createElement('input')
  quick.type = 'checkbox'
  const quickLabel = document.createElement('label')
  quickLabel.append(quick, 'Open scratchpad directly')

  function add(id: string): WmCommand {
    if (mounts.has(id)) return { kind: Command.Focus, id }
    const client = document.createElement('article')
    client.textContent = id
    client.dataset.testid = id
    mounts.set(id, client)
    views.registerMount(id, client)
    return { kind: Command.AddWindow, id, title: id, windowKind: WindowKind.Terminal }
  }

  function more() {
    const windows = ['Mail', 'Files', 'Clock'].map(add)
    run(...windows, { kind: Command.Focus, id: 'Tools' })
  }

  function dismiss() {
    pending = undefined
    choices.hidden = true
  }

  const choices = document.createElement('span')
  choices.hidden = true
  choices.append(
    button(
      'Start terminal',
      () => {
        pending?.newTerminal()
        dismiss()
      },
      signal,
    ),
    button(
      'Scratchpad',
      () => {
        if (!pending) return
        run(add('Scratchpad'))
        dismiss()
      },
      signal,
    ),
  )

  function retire() {
    retired.value = String(++disposed)
  }

  const picker: PickerParts = {
    gapPx: 12,
    card({ button, name, icon }) {
      const text = content(button)
      return {
        update({ label }) {
          text.textContent = `Pick ${label}`
          name.textContent = label
          icon.textContent = label.slice(0, 1)
        },
        dispose: retire,
      }
    },
    action: {
      label: 'Choose an app',
      mount({ button }) {
        const text = content(button)
        return {
          update(label) {
            text.textContent = label
          },
          dispose() {
            dismiss()
            retire()
          },
        }
      },
      activate(actions) {
        dismiss()
        requests.value = String(++calls)
        if (quick.checked) {
          run(add('Scratchpad'))
          return
        }
        pending = actions
        choices.hidden = false
      },
    },
  }
  const controls = [button('More windows', more, signal), quickLabel, requests, retired, choices]
  return { picker, controls }
}
