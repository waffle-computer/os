import type { ShellHost, ShellSlots, ShellParts } from '../../src/ui/host'
import type { FrameBuilder } from '../../src/wm'
import { modes } from './modes'
import { customPrompts } from './prompts'

const labelled: FrameBuilder = ({ bar, window }) => {
  const label = bar.ownerDocument.createElement('strong')
  label.dataset.client = window.id
  bar.append(label)
  return {
    update(current) {
      label.textContent = 'Client · ' + current.label
    },
    dispose: () => label.remove(),
  }
}

const controlsFailure = new Error('Failed controls')

function interrupt(
  host: ShellHost,
  slots: ShellSlots,
  custom: ShellParts,
  feedback: HTMLElement,
  retire: boolean,
) {
  const owner = new AbortController()
  let disposed = 0
  const broken =
    <Context>(build: (context: Context) => { dispose(): void }) =>
    (context: Context) => {
      const part = build(context)
      if (retire) owner.abort()
      return {
        update() {
          throw controlsFailure
        },
        dispose() {
          disposed++
          part.dispose()
        },
      }
    }
  const interrupted: ShellParts = {
    ...custom,
    emptyHint: broken(modes.emptyHint),
    consoleMode: broken(modes.consoleMode),
  }
  try {
    host.attach(slots, interrupted, owner.signal)
  } catch (error) {
    feedback.textContent = String(error) + ' / disposed ' + disposed
  }
}

/** Controls outside the borrowed area survive both presentations. */
function present(host: ShellHost, initial: ShellSlots, parts: ShellParts, signal: AbortSignal) {
  let slots = initial
  const doc = slots.status.ownerDocument
  const controls = doc.createElement('aside')
  const feedback = doc.createElement('span')
  feedback.setAttribute('aria-label', 'Host outcome')
  Object.assign(controls.style, { position: 'fixed', bottom: '64px', right: '0', zIndex: '9999' })
  const custom = { ...parts, ...modes, frame: labelled, prompts: customPrompts }
  let active = new AbortController()
  let view = host.attach(slots, parts, active.signal)

  function add(name: string, action: () => void) {
    const button = doc.createElement('button')
    button.textContent = name
    button.addEventListener('mousedown', (event) => event.preventDefault(), { signal })
    button.addEventListener('click', action, { signal })
    controls.append(button)
  }

  function attach(next: ShellParts) {
    const previous = view
    const status = initial.status.cloneNode(false) as HTMLElement
    const touchKeys = initial.touchKeys.cloneNode(false) as HTMLElement
    slots.status.replaceWith(status)
    slots.touchKeys.replaceWith(touchKeys)
    slots = { status, touchKeys }
    active = new AbortController()
    view = host.attach(slots, next, active.signal)
    previous.dispose()
  }

  add('Detach shell', () => active.abort())
  add('Dispose shell', () => view.dispose())
  add('Stock shell', () => attach(parts))
  add('Custom shell', () => attach(custom))
  add('Mixed shell', () => attach({ ...parts, topBar: modes.topBar, emptyHint: modes.emptyHint }))
  const editor = doc.createElement('input')
  editor.setAttribute('aria-label', 'Notebook')
  controls.append(editor)
  add('Duplicate shell', () => {
    try {
      host.attach(slots, custom)
    } catch (error) {
      feedback.textContent = String(error)
    }
  })
  const broken: ShellParts = {
    ...custom,
    prompts(context, lifetime) {
      custom.prompts(context, lifetime)
      throw new Error('Declined setup')
    },
  }
  add('Fail setup', () => {
    try {
      host.attach(slots, broken)
    } catch (error) {
      feedback.textContent = String(error)
    }
  })
  add('Fail controls', () => interrupt(host, slots, custom, feedback, false))
  add('Retire controls', () => interrupt(host, slots, custom, feedback, true))
  add('Start twice', () => {
    feedback.textContent = host.start() === host.start() ? 'Joined startup' : 'Started twice'
  })
  add('Shut down', () => {
    const stopping = host.shutdown()
    if (stopping !== host.shutdown()) throw new Error('Second shutdown')
    void stopping.then(
      () => {
        controls.replaceChildren('Host stopped')
      },
      (error) => {
        controls.replaceChildren(String(error))
      },
    )
  })
  controls.append(feedback)
  doc.body.append(controls)
  let failures = 0
  return (cause: unknown) => {
    failures++
    const expected = cause === controlsFailure
    feedback.textContent = expected ? 'Controls failure ' + failures : 'Unexpected failure'
    attach(custom)
  }
}

export function shell() {
  let recover: ReturnType<typeof present>
  return {
    present(...args: Parameters<typeof present>) {
      recover = present(...args)
    },
    onPresentationError(cause: unknown) {
      recover(cause)
    },
  }
}
