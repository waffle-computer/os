# Booting the Waffle OS desktop

**Approved · 27 December 2026**

A fresh visit to `/` must boot Desktop in Floating layout with one interactive Bash terminal. Write a file in Bash, find it in Files, run `save`, reload and read the same bytes in Bash.

Show only progress from real boot operations, live sessions, installed programs and the user's disk contents. Only the guest supplies terminal output and prompts. Leave a silent terminal blank. Report waits and failures in host controls. Never supply demo content or a fallback prompt.

## Prior art

[Limine](https://github.com/Limine-Bootloader/Limine/blob/6fc3a9586270de622bf92391b031f7767ee9cd84/CONFIG.md) separates automatic startup from the interruptible menu. Use the browser's actual load interval for the interrupt. [OS.js](https://github.com/os-js/osjs-client/blob/12717e22f2a6c8ea2021afc302a91dd2c66f25cb/src/application.js) ties windows to an application lifetime. Keep that boundary here. Adopting its filesystem or [WinBox](https://github.com/nextapps-de/winbox) would duplicate Waffle's storage or window management.

Borrow workspace moves in the [niri overview](https://github.com/niri-wm/niri/blob/87b894424e1e190517690de099542679a0eddb97/docs/wiki/Overview.md) and grouped actions with shortcut hints from [Ninja Keys](https://github.com/ssleptsov/ninja-keys/tree/8a47b207371139dc265f781c0df308eb46c8ec94). Use `fuzzysort` for ranking, the existing `@shaulavo/hotkeys` dispatcher for input, Kobalte for accessible controls and `smol-toml` for the [pinned Omarchy palettes](../../src/desktop/themes/LICENSE.txt).

The [GitHub command palette](https://docs.github.com/en/get-started/accessibility/github-command-palette) names clipboard actions explicitly. Use the same convention for executable paths. [Fuzzysort's multiple keys](https://github.com/farzher/fuzzysort/blob/50d15eb02644ed3d044db92d2e624b261175515e/README.md#L98-L103) let one result match all the aliases of a program.

## Production prerequisites

The [release pin](../../scripts/release-pin.ts) requires catalog schema 6 and host interface 11. On 27 December the verified [programs-v0.0.43 catalog](https://packages.waffleos.dev/v1/program-releases/programs-v0.0.43/catalog.json) supplied schema 5 and interface 10. The [pinned runtime](../../package.json) `0.0.211` also used interface 10. Pin matching published programs and runtime together and update the lockfile. Verify archives, [fork receipts](../../scripts/manifest.ts), strict package types, test filesystem `fillPending` and Worker isolation.

The local host 11 trial verified archives for 48 rebuilt programs. Separate runs reached Bash and saved files across reload and tab handoff. The integrated Chromium boot stopped at [`createReadRectsPort`](https://github.com/waffle-computer/kernel/blob/bfc70212c69b13ccd458c04b204db54513721c76/packages/waffle/kernel/page/api/windows.ts#L59). Desktop requires this Wayland setup before PID 1. [Console](console.md) skips the display entirely. Verify rectangle reads, descriptor transfer, memfd, pipes, shared mappings and graphics on the candidate release. Keep the display path enabled.

### Fastfetch's system default

#### Prior art

[Fastfetch](https://github.com/fastfetch-cli/fastfetch/blob/ec3902f5083caeb3caf8484c7759f76d9cf256ad/src/common/impl/FFPlatform_unix.c#L243-L264) checks the user's [XDG config](https://specifications.freedesktop.org/basedir/latest/) first. A [home seed](owners.md#first-home) would hide later updates. [Boot defaults](../../src/session/etc.ts) miss live installs. Borrow [Stowaway's file links](https://github.com/jamesbehr/stowaway#usage) and [GNU Stow's conflict checks](https://www.gnu.org/s/stow/manual/stow.pdf#page=19). The [image publisher](../../src/session/publisher.ts) already journals each durable switch.

#### Image contract

[Image construction](../../scripts/manifest.ts) rejects the [draft recipe's mount](https://github.com/waffle-computer/build-recipes/blob/a558f6c0acd2106b51c6e01afba187cd6793eb86/tools/release-schema.ts#L222-L245). Define one exception in [the catalog](../../src/session/catalog.ts). Require a single `fastfetch` program in the `fastfetch` family at `/usr/bin/fastfetch`, without aliases or cross-family requirements. Require exactly one payload, `fastfetch/config` from `fastfetch-config.tgz`. Reject that key on any other unit.

In the build and [archive reader](../../src/session/archive.ts), reserve `/etc/xdg/fastfetch` for that key and reject it at any other mount. Accept only one regular member, `config.jsonc`. Keep all other image paths out of `/etc`, including entries from root-mounted archives.

The release catalog authenticates the archive. Include the approved member's size and SHA-256 in the trusted image identity. The draft supplies 6,112 bytes with SHA-256 `fa5c0c70bbe0b4a1ccafc08e7ca993757efc2c8968e79c4968808578b8ad2e4b`. Check actual bytes against that approval on extraction, warm boot and reuse, even if the disk and its manifest agree.

Require the archive digest and the exact `0644` data record together in [saved manifests](../../src/session/inventory.ts). Both may be absent while Fastfetch is pending. Read historical manifests by structure so upgrades and cleanup can inspect earlier profiles. Reject an unapproved download. If the selected file fails ownership or content checks on warm boot, inspect and upgrade the image. Exclude that file from reuse.

Keep [lazy lookup](../../src/session/lazy-paths.ts) under the mount and its `/.waffle/current` counterpart. [Provision](../../src/session/provision.ts) on demand or after shell readiness. Publish the immutable data before filling the pending executable. A config-only update reuses verified program bytes. A failed fill keeps the saved config for retry. Report installation only after the fill succeeds.

#### Threat model & non-goals

Trust the pinned build and Waffle's lease and receipts. Treat downloads and disk entries as untrusted. Before switching to a generation containing the file, [link](../../src/session/image-links.ts) only `/etc/xdg/fastfetch/config.jsonc` to `/.waffle/current/etc/xdg/fastfetch/config.jsonc`. Leave a [user-owned replacement for `/etc`](../../tests/e2e/upgrade.spec.ts) alone. It masks the default.

Open an entry-bound handle to `/etc` that rejects symlink traversal. Check ownership through that handle, including `/etc` itself. Require root-owned `0755` parents. Create missing directories at publication and refuse conflicts. Verify the root-owned link on selection and reset. Compare raw target bytes throughout. Decoding can strip a leading byte order mark.

On rollback or removal, [reconcile the switch](../../src/session/ownership.ts) first. If the selected generation lacks the profile, skip missing or foreign entries and ancestors. Unlink only the exact root-owned pointer, conditional on its observed version. Preserve replacements and siblings. When the selected generation has no claim, a conflict must still let recovery durably clear the pending journal. Hold edited generations for confirmed, rechecked cleanup. Leave login scripts and desktop output unchanged.

#### Delivery and checks

1. Review image support with the family unselected. Test invalid descriptors, a forged member and matching manifest, wrong ownership, traversal, parent replacement and a link with a leading byte order mark. After a collision, check the entry survives rollback, the journal clears and an unrelated publication and remount succeed. Exercise config-only upgrades, interrupted switches, failed fills, retry and cleanup.
2. Pin and select only with matching published host 11 programs and runtime. Check the member against the recipe, both lazy paths and zero extra boot requests. Run the guest command with and without a user override. Repeat on remount with program and archive requests blocked. Compare first prompt, install time and transfer sizes against main.

## Implementation plan and ownership

### 1. Boot one login shell

Follow the [firmware handoff](boot.md#handoff). The interrupt ends before target-specific downloads begin. Keep diagnostics read-only and require confirmation for a home reset.

[Session](../../src/session/session.ts) owns the OPFS lease, verified image, host control socket and `/sbin/init`. Desktop also supplies a Wayland opener and the title of Terminal 1. [DesktopStage](../../src/ui/desktop-stage.ts) prepares that terminal before the session opens. When a local boot becomes ready, it starts the compositor on the existing Wayland port and admits init's login shell once, through `ShellUi.booted(admit)` when attached or directly when detached. Preserve early typing. Save notifications, unlock and view changes must leave the same shell running.

Show Ready only when the terminal in view reports [`ShellReadiness.Ready`](owners.md#shell-readiness). The guest must start its line editor or leave a plain prompt on screen. The system can reach `Phase.Ready` and init can report `tty-started` while Bash is still starting. After 30 seconds of unparked time the terminal releases typing so a promptless program can read it. Keep showing "Starting shell…" until the guest supplies a signal or exits. Only the guest can print a prompt.

#### Desktop loading screen

As with [Plymouth](https://wiki.archlinux.org/title/Plymouth), a fast boot may barely show the splash. Borrow the message below the spinner from [risiOS](https://github.com/risiIndustries/plymouth-theme-risi-spinner/blob/afca11e7e4ff6ba64b13d60fa80a1f39d2e951eb/risi-bgrt.plymouth) and the rotating CSS border from [loading.io](https://github.com/loadingio/css-spinner/blob/b7a5312fb5188f23eac93cae910b7482832c6df5/src/dual-ring/index.styl). One decorative arc needs no animation package or image sequence.

[Firmware](../../src/main.ts) owns the screen through target selection and loading. On the bundled Desktop, [`DesktopStage.present`](../../src/ui/desktop-stage.ts) mounts [`LiveDesktop`](../../src/desktop/live.ts) before the host opens the terminal or connects a session. This attachment can paint inside the main stage while it has no live controls. Keep Solid, styles and images behind the [presentation import](../../src/desktop/host.ts). Console, firmware and the stock Desktop keep their existing displays.

[`Recovery.booting`](../../src/ui/recovery.ts) already marks progress from "Opening terminal…" through local startup. Forward [`Status.booting`](../../src/ui/status.ts) alongside the text as an optional argument to [`ShellUi.status`](../../src/ui/shell/ui.ts). The existing subscription replays the current value on attachment. Show the screen only while this flag is set and the presentation has neither a live boot nor a follower. Never infer progress from a message, a missing session or a shell still starting.

Reuse the darkened wallpaper, Waffle mark, date and stacked clock from the [lock screen](../../src/desktop/panels.tsx). In [panels.css](../../src/desktop/panels.css), put a small indeterminate spinner and the current status where the unlock prompt normally sits. Keep the text legible on bright images and short screens. Stop rotation when the browser requests reduced motion or Desktop motion is off. Keep the [host status](../../src/ui/shared-defaults.ts) as the [single polite announcement](https://www.w3.org/WAI/WCAG22/Techniques/aria/ARIA22). Suppress its duplicate visual only while the screen is present. Leave custom prompt builders in control of their slots.

Use one [Settings](../../src/desktop/preferences/index.ts) instance across loading and live controls. Bind only the loading view until admission. Paint a solid backdrop while the selected still or cached custom image decodes. Fetch a fallback only if the selection fails. Never delay startup for a wallpaper. Delete the [gallery preload](../../src/desktop/preferences/images.ts). The [picker](../../src/desktop/settings/appearance.tsx) already requests thumbnails when opened.

Remove the view as soon as the flag clears, the attempt stops or changes to following, or the attachment aborts. Dispose its clock and appearance binding. Settings owns image cancellation and object URLs. On local `booted`, remove the view before `admit` transfers early typing. Preserve focus and hide the console only after that transfer. Show even a silent terminal immediately. If the kernel stops before login, leave the log, failure and available recovery actions visible. Retry shows progress only when the host starts another attempt.

##### Threat model & non-goals

Render host text literally. Guest output cannot drive progress. While the screen covers the log, `DesktopStage.notice` must let the host show notices in the bar. Leave prompts, waits and panic controls visible and operable. Loading takes no focus, keys, pointer events or WM layer. Only the real lock offers Unlock and takes exclusive input. No authentication, estimated percentages, minimum display time or new readiness state.

##### Delivery and verification

1. Test status replay, waits, cancellation, failed presentation, retry and one admission in [presentation](../../tests/unit/desktop-presentation.test.ts) and [live shell](../../tests/unit/desktop/live.test.ts) tests. Replace [gallery warming assertions](../../tests/unit/desktop/preferences-themes.test.ts) with selected-image, fallback and disposal checks.
2. Hold the emulator in the [built boot test](../../tests/e2e/bootloader.spec.ts). Check the saved appearance, real status, reduced motion and absence of unlock controls on desktop and phone. Trace requests through F2, Console and Desktop. Require no speculative Desktop resources or unrelated wallpapers. Keep the Console and update graph checks unchanged. Verify [early typing](../../tests/e2e/early-typing.spec.ts) arrives once, recovery works before login and [locking](../../tests/e2e/solid-desktop.spec.ts) still returns to the same shell. Compare cold paint, first prompt and transfer sizes against main.

### 2. Attach Solid to the page host

The [page](../../src/ui/page.ts) starts Desktop with `startPage(desktopTarget(desktopPresentation))`. The [Desktop target](../../src/ui/desktop.ts) accepts a [Solid presentation](../../src/desktop/host.ts) or uses stock controls. The presentation supplies `titleBarHeightPx` and `parts(wm, main)`. Its `mount(ctx)` returns a [`ShellUi`](../../src/ui/shell/ui.ts) for the same stage and `ShellWm`. The stage presents each output once per attachment. `ShellBinding` binds prompts, status and touch keys to the active presentation.

Files and Settings use the generic `WindowKind.App`. The presenter calls `wm.views.registerMount` before `AddWindow`. On `focusChanged(id, takeFocus)`, focus only the selected app's live mount when `takeFocus` is true. Preserve focus inside its fields and use `ctx.restoreFocus()` after dismissing a menu. App input stays out of Ghostty and Wayland.

The host routes WM `Close` for apps to `closeRequested(id)`. Use `wm.engine.afterRun` to call [`wm.removeWindow(id, mount)`](../../src/ui/shell/wm.ts) after dispatch. This removes the window and unregisters its mount. Dispose its Solid root and subscriptions once.

On [view disposal](composition.md#keep-a-shell-running-across-view-changes), `ctx.signal` aborts. Close remaining app windows the same way and release layers and listeners. Input stops while detached. The host keeps the stage, WM, session, terminal mounts and compositor alive for the next attachment. Await `host.shutdown()` only when leaving the workspace and report any final save or close failure.

An initial Desktop mount failure stops startup before the workspace opens. If a running view fails, the host detaches it and calls `onPresentationError`. The bundled page shows the error and **Retry** outside the failed view. Retry calls `host.attach` with fresh controls on the same Bash session. A [custom presenter](../../tests/consumers/replaceable-shell.ts) can retain the host in its `present` callback and handle the error itself.

### 3. Route desktop actions through the host

The launcher, taskbar, context menus and shortcut guide share available actions. Run installed tools through the guest. Use the context for new terminals, clipboard decisions and power. Followers can type into granted terminals. Only the leader can open terminals, control power or access the disk directly.

Command+P on Mac and Alt+Shift+K elsewhere open one launcher layer. Leave Ctrl+P to Readline. Capture the target before focus moves. After dismissal recheck the mount and command eligibility, then use the keyboard's WM executor. Discard stale actions and search results.

When the leader opens search, read [`Session.listPrograms()`](../../src/session/session.ts) and keep one result per installed executable. Match its name, path and aliases only after the user types. Check the boot and installation again on selection. If the browser provides `clipboard.writeText`, **Copy executable path** copies the displayed canonical path and reports a denied write. Otherwise, **Show executable path** selects the same path in the search field for manual copying. Leave the guest's terminal input and Wayland selection alone.

Launching a selected executable still needs a guest interface. The [PID 1 connection](../../src/session/host-control.ts) accepts `open-tty`, `close-tty` and `shutdown`. Opening a terminal supplies a TTY and generation for a login shell. It has no executable or argument fields. [Host commands](../../src/session/host-commands.ts) go the other way, from the guest to the page, for package management, status, save and reset.

Keep both bars outside the work area and distinguish pinned, running and focused apps. [Each output](../../src/wm/engine/outputs.ts) owns its viewport, layout and active workspace. Workspaces retain stable IDs, membership, focus history, floating rectangles, tile splits and column widths. Restore membership and selection by stable keys. Keep minimized and inactive clients mounted and inert. The overview reads the WM frame and sends moves. Reuse `WmViews` for drag, resize and phone cards. The engine computes snap hints and drops in work-area coordinates.

### 4. Connect Files and Settings

`ctx.session()` exposes only a ready local boot. Add `Session.openDesktopFiles` to share the [rooted port](../../src/session/home/files.ts) for Bash's `/home/user` on `waffle-os-home`. Save through the session. Leave earlier workspaces untouched.

[`RootedFilesystem.watch` throws in the tested host 11 pack](https://github.com/waffle-computer/kernel/blob/bfc70212c69b13ccd458c04b204db54513721c76/packages/waffle/kernel/page/api/rooted/folder.ts#L149). The session must own a supported recursive [`RuntimeFilesystem.watch`](https://github.com/waffle-computer/kernel/blob/bfc70212c69b13ccd458c04b204db54513721c76/packages/waffle/kernel/page/api/late-files.ts#L29) on that home. Refresh the open folder, preview and search on guest changes. Discard stale reads. On shutdown, reset or leadership loss, stop the watch and revoke the port. Close any port that finishes opening late.

The tested [rooted writes](https://github.com/waffle-computer/kernel/blob/bfc70212c69b13ccd458c04b204db54513721c76/packages/waffle/kernel/page/own/rooted/folder.ts#L5-L7) create root-owned entries. Require guest ownership of new files and directories, UID and GID 1000. Preserve confinement and exclusive creation.

[Settings](../../src/desktop/preferences/index.ts) validates preferences, stores a custom image locally and reads layout from WM frames. Apply one palette to bars, apps, cards and lock through CSS and to current and future terminals through `ctx.setTerminalAppearance`. Start with Tokyo Night, defer extra images to the picker and ignore superseded loads.

## Threat model & non-goals

Guest processes can replace a selected entry between `stat` and mutation. Keep rename and recursive deletion unavailable until the kernel can check the selected entry's identity atomically with each operation. [The tested API](https://github.com/waffle-computer/kernel/blob/bfc70212c69b13ccd458c04b204db54513721c76/packages/waffle/kernel/page/api/rooted/folder.ts#L132-L142) protects a rename destination with `noReplace` and supports `ifVersion` for individual file deletion. Neither protects the source of a rename or recursive deletion. Require confirmation for deletion and refuse overwrites.

Treat guest output, names, contents, snapshots and themes as untrusted. Render text literally, reject traversal and symlinks, validate colors and decode images. Never execute theme scripts. Keep host confirmations outside guest input. Lock cancels gestures and confines input to the clock and unlock screen. It provides neither authentication nor encryption. Editor, browser, agent, music and widgets have separate scope.

## Acceptance gates

Run the [verification map](../../AGENTS.md#verification-map) with frozen dependencies. Exercise the built site at `/` in Chromium, Firefox and WebKit. Record release pins, browser results and failures. Keep fixtures in tests only. They must never reach users or stand in for a production pass.

1. Hold startup downloads. Check visible firmware, F2, tap, menu isolation, both modes, cancelled reset, failed boot, retry and halt. Delay guest output and verify a blank terminal. Have a silent startup file read typed input after the deadline. Verify there is still no prompt or Ready status. Let Bash finish starting and check one real prompt and a pipeline typed early. On Desktop, open a second terminal and check for a distinct PID. Run the [Console checks](console.md#delivery-and-verification) separately.
2. Focus and close Files and Settings through the WM. Swap views with apps open, then fail a live view. Use the page's Retry. Both original shell PIDs must still accept input. Check for duplicate shortcuts and leftover app mounts.
3. Create, append, rename and remove in Bash. The open folder, preview and search must update without reopening or saving. In Files, create a folder containing a file. From Bash, check both owners, append to that file and run `mkdir` in that folder. Fail `save`, retry and reload. Compare `cat` with the preview. Transfer leadership with Files open. The old port must refuse writes.
4. For rename and recursive deletion, have Bash replace the selected entry after Files' last read but before mutation. Both actions must refuse and leave the replacement and its contents untouched. Also check normal rename, destination conflict and confirmed deletion before enabling the actions.
5. Rebuild Weston simple-shm and the WebGPU triangle with matching libc and preparation tools. Pass both binaries to the [integrated tests](../../tests/e2e/integrated-gate.spec.ts) via `WESTON_SIMPLE_SHM_WASM` and `WAFFLE_WGPU_TRIANGLE_WASM`. Check changing pixels, Escape, clicks, layout changes and clean close alongside Bash. Require a GPU pass on a browser with a Worker WebGPU adapter. Skips and substitute binaries cannot pass.
6. Exhaust the memory byte budget with slots free. Separately occupy all [32 shared Wasm memories](https://github.com/waffle-computer/kernel/blob/bfc70212c69b13ccd458c04b204db54513721c76/packages/waffle/kernel/core-ts/combined/kernel/layout.ts#L44) with bytes to spare. Each new launch must visibly fail, leave no stray window and keep existing windows responsive. Free capacity and confirm the launch succeeds only on explicit retry.
7. Check theme, wallpaper, font, layout and shortcut labels across reload. Search by alias and copy the installed path. Without clipboard support, select the same path by keyboard and touch. Check browser denial and loss of leadership. Launch an installed tool from search once PID 1 accepts that request. Close a command target mid-search and verify its replacement stays untouched. Lock mid-drag. Block Tab, shortcuts, pointer and touch behind the lock. Unlock to the same PID.
8. Compare snap hints to drops, maximize between bars, move windows across workspaces and restore an empty workspace. Close a secondary output and type into the same shell on Main. On a phone, type with the software keyboard, use Ctrl, swipe, reorder and dismiss cards, then return to Files.

Repeat changed short tests two or three times. Compare cold paint, first prompt, WM layout, drag workloads and bundle size against main on the same host. Keep timing out of correctness assertions.
