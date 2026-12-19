import type { WindowRect } from '../contract'
import type { WindowView } from '../engine/frame'
import type { FrameBindings } from '../sensors/parts'
import type { HostedKeys, KeyScope, KeyScopeOptions } from '../sensors/shortcuts'

export interface WmPartView<Model> {
  update(model: Model): void
  dispose(): void
}

/** Every scope expires when this frame retires, even if its element lives longer. */
export interface FrameKeys extends Pick<HostedKeys, 'label'> {
  scope(element: HTMLElement, options: KeyScopeOptions): KeyScope
}

export interface FrameContext {
  /** Fixed title allocation and a separate slot for absolutely positioned grips. */
  readonly bar: HTMLElement
  readonly grips: HTMLElement
  readonly window: WindowView
  readonly bind: FrameBindings
  readonly keys: FrameKeys
  readonly signal: AbortSignal
}

export type FrameBuilder = (context: FrameContext) => WmPartView<WindowView>

/** Both rectangles are in the output strip's coordinates. Only permitted drops have a target. */
export interface DragHint {
  readonly outline: WindowRect
  readonly target: WindowRect | null
  readonly swap: boolean
  readonly slide: boolean
}

export type DragHintBuilder = (context: {
  readonly slot: HTMLElement
  readonly signal: AbortSignal
}) => WmPartView<DragHint | null>
