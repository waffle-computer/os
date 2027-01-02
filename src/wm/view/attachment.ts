import type { HostedKeys } from '../sensors/shortcuts'
import type { DragHintBuilder, FrameBuilder } from './decoration'
import type { CardFooter } from './card-frames'
import type { PickerParts } from './picker'

export interface WmParts {
  readonly picker: PickerParts
  readonly frame: FrameBuilder
  readonly dragHint: DragHintBuilder
  /** Extra roots for this presentation's controls, in addition to the stage. */
  readonly inputRoots?: readonly HTMLElement[]
  /** Accept shortcuts on the unfocused page itself. Off for embedded hosts. */
  readonly pageKeys?: boolean
  /** A presentation can opt out of window motion. System reduced motion always wins. */
  readonly animate?: () => boolean
  /** The screen under the output, which a phone's cards show under their window. */
  readonly footer: CardFooter
}

/** An output keeps its mounts between presentations. Its own signal ends both lifetimes. */
export interface WmOutput {
  /** End this attachment before discarding the entire document. The browser owns DOM removal.
   * Call before aborting the presentation or output. For reusable documents abort normally. */
  retireDocument(): void
  present(parts: WmParts, signal: AbortSignal): HostedKeys
}

export const DOCUMENT_RETIRED = Symbol('document-retired')

type Presenter = Pick<WmOutput, 'present'>

// Independent WmViews can share an engine or reach the same document.
const documents = new WeakMap<Document, AbortController>()
const outputs = new WeakMap<object, Map<string, AbortController>>()

function lifetime(parent: AbortSignal): AbortController {
  parent.throwIfAborted()
  const owner = new AbortController()
  parent.addEventListener('abort', () => owner.abort(), { once: true, signal: owner.signal })
  return owner
}

export function attach(
  engine: object,
  id: string,
  doc: Document,
  signal: AbortSignal,
  mount: (signal: AbortSignal) => Presenter,
): WmOutput {
  const ids = outputs.get(engine) ?? new Map<string, AbortController>()
  if (ids.has(id) || documents.has(doc)) throw new Error('Output or document already attached')
  const owner = lifetime(signal)
  outputs.set(engine, ids)
  ids.set(id, owner)
  documents.set(doc, owner)
  const release = () => {
    if (ids.get(id) === owner) ids.delete(id)
    if (documents.get(doc) === owner) documents.delete(doc)
  }
  try {
    const output = mount(owner.signal)
    owner.signal.throwIfAborted()
    owner.signal.addEventListener('abort', release, { once: true })
    return { present: output.present, retireDocument: () => owner.abort(DOCUMENT_RETIRED) }
  } catch (error) {
    owner.abort()
    release()
    throw error
  }
}

/** Reserve before calling the view. A failed first render must release the sensors too. */
export function presentations(
  output: AbortSignal,
  bind: (parts: WmParts, signal: AbortSignal) => HostedKeys,
): Presenter {
  let active: (() => void) | null = null
  output.addEventListener('abort', () => active?.(), { once: true })
  return {
    present(parts, signal) {
      output.throwIfAborted()
      if (active) throw new Error('Output already presented')
      signal.throwIfAborted()
      const owner = new AbortController()
      // Keep the slot through teardown, even if the first render is still on the stack.
      const release = () => {
        if (owner.signal.aborted) return
        owner.abort()
        if (active === release) active = null
      }
      active = release
      signal.addEventListener('abort', release, { once: true, signal: owner.signal })
      try {
        const keys = bind(parts, owner.signal)
        owner.signal.throwIfAborted()
        return keys
      } catch (error) {
        release()
        throw error
      }
    },
  }
}
