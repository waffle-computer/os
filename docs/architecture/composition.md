# Mount a window manager

Use `src/wm/core` for commands, effects, layout, snapshots and the frame clock. It runs under Bun without a document. A host that draws its own windows can use this entry alone. See the [tab strip](../../tests/consumers/tabs.ts) and its [entry point](../../tests/consumers/tabs-only.ts).

`src/wm` re-exports the core and adds the browser binding, input helpers and hosted shortcuts. Import `src/wm/wm.css` for the built-in frames and phone picker. Both entries leave startup to the caller.

## Show a window

This example runs from a module at the repository root. Pass a positioned stage with a size and a client element you own. The example uses a single window and a fixed viewport. A host that resizes the stage sends `SetViewport` with the new metrics.

```ts
import {
  MAIN_OUTPUT,
  WmCommandKind as Command,
  WindowKind,
  WmEngine,
  WmViews,
  type FrameClock,
} from './src/wm'
import './src/wm/wm.css'

export function showNotes(stage: HTMLElement, notes: HTMLElement) {
  const lifetime = new AbortController()
  const clock: FrameClock = {
    requestFrame: (draw) => requestAnimationFrame(draw),
    cancelFrame: (handle) => cancelAnimationFrame(handle),
  }
  const noop = () => {}
  const id = 'notes'
  const engine = new WmEngine(
    {
      configure: noop,
      focusChanged: noop,
      focusRefreshed: noop,
      closeRequested: close,
      layerDismissed: noop,
      arranged: (report) => views.arranged(report),
    },
    { clock, titleBarHeightPx: 44 },
  )
  const views: WmViews = new WmViews({
    engine,
    clock,
    client: () => null,
    onNewTerminal: noop,
    onToggleConsole: noop,
    onToggleOverview: () => views.toggleOverview(),
    onLayoutApplied: noop,
    onWindowHeld: noop,
  })
  const parts = { footer: { height: () => 0, picture: () => null, cover: noop } }
  const output = views.attachOutput(MAIN_OUTPUT, stage, lifetime.signal)
  const presentation = new AbortController()
  const keys = output.present(parts, presentation.signal)
  views.registerMount(id, notes)
  engine.run([{ kind: Command.AddWindow, id, title: 'Notes', windowKind: WindowKind.Terminal }])
  engine.frame.flush()

  function close() {
    engine.run([{ kind: Command.RemoveWindow, id }])
    views.unregisterMount(id, notes)
  }

  return { engine, output, parts, keys, presentation, lifetime, close }
}
```

The window uses a terminal's focus and sizing rules with host content. A real Wayland host also handles configure, focus, close and layer effects. [ShellWm](../../src/ui/shell/wm.ts) shows that wiring.

## Size the client area

Choose `titleBarHeightPx` once when constructing the engine. The value is a positive integer in CSS pixels and includes the separator. The default is 32. The [switching example](../../tests/consumers/tabs.ts) uses 44 and keeps it when the host replaces the presentation. `WindowView.titleBarHeightPx` gives the actual height to draw. Fullscreen, Console mode and phone windows have no title. A short tile leaves the last pixel for the client, so a one-pixel tile has no title either. The title grows back with the tile.

Pass `contentConstraints` in client pixels to `AddWindow` and `UpdateWindow`. A missing field keeps the current limit. Zero restores the default. The engine converts these limits to floating frame sizes and stores floating rectangles in frame pixels. A floating window always reserves the full title and at least one client pixel, including when restored from a smaller frame. During a resize the size requested in a configure can differ from the last committed size on the screen.

The outline sits outside the Wayland client. In Floating, resize grips take the outer 6 px of input along the sides and bottom. The client still paints there. The upper grips stay inside the title. On a one-pixel title, drag the middle to move the window or take either corner to resize it from above. Maximized windows have no grips.

## Replace or release

```ts
const app = showNotes(stage, notes)
app.presentation.abort()
const replacement = new AbortController()
const keys = app.output.present(app.parts, replacement.signal)
// At shutdown
app.close()
app.lifetime.abort()
```

- `views.attachOutput(id, root, signal)` reserves an output ID on its engine and a document across browser bindings. It returns a `WmOutput`. A second attachment to either fails before installing elements or listeners.
- `output.present(parts, signal)` draws the latest frame and returns that presentation's `HostedKeys`. Register scoped commands through its dispatcher. `addKeymap` returns an early removal function. Abort removes the remaining tables and the document's dispatcher. The footer supplies its height, an optional inert picture and a callback to cover or uncover the original.
- Aborting the presentation releases input, cancels motion, uncovers the footer and closes the picker. A drag makes no drop. An accepted resize ends at the last applied size, even when the first resizing frame triggered the abort. The retained layer stays hidden and inert while it follows placement. Its clients keep their mounts.
- The host can abort inside `onWindowHeld` or a footer callback. A replacement can draw as soon as `abort()` returns. It ignores the old press and its trailing click. Keyboard activation and new presses work immediately.
- `views.placeOf(id)` flushes the pending frame and returns the mount’s page coordinates at the current scroll position (`now`) and at the end of the scroll (`atRest`). The output tracks both while the presentation is absent. Popups hide with the layer and return when the host presents it again.
- Aborting the output also ends its presentation, removes the layer and detaches mounts. The engine and windows survive. Use the same signal for both lifetimes if they always end together. Overlapping presentations and already aborted signals are rejected.
- Register each element before `AddWindow`. After `RemoveWindow`, pass the original element to `unregisterMount(id, element)`. Late cleanup for a different element with the same ID leaves the replacement alone.

A custom view subscribes to `engine.frame` with its own signal, then draws `engine.frame.get()` once. Ordinary writes share the next animation frame. An explicit `flush()` can deliver changes synchronously several times in one tick. Render the supplied frame and send commands from actions. The engine accepts one follow-up batch from effects. It rejects commands from effects of that follow-up.

The [switching example](../../tests/consumers/switch.ts) releases the whole output to lend the same clients to tabs, then attaches the phone picker. Only the browser tests build these examples. Switching presentation sends no `AttachOutput`, `MoveToOutput` or `DetachOutput` command. Those commands change which logical outputs exist and where windows live.
