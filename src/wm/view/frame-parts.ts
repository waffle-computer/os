import type { WindowView } from '../engine/frame'
import type { FrameTargets } from '../sensors/parts'
import type { HostedKeys } from '../sensors/shortcuts'
import type { FrameBuilder, WmPartView } from './decoration'

export interface FrameNodes {
  readonly frame: HTMLElement
  readonly bar: HTMLElement
  readonly grips: HTMLElement
  readonly body: HTMLElement
  readonly mount: HTMLElement
  view: WindowView | null
  decoration: Decoration | null
  /** The same client element can be registered again before paint. */
  retired: boolean
  release?: () => void
}

/** A close retires input immediately. Its paint can stay through the exit fade. */
export class Decoration {
  readonly #owner = new AbortController()
  #part: WmPartView<WindowView> | null = null

  mount(nodes: FrameNodes, targets: FrameTargets, build: FrameBuilder, hosted: HostedKeys): void {
    const { bar, grips } = nodes
    const window = nodes.view!
    const { signal } = this.#owner
    const bind = targets.bind(window.id, nodes, signal)
    const part = build({
      bar,
      grips,
      window,
      bind,
      signal,
      keys: {
        label: (command) => hosted.label(command),
        scope: (element, options) => hosted.scope(element, options, signal),
      },
    })
    // The builder can synchronously retire its presentation.
    if (signal.aborted) return part.dispose()
    this.#part = part
    part.update(window)
  }

  update(view: WindowView): void {
    this.#part?.update(view)
  }

  retire(): void {
    this.#owner.abort()
  }

  dispose(): void {
    this.retire()
    const part = this.#part
    this.#part = null
    part?.dispose()
  }
}

export function releaseDecoration(nodes: FrameNodes): void {
  const { decoration } = nodes
  if (!decoration) return
  nodes.decoration = null
  decoration.dispose()
  // A failed or partial mount may never have supplied a disposer.
  nodes.bar.replaceChildren()
  nodes.grips.replaceChildren()
}
