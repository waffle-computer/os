import { LayerKind, type FrameBuilder, type WindowView, type WmPartView } from '../wm'
import { defaultFrame } from '../wm/defaults'
import type { ConfirmLayers } from './confirm-bar'
import type { DesktopParts } from './host'
import type { ShellWm } from './shell/wm'
import type { StageBinding, StageContext } from './stage'

/** Escape dismisses the question without taking keyboard focus from the client. */
export function confirmLayers(wm: ShellWm): ConfirmLayers {
  return {
    open: (id) =>
      wm.openLayer({
        id,
        kind: LayerKind.Confirm,
        parentId: null,
        connectionGen: null,
        holdsFocus: false,
        dismissOnEscape: true,
        dismissOnOutside: false,
      }),
    close: (id) => wm.engine.afterRun(() => wm.closeLayer(id)),
  }
}

type Frame = WmPartView<WindowView>

function guardUpdates(part: Frame, binding: StageBinding): Frame {
  return {
    update(model) {
      const { enabled } = binding
      try {
        part.update(model)
      } catch (error) {
        if (!enabled) throw error
        if (!binding.signal.aborted) binding.fail(error)
      }
    },
    dispose: () => part.dispose(),
  }
}

/** Initial setup errors belong to attach. A later failed decoration retires only its binding. */
function frameBuilder(build: FrameBuilder, binding: StageBinding): FrameBuilder {
  return (context) => {
    const { enabled } = binding
    try {
      return guardUpdates(build(context), binding)
    } catch (error) {
      if (!enabled) throw error
      if (!binding.signal.aborted) binding.fail(error)
      // The aborted frame has no remaining work except disposal.
      return { update() {}, dispose() {} }
    }
  }
}

export function presentWindows(
  wm: ShellWm,
  { roots, pageKeys }: StageContext,
  binding: StageBinding,
  { frame, dragHint, picker, animate }: DesktopParts,
): void {
  wm.present(
    {
      frame: frameBuilder(frame, binding),
      dragHint,
      picker,
      animate,
      footer: binding.keys,
      inputRoots: [roots.main],
      pageKeys,
    },
    binding.signal,
    frame === defaultFrame,
  )
}
