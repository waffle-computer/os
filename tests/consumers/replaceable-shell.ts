import type { ShellHost, ShellSlots, ShellParts } from '../../src/ui/host'
import type { ControlBuilder } from '../../src/ui'
import { customPrompts } from './prompts'

type BreakControl = <Model, Bindings>(
  build: ControlBuilder<Model, Bindings>,
  when?: (model: Model) => boolean,
) => ControlBuilder<Model, Bindings>

interface Example<P extends ShellParts> {
  readonly custom: Partial<P>
  readonly mixed?: Partial<P>
  interrupt(parts: P, broken: BreakControl): P
}

const controlsFailure = new Error('Failed controls')

function interrupt<P extends ShellParts>(
  example: Example<P>,
  host: ShellHost<P>,
  slots: ShellSlots,
  custom: P,
  feedback: HTMLElement,
  retire: boolean,
) {
  const owner = new AbortController()
  let disposed = 0
  const broken: BreakControl = (build, when) => (context) => {
    const part = build(context)
    if (retire) owner.abort()
    return {
      update(model) {
        if (!when || when(model)) throw controlsFailure
        part.update(model)
      },
      dispose() {
        disposed++
        part.dispose()
      },
    }
  }
  const interrupted = example.interrupt(custom, broken)
  try {
    host.attach(slots, interrupted, owner.signal)
  } catch (error) {
    feedback.textContent = String(error) + ' / disposed ' + disposed
  }
}

/** Controls outside the borrowed area survive both presentations. */
function present<P extends ShellParts>(
  example: Example<P>,
  host: ShellHost<P>,
  initial: ShellSlots,
  parts: P,
  signal: AbortSignal,
) {
  let slots = initial
  const doc = slots.status.ownerDocument
  const controls = doc.createElement('aside')
  const feedback = doc.createElement('span')
  feedback.setAttribute('aria-label', 'Host outcome')
  Object.assign(controls.style, { position: 'fixed', bottom: '64px', right: '0', zIndex: '9999' })
  const custom = { ...parts, ...example.custom, prompts: customPrompts }
  let active = new AbortController()
  let view = host.attach(slots, parts, active.signal)

  function add(name: string, action: () => void) {
    const button = doc.createElement('button')
    button.textContent = name
    button.addEventListener('mousedown', (event) => event.preventDefault(), { signal })
    button.addEventListener('click', action, { signal })
    controls.append(button)
  }

  function attach(next: P) {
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
  if (example.mixed) add('Mixed shell', () => attach({ ...parts, ...example.mixed }))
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
  const broken: P = {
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
  add('Fail controls', () => interrupt(example, host, slots, custom, feedback, false))
  add('Retire controls', () => interrupt(example, host, slots, custom, feedback, true))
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

export function replaceableShell<P extends ShellParts>(example: Example<P>) {
  let recover: ReturnType<typeof present>
  return {
    present(host: ShellHost<P>, slots: ShellSlots, parts: P, signal: AbortSignal) {
      recover = present(example, host, slots, parts, signal)
    },
    onPresentationError(cause: unknown) {
      recover(cause)
    },
  }
}
