# Booting a text console

Approved · 28 December 2026

Console boots the same disk and `/sbin/init` as Desktop. PID 1 starts one Bash login shell on `/dev/console`. A Wayland client finds no display. Desktop still requires Wayland.

## Prior art

[v86](https://github.com/copy/v86/blob/3d290f2fcdde31e41a70374fc87fc6ba19bc6849/src/browser/starter.js#L307-L344) separates the serial terminal from the screen. [WebTerm](https://github.com/minie4/WebTerm/blob/b71bf3cfc716f3c1282ab6cf8971b44c6016ca18/index.js#L17-L78) connects xterm.js to that port but still allocates VGA and types a login command. Waffle already supplies a console and a supervised login. Keep Ghostty for VT, IME and sizing. Its [0.3.49 selector](https://github.com/ShaulLavo/ghostty-webgpu/blob/9be1651127ee24f0a4e1f7143c0bedc5346dd739/src/render/shared/selector.ts#L31-L56) can skip both GPU selection and pixel composition. Use [Vite's async CSS and preload support](https://vite.dev/guide/features#build-optimizations) at the same import boundary as the code. No new library or loader is needed.

## Choose before loading graphics

Today [main](../../src/main.ts) varies only the Solid import. [PageHost](../../src/ui/page-host.ts) builds a window manager and starts the compositor on every local boot. [Session](../../src/session/session.ts) opens Wayland. The [first files](../../scripts/first-files.ts) and [page styles](../../src/style.css) fetch graphics independently.

Move `ShellMode` and its type to `src/shell-mode.ts`. Use those values in firmware, preferences and the page. The WM has no shell setting.

1. During automatic POST, prepare only `src/ui/page.ts` and common first files while F2, touch or menu navigation can interrupt. Commit the still-current choice when the shared page arrives. Retire the interrupt before issuing target imports. An import or modulepreload already sent cannot be recalled. Keep POST visible with the selected operation until handoff.
2. Explicit menu entry starts no system downloads. After selection, load the page and target in parallel. Both paths use the same target loader. Console loads `src/ui/console.ts`. Desktop loads `src/ui/desktop.ts` and `src/desktop/host.ts` in parallel. Only the winning start may attach. Preserve mode persistence, URL cleanup, panic, retry and post-reset navigation.
3. Keep common terminal, prompt, touch and page styles in the shared graph. Import WM, window, launcher and system log styles from Desktop. Keep Solid, its CSS, icons, images and Geist behind the presentation import.

## One host, two presentations

Move selectors, title, menu navigation and controller registration to `startPage(target)` in `ui/page.ts`. Export `consoleTarget` and `desktopTarget(presentation?)` from the matching entries. The page supplies the Solid presentation. Embedders can use stock controls.

Use `createShellHost({ roots, target, ...options }): ShellHost<P>`. A `ShellTarget<P>` supplies `mode`, `defaults: P` and `create(context): Stage<P>`. Require `desktop: DesktopBoot` on the Desktop variant and forbid it on Console. Keep `attach(slots, parts, signal?)`, `start()`, `setTerminalAppearance()` and `shutdown()`. Both `ConsoleParts` and `DesktopParts` include prompts and touch keys. Only Console takes `consoleMode`. Desktop owns all window controls and card preferences.

`PageHost` alone owns `SessionStart`, `connectSession`, visibility checkpoints, boot identity, status, confirmations and recovery. Start the stage and session import together. Gate session delivery on stage readiness. Scope late update evidence to the attempt. Join close, final output and pending opens before disposal.

`Stage<P>.present(binding, parts)` can precede `open(signal): Promise<void>`. The stage receives roots, styles, a session getter and readiness and error callbacks. It implements `write(bytes)`, `clear()`, `visibleLines()`, `keyTarget()`, `restoreFocus()`, `setInputEnabled(enabled)` and `dispose()`. Even while detached, `booted(bootId)`, `follow(mirrors)` and `stopped()` reconcile clients. The Desktop stage owns `ShellWm`, windowed `Terminals`, transfers, system log and compositor generation. Preserve first-window preparation, one admission per boot, hidden terminal optimizations and phone layouts.

`ShellBinding` owns the abort signal, touch row, prompts, scoped keys and viewport listeners per attachment. Roll back failed mounts. Detach retires edits, keys and pending decisions while accepted typing, output and replies continue. Reattach keeps the shell and respects outside focus.

Extract [openConsole](../../src/ui/terminals.ts) and the console input path from window management. Open the primary view before acquiring storage and retain it across retries. Pass `rendererMode: 'canvas2d-fill-text'` to `Terminal.create` before `open` for every Console view, including mirrors. Desktop keeps automatic selection. Share the emulator and terminal port implementation.

Keep `EarlyField.handTo` and `EarlyInput.deliver` through Ghostty's encoder. Preserve IME commits, paste order, whole-write refusal at 1 MiB and Ctrl+C cancellation. Deliver once to `Session.writeInput`. Local replies bypass typing via `writeReply`, including while detached. Only the observed prompt makes the shell Ready. The unparked input deadline releases typing alone. Discard stale queues on failure, stop or following. Primary exit powers off.

Keep `TerminalMirrors` as grant owner. Reuse the primary for `MirrorSet.console`. For a Desktop leader, share the existing offer-to-view binding with Desktop and keep a text view per live extra offer. Select one by offer identity, keep others inert and preserve their output. Allow Next terminal and previous/next keys only among grants. Admit typing after replay only for the current selected grant. Mirrors never reply. Revoke input on replacement, choose a surviving grant on removal and drain before clearing the parser on promotion.

Extract the generic shortcut scope to `src/shortcuts.ts`. Allow that one dependency in the WM sensor rules. Use one hotkeys dispatcher per attached document, with the WM catalogue only on Desktop. Console routes Escape to `ConfirmBar.handleLayerDismissed` for the active question ID. Keep recovery Enter/R, native buttons and guest Enter distinct. Only window callers pass the stand-in attribute to `EarlyField`. Use `TouchKeys.render({ available, held, suspended })` and give `fitViewport` a mobile predicate. Keep frame interpretation in Desktop. Split shared defaults out of the WM barrel. Keep `Controls` generic over its builder's `update` and `dispose` contract.

## Session boundary

Replace `Session.firstWindowTitle` with `desktop?: DesktopBoot` in `Session` and `connectSession`. Only the Desktop entry imports the opener and supplies `{ firstWindowTitle: FIRST_TERMINAL_TITLE, openWayland: openWaylandRuntime }`. Session uses type-only imports from `wayland.ts`. Carry this choice through `bootImage`, `writeEtc`, mirror routing, services and [attachConsole](../../src/session/terminals/local-terminals.ts) across reboot, reset and promotion.

- Both boots keep image verification, presence, `probeRuntimeSupport({ webgpu: false })`, network warmup and authenticated `/run/waffle-host.sock`. Host control already creates `/run`. Remove the new-window command only from Console UI. Keep `Session.canRequestTerminal` independent of mode. `shareTerminals` needs it to publish the console. Verify a follower can type a command into the leader's Bash.
- Console omits `XDG_RUNTIME_DIR` and `WAYLAND_DISPLAY` from the [stock init file](../../src/session/etc.ts) on cold and warm boots. Pass no title to `attachConsole`. Call `runtime.boot('/sbin/init', { console: geometry })`. Never prepare the display directory, socket, keymap, rectangle port, display or graphics policy.
- Desktop restores the stock environment. [GuestServices](../../src/session/guest-services.ts) opens the supplied Wayland service once before PID 1, retains it before requesting graphics and closes it on every exit. `Session.openWayland()` returns only the current live boot's existing port promise. Delete the lazy second opener. Report setup and compositor failures through recovery. Never retry as Console.

The [pinned runtime](https://github.com/waffle-computer/kernel/blob/d34545b2c1c6a24ef1f04ce3de5457ab25f0d152/packages/waffle/runtime/boot-system.ts#L281-L292) gates display on graphics. The host 11 [boot path](https://github.com/waffle-computer/kernel/blob/09f95b937969c9e962eb73e265826141f97e17d5/packages/waffle/kernel/page/api/boot/system.ts#L25-L36) also creates the console independently. Its [window API](https://github.com/waffle-computer/kernel/blob/09f95b937969c9e962eb73e265826141f97e17d5/packages/waffle/kernel/page/api/windows.ts#L27-L60) loads the display on demand and still rejects rectangle ports. Record that Desktop failure and the [release prerequisites](desktop.md#production-prerequisites) separately. Leave pins unchanged.

## File ownership and removal

Give `PageLoad.Page`, `Console`, `Desktop` and `Presentation` their respective entries. Wrap each stage's terminal open in `requiredLoad` with `PageLoad.TextTerminal` or `PageLoad.DesktopTerminal`. Both own the VT and bridge Wasm files. Only canvas belongs to the text renderer. Keep Desktop's full fallback evidence. Compute static JS and CSS closure per load chain with independent visited sets. Keep session, network and boot evidence and runtime file errors.

`askForFirstFiles()` schedules the shared list after paint. `selectFirstFiles(mode)` enables only the selected additions, even when selection precedes paint. Keep canvas, emulator, support Worker and common system files shared. Only Desktop adds automatic backend selection, pixel modules and kernel `api/windows/open.ts`. Preserve single-use fetches, ordering, cancellation and warm program reuse.

The [program Worker](https://github.com/waffle-computer/kernel/blob/09f95b937969c9e962eb73e265826141f97e17d5/packages/waffle/kernel/worker/worker.ts#L30) imports `graphics/calls.ts` on demand. [Waffle's plugin](https://github.com/waffle-computer/kernel/blob/09f95b937969c9e962eb73e265826141f97e17d5/packages/waffle/vite.ts#L86-L111) inlines it with the GPU transport. Inspect each [Vite Worker build](https://vite.dev/config/worker-options#worker-plugins) in `generateBundle` before Vite turns it into assets. Check emitted module IDs and static reachability for calls, connection and GPU transport. The ABI dispatch stays local.

Evaluate a Worker plugin's post-`outputOptions` hook with [Rolldown groups](https://rolldown.rs/reference/OutputOptions.codeSplitting) scoped to the resolved program entry. Prove only the graphics import stays lazy. A global split also separates admission. Require one self-contained startup file per command, fork and thread, zero entry exports or imports back into entries, and unchanged isolation headers and display replay. Compare cold and warm real command and pipeline costs and requests against the unchanged build before narrowing the [single-file test](../../tests/unit/worker-bundles.test.ts). If supported hooks cannot preserve these guarantees, record the upstream plugin blocker. Keep the gate and leave runtime sources untouched.

Test a cold Vite development start too. [Vite excludes Ghostty from optimization](../../vite.config.ts), so its [root WebGPU re-export](https://github.com/ShaulLavo/ghostty-webgpu/blob/9be1651127ee24f0a4e1f7143c0bedc5346dd739/src/index.ts#L6) can fetch the renderer even with fill text selected. Require the resolved Console module graph and actual requests to exclude it on direct and menu starts. Production tree shaking alone cannot prove this.

Delete `layout-kiosk`, `SetShell`, `SetConsoleAvailable`, their state, snapshot fields and key contexts. Drop window and clipboard fields from Console controls and remove the GUI copy notice. Keep window actions and snapshots Desktop-only. Move GUI specs to Desktop. Test Console followers through selected output and grants.

Retarget [shell options](../../tests/e2e/shell-options.ts) from the old `.desktop(...)` rewrite to the selected `startPage` call. Assert a single match and preserve presentation overrides. Read `visibleLines` from the loaded page entry in [workspace](../../tests/e2e/workspace.ts), including the Console warm seed. Verify seeding and a cloned profile boot without loading Desktop. Retarget the [update fixture](../../tests/e2e/update-build.ts) that injects code into compositor callbacks.

## Threat model & non-goals

Treat saved choices, guest output, files and grants as untrusted. Respect user-owned init files. Keep prompt decisions outside the terminal, escape-sequence clipboard writes disabled, and reset under confirmation and exclusive ownership. A late import, replay, resize or gesture cannot acquire a successor's resources. Diagnostics may probe graphics only on explicit request. This change supplies no GUI emulation, alternate kernel, guest patch, security isolation from user programs or new storage format.

## Delivery and verification

Land one coordinated cutover. Split work by ownership below. Each slice owns its focused unit tests.

1. Session owns `src/session`, service lifetime, init defaults and boot tests.
2. Page owns `src/main.ts`, firmware, mode contract, `ui/page.ts`, host, binding, shared parts and defaults, controller, prompts and session connection.
3. Terminals own `src/terminal`, `ui/terminals.ts`, `ui/console.ts`, Console controls, mirror binding, early input, touch and viewport.
4. Desktop owns WM, shared shortcut extraction, `ui/desktop.ts`, window controls, compositor and Solid integration.
5. Build owns early downloads, bundle and update scripts, Vite, all styles and graph tests.
6. Integration owns consumers, browser tests, import and lint allowlists, README and architecture updates.

Run the [repository and desktop gates](../../AGENTS.md#verification-map) on matching artifacts. Repeat changed short tests. Compare cold paint, first prompt, transfers and bundle deltas against main on the same host. Measure Desktop startup separately because target imports now wait for the choice.

- Fail the build on forbidden module IDs in shared or Console chunks, including merged chunks and CSS. Derive forbidden URLs from emitted module membership, imported styles, Workers and Wasm. Check Console preload and update lists too. Record requests from before navigation through shutdown with cold caches, with and without the first-file list. Require zero attempts, including failed requests, for WM, compositor, Wayland, Solid, desktop assets, kernel display, GPU replay, WebGPU/WebGL, pixel kernel, stamp target and compose Wasm. Trap GPU adapter and context requests. Allow Canvas 2D.
- Exercise direct, remembered, explicit menu, interrupted Desktop POST, retry and post-reset Console in Chromium, Firefox and WebKit. Assert the host socket works, no graphics option or display calls occur, and a real Wayland client fails to connect. Check PID 1, login Bash, the console handshake, a pipeline typed early, cursor replies before prompt, IME, touch, resize, save, reload and exit. Alternate modes on one disk.
- Test both leader modes, replay delays, stale grants, promotion, view replacement, reset decline and retry, missing required versus unrelated assets, close during startup and final save failure. Check released locks, listeners, ports and views. Require Desktop to attempt full setup, surface a forced failure and pass the existing real SHM and GPU gates on a capable runtime.
