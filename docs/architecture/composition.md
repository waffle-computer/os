# Mount a window manager

Desktop uses this window manager. For a text-only Console, [create a shell host](#keep-a-shell-running-across-view-changes) with `consoleTarget`.

Use `src/wm/core` for commands, effects, layout, snapshots and the frame clock. It runs under Bun without a document. A host that draws its own windows can use this entry alone. See the [tab strip](../../tests/consumers/tabs.ts) and its [entry point](../../tests/consumers/tabs-only.ts).

`src/wm` re-exports the core and adds the browser binding, input helpers and hosted shortcuts. Import `src/wm/wm.css` for the frame slots, input rules and phone picker. The stock title, grips, drag marks and picker contents use `src/wm/defaults` and `src/wm/defaults.css`. These entries leave startup to the caller.

## Show a window

This example runs from a module at the repository root. Pass a positioned stage with a size and a client element you own. The example uses a single window and a fixed viewport. A host that resizes the stage sends `SetViewport` with the new metrics.

If a row of touch keys takes space below the stage, include it in the viewport height and report its height in `keyboardInsetBottom`. When focus shows or hides the row, the window stays under the pointer and the drop uses the updated work area. Resizing the desktop itself still cancels the drag.

```ts
import {
  MAIN_OUTPUT,
  WmCommandKind as Command,
  WindowKind,
  WmEngine,
  WmViews,
  type FrameClock,
  type FrameBuilder,
} from './src/wm'
import { defaultGrips, defaultWindowParts } from './src/wm/defaults'
import './src/wm/wm.css'
import './src/wm/defaults.css'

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
    onToggleOverview: () => views.toggleOverview(),
    onLayoutApplied: noop,
    onWindowHeld: noop,
  })
  const parts = {
    ...defaultWindowParts,
    footer: { height: () => 0, picture: () => null, cover: noop },
  }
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

Choose `titleBarHeightPx` once when constructing the engine. The value is a positive integer in CSS pixels and includes the separator. The default is 32. The [switching example](../../tests/consumers/tabs.ts) uses 44 and keeps it when the host replaces the presentation. `WindowView.titleBarHeightPx` gives the actual height to draw. Fullscreen and phone windows have no title. A short tile leaves the last pixel for the client, so a one-pixel tile has no title either. The title grows back with the tile.

Pass `contentConstraints` in client pixels to `AddWindow` and `UpdateWindow`. A missing field keeps the current limit. Zero restores the default. The engine converts these limits to floating frame sizes and stores floating rectangles in frame pixels. A floating window always reserves the full title and at least one client pixel, including when restored from a smaller frame. During a resize the size requested in a configure can differ from the last committed size on the screen.

The outline sits outside the Wayland client. In Floating, the stock resize grips take the outer 6 px of input along the sides and bottom. The client still paints there. The upper grips stay inside the title. On a one-pixel title, drag the middle to move the window or take either corner to resize it from above. Maximized windows have no grips.

## Replace the title

A `FrameBuilder` mounts once for each window in the presentation. The window manager keeps its positioning box and client mount. Append controls to `bar` and absolutely positioned handles to `grips`. Each handle uses the window box as its containing block. The manager controls title height, client placement and transforms. It hides the grips when resizing is unavailable. Use an inset shadow for the separator. A top or bottom border can push the client down when the title is one pixel tall.

```ts
const myFrame: FrameBuilder = (context) => {
  const { bar, bind } = context
  const doc = bar.ownerDocument
  const label = doc.createElement('strong')
  const close = doc.createElement('button')
  close.type = 'button'
  close.style.cssFloat = 'inline-end'
  close.textContent = 'Close'
  bar.append(label, close)
  bind.title(bar)
  bind.close(close)
  const removeGrips = defaultGrips(context)
  return {
    update(view) {
      label.textContent = view.label
      close.setAttribute('aria-label', `Close ${view.label}`)
    },
    dispose() {
      removeGrips()
      label.remove()
      close.remove()
    },
  }
}
```

The builder receives `window` at mount. Its returned view gets one immediate `update(window)`, then another when the record changes. Use `signal` to stop listeners as soon as the window retires. Its decoration can remain visible through an exit fade. The manager calls `dispose()` once when it removes the decoration. A new presentation sees the latest record even if the window changed while hidden.

Bind committed refs wherever the framework creates them. Each call returns a function that removes that one binding. A second role on the same element or a ref outside its assigned slot fails. The innermost role wins, including on a button's icon. A pending drag needs the original registration and mount through pickup. Rebinding the same element ends the old press.

| Binding                                                                  | Result                                                                                    |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `bind.title(element)`                                                    | Press to focus, drag to move and double-click to maximize or restore.                     |
| `bind.control(element)`                                                  | A native field, button or group keeps its own editing, activation and DOM focus.          |
| `bind.maximize(button)`, `bind.fullscreen(button)`, `bind.close(button)` | A click runs the window action. Use native buttons for keyboard activation.               |
| `bind.edge(handle, ResizeEdge.Right)`                                    | Resize from the named side or corner. The pointer sensor owns capture and final movement. |

The [alternate frames](../../tests/consumers/frames.ts) show a custom title with stock grips, a nested right grip and a replacement `dragHint`. The latter mounts once with an inert `slot` and an abort signal. It receives `null` at rest. While dragging a column or tile it gets the original `outline`, the permitted `target` or `null`, whether dropping would `swap`, and whether the hint may `slide`. Draw the rectangles in strip coordinates. The manager already accounted for scrolling and the visible edges. The existing drag clock drives these changes. Keep layout reads and extra animation loops out of the painter.

## Customize the phone picker

Pass `picker` to `output.present` with the other parts. To keep the stock contents and change the spacing or motion, import `defaultPicker` and replace the call to `output.present` in `showNotes` with the following setup.

```ts
import { CardLook, PickerMotion, type PickerParts } from './src/wm'
import { defaultPicker } from './src/wm/defaults'

const picker: PickerParts = { ...defaultPicker, gapPx: 12, motion: PickerMotion.Instant }
views.setCardLook(CardLook.SideBySide)
const keys = output.present({ ...parts, picker }, presentation.signal)
```

The gap applies between cards in the open strip. A negative gap overlaps them. Each time the size or look changes, the picker checks that the gap is finite, each neighbor exposes at least one CSS pixel past the browser's edge guard after overlap and the tucked cards stay in order. If any check fails it uses that look's preset. Omit `motion` or use `PickerMotion.System` for springs. Reduced motion and `Instant` both settle immediately. A held card still follows the pointer and scrolls the strip near an edge.

The [custom picker](../../tests/consumers/picker.ts) supplies both builders. Use `card({ button, icon, name, signal })` to add non-interactive content to the button over the live client and the two title slots. The returned view gets the current `WindowView` immediately and each time the record changes. Render labels as text. The picker owns the accessible name, tab order, hit area and motion. It aborts the signal and calls `dispose()` when the window leaves, phone layout ends or the presentation stops. Reusing a window ID after unregistering its mount creates a fresh card. If a builder or its first update throws, the picker releases the new parts from that frame and can retry on the next frame change.

The trailing tile has no window ID. Give `action` a label and a `mount({ button, signal })` builder that returns a view for that label. Handle a tap, Enter or Space in `activate(actions)`. The picker calls it once before dismissal, so a window opened there can zoom from the tile. The default calls `actions.newTerminal()`. A host can instead show its own chooser and call the action later while the tile is still mounted. Let the picker handle clicks on nested content and suppress clicks after a drag.

## Replace or release

```ts
const app = showNotes(stage, notes)
app.presentation.abort()
const replacement = new AbortController()
const keys = app.output.present({ ...app.parts, frame: myFrame }, replacement.signal)
// At shutdown
app.close()
app.lifetime.abort()
```

- `views.attachOutput(id, root, signal)` reserves an output ID on its engine and a document across browser bindings. It returns a `WmOutput`. A second attachment to either fails before installing elements or listeners.
- `output.present(parts, signal)` draws the latest frame and returns that presentation's `HostedKeys`. Pass a frame, drag hint, picker and footer. Import `defaultFrame`, `defaultDragHint` or `defaultPicker` to keep an individual stock part. The footer supplies its height, an optional inert picture and a callback to cover or uncover the original.
- Aborting the presentation releases input, cancels motion, uncovers the footer and closes the picker. A drag makes no drop. An accepted resize ends at the last applied size, even when the first resizing frame triggered the abort. The retained layer stays hidden and inert while it follows placement. Its clients keep their mounts.
- The host can abort inside `onWindowHeld` or a footer callback. A replacement can draw as soon as `abort()` returns. It ignores the old press and its trailing click. Keyboard activation and new presses work immediately.
- `views.placeOf(id)` flushes the pending frame and returns the mount’s page coordinates at the current scroll position (`now`) and at the end of the scroll (`atRest`). The output tracks both while the presentation is absent. Popups hide with the layer and return when the host presents it again.
- Aborting the output also ends its presentation, removes the layer and detaches mounts. The engine and windows survive. Use the same signal for both lifetimes if they always end together. Overlapping presentations and already aborted signals are rejected.
- Register each element before `AddWindow`. After `RemoveWindow`, pass the original element to `unregisterMount(id, element)`. Unregistering ends frame input and shortcuts immediately. After flushing the removal, call `afterWindowExit(element, dispose)` to keep client content visible until the frame detaches. The callback runs immediately when there is no exit. Stop input and close the process independently. Late cleanup for a different element with the same ID leaves the replacement alone.

A custom view subscribes to `engine.frame` with its own signal, then draws `engine.frame.get()` once. Ordinary writes share the next animation frame. An explicit `flush()` can deliver changes synchronously several times in one tick. Render the supplied frame and send commands from actions. The engine accepts one follow-up batch from effects. It rejects commands from effects of that follow-up.

The [switching example](../../tests/consumers/switch.ts) releases the whole output to lend the same clients to tabs, then attaches the phone picker. Only the browser tests build these examples. Switching presentation sends no `AttachOutput`, `MoveToOutput` or `DetachOutput` command. Those commands change which logical outputs exist and where windows live.

## Move a terminal between desktops

In Desktop mode, choose **Waffle OS → Open desktop**. In the Waffle menu, **Show Desktop 2** switches browser windows and **Move terminal to Desktop 2** sends the front terminal there. Use **Move terminal to Main desktop** to bring it back. Closing the second window also returns its terminals to Main. Keep Main open while you work.

Each browser window has its own workspaces and layout. Use the command bar in that window to change the layout. A follower can move a shared terminal between windows. Only the local session offers **New terminal**.

On a phone, choose **Settings → Desktop → Window picker** or search the command bar for **Stacked**, **Side by side** or **Overlapping**. The selected style stays in effect on later visits.

You can also drag a terminal by its title. Move the pointer across each desktop so the browser can report where it sits on screen. The outline appears when the window manager can identify one destination. Floating keeps the point you grabbed within the available work area. Scroll and Tile place the terminal with their usual layout rules. Escape cancels the move. If the browser hides coordinates or the windows overlap at the drop point, use the Waffle menu. The stock launcher and toolbar supplied to alternate presenters use **Open desktop** and **Move to…** for the same actions.

### Replace the desktop controls

Bind a launcher button to `bind.openDesktop(button)`. The launcher closes first and opens the window during the same activation. The top bar and empty hint builders run once per desktop. Create elements with `slot.ownerDocument`. Use `model.secondaryName` to label a secondary and omit the main launcher and clipboard controls there. New terminal and layout controls act on their own desktop.

Each entry in `model.destinations`, when present, has an `id`, a `name` and a `move()` action. Render the current list and discard old actions when it changes. An action only applies to the terminal mount and destination it was created for. The optional `dragHint` describes how to make a drag available. The [alternate controls](../../tests/consumers/modes.ts) use buttons for the same destinations as the stock chooser.

### Connect a second output

Use one engine and one `WmViews`. Dispatch `AttachOutput` for the new desktop, then call `views.attachOutput` and `output.present` in its document. The `onNewTerminal` callback receives the output ID. The phone picker belongs to Main. [Wayland transfers](../../src/ui/wayland-transfer.ts) require a live compositor and an eligible surface on the same Desktop session. A following tab receives only terminal grants.

- Supply `readViewport` for each output. An `OutputViewport` describes its visible area, document lifetime, revision and measured position with error bounds. Return an uncertain placement until you can map both axes. Invalidate measurements when the window moves or the viewport changes. CSS coordinates and canvas pixel density are separate.
- Use `canTransfer` to check the exact client and mount. On a confirmed drop, `onOutputDrop` receives an `OutputDrop`. Its `corner` is in the destination's CSS pixels or `null` for automatic placement. The preview never owns input.
- Prepare the new presentation in a concealed, measurable mount. Recheck `drop.valid()` before unregistering the original. Pass that element to `views.unregisterMount(id, original)`. Dispatch `MoveToOutput` and any floating placement together, flush the frame, register the new element and call `views.refreshMount(id, element)`. Reveal only after the live client has painted at its final size. A newer selection or edit keeps focus.
- When a document disappears, call `output.retireDocument()` before aborting either binding signal. It leaves the focused subtree intact during page exit. Retire input and unregister each expected old mount. Dispatch `DetachOutput` once, flush the frame, then register and refresh the replacements on Main. If unregistration or refresh returns false, recheck which client owns the mount before continuing. Use the ordinary output signal to dispose a view in a document that stays open.

The [stock shell](../../src/ui/terminal-transfer.ts) keeps one terminal and process through each move. The [browser tests](../../tests/e2e/multi-desktop.spec.ts) check the same shell variable, process ID, pixels and keyboard input after each crossing.

## Keyboard and focus

The second argument of `focusChanged` and `focusRefreshed` tells you whether a focus command selected that client. Always keep the logical selection current. When a client opens or closes automatically, preserve focus in an outside editor. An explicit selection such as a title press can bring typing back into the selected client. Removing a client also retires its focus request, even if another client takes the same ID in that batch. An automatic fallback or a layer taking focus reports `false` for the second argument.

Shortcuts work inside the stage, extra `inputRoots`, registered elements of open layers and hosted scopes. Use `pageKeys: true` when the application owns the otherwise unfocused page. This admits keys aimed directly at the body or document element. Other fields on the page keep their own keys. Pressing outside still dismisses an open menu. Escape can finish a drag even if DOM focus stayed elsewhere.

Call `keys.scope(element, { context, bindings, commands }, signal?)` on the returned `HostedKeys`. A scope adds a child focus node to the existing dispatcher. Its bindings apply only when that node has focus, even if another scope uses the same context and command. `scope.attach(other)` returns an early removal function for another element. `scope.dispose()` removes the node, ties and table together. The signal or presentation ending does the same. For a control in a frame, `context.keys.scope(element, options)` automatically uses that frame's signal. Use `keys.label(command)` for platform labels. Use `keys.addKeymap(entries)` for shared remaps. It returns a function that removes them.

A host control may have DOM focus while a Wayland window stays selected. `KeyboardClient.acceptsInput(target)` admits new presses at that client's focused surface or IME field. The compositor uses the same check for copy and paste. Its tracker matches releases of already delivered keys across focus changes and releases held keys on blur. Locked Escape still goes to the locked client.

## Present host prompts and status

A shell can keep running while its confirmation controls change. Both targets use `defaultPrompts` from `src/ui/shared-defaults`. The [alternate presenter](../../tests/consumers/prompts.ts) replaces the bar and the live status text, then mounts the stock controls again. Both receive the same `PromptContext`. The context gives the presenter access to the current choices and status. It needs no session handle.

```ts
import { mountPrompts, type PromptPresentation } from './src/ui'
import { defaultPrompt } from './src/ui/shared-defaults'

export const prompts: PromptPresentation = (context, signal) => {
  mountPrompts(context.bar, context, defaultPrompt, signal)
  context.status.subscribe(({ text }) => {
    context.statusElement.textContent = text
  }, signal)
}
```

Pass a `PromptBuilder` in place of `defaultPrompt` to supply your own controls. Insert a root in `parent` before `before` and return `{ root, update, dispose }`. Use a non-interactive root that can take focus, with native buttons inside it. The builder receives a signal for its listeners. Remove only the elements you created on disposal.

- `update(prompt)` runs immediately and when the visible prompt changes. Hide the root for `null`. Render `title`, `detail` and action labels as text. Show only the supplied actions, respect `primary` and `danger`, and call the corresponding `onClick` on explicit activation. A retained callback expires when its prompt or presenter changes. Check `prompt.isCurrent()` before deferred painting.
- The binding handles `takeFocus` and shortcuts through the target's hosted keys. Use the shell's own parent so fields outside it keep focus. Recovery can take Enter or R at the root. The host passes `pageKeys` to the presenter and the shortcut dispatcher. Enter and Space on buttons use native activation. Keep destructive controls out of autofocus and shortcuts.
- `status.get()` returns the latest text and optional title suffix. `subscribe(listener, signal)` delivers the current value immediately and subsequent changes until abort. The page owns the document title.
- Abort the binding's signal or call the returned `dispose()` before attaching another presenter. Use a separate signal for each mount and release it when the containing presentation ends. Overlapping bindings are rejected. The new controls get the current status and any outstanding banner, even if the guest has been quiet.

For a headless host, keep one `ConfirmBar` and one `StatusLine`. Supply the bar with layer open and close operations and forward dismissed layer IDs to `handleLayerDismissed`. Its `attach` takes a builder returning `update` and `dispose`. A live `request` owns the Escape layer. Overlap rejects with `EBUSY`. Escape, caller abort, detachment and a missing responder decline the request. The latest deferred banner returns after settlement.

`Recovery` uses the same bar. After a failed reset, Escape retires the question but leaves Retry reset and Close session available. Only the latter closes the session. An action checks the presentation and the current failure object before any console change. Session owns retries, storage validation, saving and navigation. Reattaching never repeats an accepted action.

### Keep a shell running across view changes

Choose the target before importing its implementation. [Startup](../../src/main.ts) calls [`startPage(target, options?)`](../../src/ui/page.ts) with [`consoleTarget`](../../src/ui/console.ts) or [`desktopTarget(presentation?, options?)`](../../src/ui/desktop.ts). It supplies the Solid presentation for Desktop. Pass no presentation to use the stock Desktop controls.

For your own page, call [`createShellHost`](../../src/ui/host.ts) once. The host keeps the session and the selected stage alive. A view owns replaceable controls, keyboard bindings and viewport listeners. Keep the host outside the component that your framework replaces.

Pass four stable elements from the same document. The stage is a direct child of `main`. The console sits inside the stage and contains the terminal mount. Console opens its terminal there. Desktop uses that space for system messages during startup and shutdown. Give the stage a size. Leave those elements in place even while no controls are mounted. Use separate leaves outside the stage for the touch row and live status. You can replace those between views. The bundled [page](../../index.html) shows the layout.

```ts
import { consoleTarget } from './src/ui/console'
import './src/ui/shell.css'
import './src/ui/defaults.css'
import { createShellHost, type ShellRoots, type ShellSlots } from './src/ui/host'

export async function openPage(
  roots: ShellRoots,
  slots: ShellSlots,
  onPresentationError?: (cause: unknown) => void,
) {
  const target = consoleTarget
  const host = createShellHost({ roots, target, onPresentationError })
  try {
    let view = host.attach(slots, target.defaults)
    await host.start()

    function replace(next: ShellSlots, parts = target.defaults) {
      view.dispose()
      view = host.attach(next, parts)
    }

    return { replace, shutdown: () => host.shutdown() }
  } catch (error) {
    await host.shutdown()
    throw error
  }
}
```

For a windowed host, import `desktopTarget` from `./src/ui/desktop` and use `const target = desktopTarget()`. Pass `titleBarHeightPx`, `cardLook` and `onCardLookChange` in the second argument to `desktopTarget`. A presentation supplies its own title height. Enable `pageKeys` on the host only if it owns the otherwise unfocused document.

`ShellHost<P>` takes the parts for its target. Both profiles include prompts and touch keys. `ConsoleParts` adds `consoleMode`. `DesktopParts` adds the frame, drag hint, picker, motion settings and Desktop controls. The [alternate presenter](../../tests/consumers/replaceable-shell.ts) replaces controls without changing the target.

- Call `attach(slots, parts, signal?)` after the elements are mounted. It returns a handle immediately. Only one presentation can be active. Failed setup releases its controls so you can attach again.
- A synchronous setup failure throws from `attach`. If a later update fails, the host detaches the view and keeps the session and queued typing. The bundled page offers **Retry** outside the failed view. In an embed, pass `onPresentationError(cause)` to `createShellHost` to attach a replacement in the next microtask. Without a callback the host reports the error through its usual controls, which can be hidden while detached.
- Call `start()` to open the stage and request a boot. Concurrent calls share one promise. A recoverable load failure offers an action through the current prompt presenter. Shell readiness arrives separately through status.
- Call `view.dispose()` or abort its signal before replacing controls. Input stops, live questions are declined and pending gestures end. Output and terminal replies continue. A failed reset still needs an explicit decision. Reattachment uses the current state and leaves outside focus alone.
- Await `host.shutdown()` when the page gives up the workspace. It joins the final save and close before releasing the stage. Handle a rejected shutdown so a save failure stays visible.

The [browser tests](../../tests/e2e/live-replacement.spec.ts) exercise both modes and a follower that becomes the leader while detached. On Desktop they also change views during a split UTF-8 write while a Wayland client draws into the same canvas.

### Replace mode controls

Override fields of `target.defaults`. The [Console example](../../tests/consumers/console.ts) replaces `consoleMode` and the touch keys. The [Desktop example](../../tests/consumers/shell.ts) uses custom [`topBar`, `launcher` and `emptyHint` builders](../../tests/consumers/modes.ts). Keep the following import of stock Desktop controls in the Desktop entry.

```ts
import type { TopBarBuilder } from './src/ui'
import { defaultParts } from './src/ui/defaults'

const topBar: TopBarBuilder = ({ slot, bind }) => {
  const menu = slot.ownerDocument.createElement('button')
  menu.type = 'button'
  menu.setAttribute('aria-haspopup', 'menu')
  slot.append(menu)
  bind.toggleLauncher(menu)
  return {
    update(model) {
      menu.textContent = model.title || 'Apps'
      menu.setAttribute('aria-expanded', String(model.launcherOpen))
    },
    dispose: () => menu.remove(),
  }
}

export const parts = { ...defaultParts, topBar }
```

Each builder receives a dedicated `slot`, the current `model`, named button bindings and the view's abort `signal`. Style the slot and own its children. Keep the slot in place. The shell controls visibility of the menu and hint. Give the launcher a position above the stage and keep its hidden state effective. For the console geometry, put `wos-console` on the stable console root and import `src/ui/shell.css`. See the [structural example](../../tests/consumers/structural.ts). The page adds `src/ui/defaults.css` for shared controls. The Desktop target imports `src/ui/desktop.css` for windows, the system log and stock Desktop controls.

The builder returns `update` and `dispose`. The first update runs immediately. Both targets report progress. Desktop also reports pending clipboard exports. Render labels and status as text. The shell calls `dispose` once on retirement, including when the first update fails. Use the signal for listeners installed before the builder returns. Controls can mount before the terminal opens. Aborting during startup still leaves the host responsible for the first shell and its queued input.

Append a native button before calling a binding. Each call returns a function that releases just that registration. Release before reusing a button. The binding owns disabled state, pointer focus and click handling. It rejects duplicate and out-of-slot refs. A hidden, removed or retired button cannot activate an intent. Keep the controls in registration order for keyboard navigation and use `hidden` on omitted groups.

When another tab leads, `model.following` is true. A live group of [shared terminals](owners.md#shared-terminals) sets `model.live`. Desktop disables New terminal, Reboot and Power off for followers. Use `model.newTerminalAvailable` for buttons that open a new shell. Closing a mirror window leaves the original shell running.

Console shows one granted text session at a time. `consoleAvailable` indicates a local console or a console grant. A Desktop leader can share terminal sessions without a console grant. Use `canCycle` to offer switching between grants. After a join or gap, only the selected session can accept typing once the [first current frame](shared-terminals.md#when-typing-is-safe) finishes parsing.

A launcher can mount items only while `launcherOpen` is true. Release each binding when removing its button. The launcher accepts a click while the button is bound, closes the menu and runs the choice once. Retiring the whole view during dismissal cancels that choice.

A native field or editable region in a mode slot keeps focus when the first terminal opens or a Wayland window appears. The bar can show the newly selected window while the field still takes typing. Selecting a window or asking for a new terminal transfers typing to it. Escape from a launcher search field returns typing to the selected client. An editor outside the closing menu keeps its focus.

| Part                                 | Bindings and behavior                                                                                                                                                                                                                                                            |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultTopBar`                      | `toggleLauncher`, `newTerminal`, `toggleOverview`, `exitFullscreen`, `setLayout(button, layout)` and `confirmClipboard`. Toggles count as inside their layers. Use `title` for the focused window and `frontTitle` for the app behind the overview.                              |
| `defaultLauncher`                    | `openDesktop`, `newTerminal`, `setLayout(button, layout)`, `setCardLook(button, look)`, `reboot` and `powerOff`. The hosted shortcuts move focus with arrows, Home and End. The launcher closes before running a choice. Use `phone` to choose between picker looks and layouts. |
| `defaultEmptyHint`                   | `newTerminal` hands typing to the opening window. The hint appears only on a live desktop with no windows. Show `status` when `readiness` is `Ended`, so that the user learns why there is none.                                                                                 |
| `consoleTarget.defaults.consoleMode` | The stock Console leaves the stage free and adds **Next terminal** to the touch row for multiple grants. Custom controls can bind `focusConsole` when the console is in front and `nextTerminal` when `canCycle` is true.                                                        |

Desktop keeps the chosen picker look across view changes. The bundled page remembers it in browser storage.

## Replace the terminal keys

Give `ShellSlots.touchKeys` a labelled group outside the stage. Import `src/ui/shell.css` so the row follows the keyboard and gives way to the picker. The stock page uses the `touch-keys` class from `src/ui/defaults.css` for a scrollable strip on coarse pointers. A custom group can have its own size and styles.

```ts
import type { TouchKeysBuilder } from './src/ui'
import { consoleTarget } from './src/ui/console'

const touchKeys: TouchKeysBuilder = ({ slot, bind }) => {
  function add(label: string) {
    const button = slot.ownerDocument.createElement('button')
    button.type = 'button'
    button.textContent = label
    slot.append(button)
    return button
  }

  bind.key(add('Back'), 'ArrowLeft')
  bind.control(add('Ctrl'))
  bind.key(add('Interrupt'), 'KeyC', { control: true })
  bind.key(add('a'), 'KeyQ', { text: 'a' })
  return { dispose: () => slot.replaceChildren() }
}

export const parts = { ...consoleTarget.defaults, touchKeys }
```

Pass a physical keyboard code. For a printable key, supply the character that the layout produces. The example pairs the AZERTY letter `a` with `KeyQ`. A bare printable code is ambiguous and the binding rejects it. Named keys such as `Enter`, `NumpadEnter`, `Tab` and `F1` through `F25` can use the code alone. For an explicit Ctrl-letter shortcut, `KeyC` with `{ control: true }` requests Ctrl-C. Supply `text` to use the character from a different layout instead.

Each binding returns a release function. Release a button before using it for another key. The shell handles focus and sends the key code to the selected terminal. An early field queues strokes during startup. Once a terminal opens, its own Ctrl latch handles the next eligible keystroke. The binding reflects that state in `aria-pressed` when selection changes. Replacing the view clears unfinished input, including armed modifiers, while accepted typing stays with the running client.

On Desktop, the [custom row](../../tests/consumers/touch.ts) returns an optional `picture()` for the picker. Return a fresh detached element with the same height as the row, or omit the method to leave the space empty. The picker makes each picture inert. The live controls stay in their own slot. Use the supplied abort signal for listeners and release any other resources in `dispose`.

## Set the terminal font and colors

Pass `terminalAppearance` to `createShellHost` or call the setter on the running host. The [appearance example](../../tests/consumers/appearance.ts) updates the current views. The same settings apply to terminals that open later.

```ts
host.setTerminalAppearance({
  font: { family: 'monospace', size: 20 },
  palette: { background: '#203040', foreground: '#f5f5ff', cursor: '#ff7700' },
})
```

Each call replaces all overrides. Call `host.setTerminalAppearance()` to return to JetBrains Mono at 16 CSS pixels and the stock palette. Supply a literal CSS family list and load any custom fonts on the page. Sizes range from 6 to 96 CSS pixels. Ghostty measures the new font locally and proposes a grid. Waffle selects the last typist's size. Each view applies the effective grid at the same point in the output stream.

Colors use opaque `#RRGGBB` values. The palette also accepts `cursorText`, `selectionBackground`, `selectionForeground` and `ansi`. Supply all 16 ANSI colors in order, from black through bright white, when overriding them. The stage supplies the backdrop behind transparent canvases. Changing the palette leaves clipboard permissions alone.

## Attach with Solid 2

The [Solid example](../../tests/consumers/solid.ts) passes committed refs to `host.attach` inside `onSettled`. It supplies a reactive title and a button bound to `newTerminal` alongside the default parts. The callback returns cleanup that disposes just the view. Calling the disposer from `render` retires the controls, and mounting again reads the current window title on the same host. The production Desktop loads its [Solid presentation](../../src/desktop/host.ts) after target selection.

## Mount Files

[The standalone Files page](../../desktop-preview/files-consumer.tsx) connects a model to a Home directory and attaches the keyboard shortcuts to its own focus root. On the desktop, pass the port from `session.openDesktopFiles(signal)` to `FilesModel.create`. Dispose the model when its owner closes. A page can replace the model while Files stays mounted.

An optional `download` on the port makes Download available in the item actions and file preview. Files reads the selected revision in chunks. A folder becomes a tar archive with its own name at the top. If the folder contains a symbolic link or an unsupported item, the export stops and reports it.

By default, Files opens a system save picker where available. Other browsers prepare a local copy and show a Save link. Wait for the browser to finish before dismissing the link or closing Files. The temporary copy uses space on the same site as Home.

To choose a different destination, pass a [SaveFile](../../src/desktop/files/download.ts) function as the `saveFile` prop. It receives the suggested name, a producer and an abort signal. Call the producer with an asynchronous write function and the signal. Each write must finish before the next chunk arrives. Commit on success and discard partial output on error. Return `undefined` for a completed save, or a URL and a disposer for a download that needs another click. The mount releases that URL on dismissal, model change or unmount.
