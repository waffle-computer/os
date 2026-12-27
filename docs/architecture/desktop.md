# Booting the Waffle OS desktop

**Approved · 27 December 2026**

A fresh visit to `/` must boot Waffle OS into Desktop with one interactive Bash terminal in Floating layout. Create a file in that shell, find and rename it in Files, save, reload and read it back in Bash. This must work on the production build with the published kernel and programs. Production is blocked on the prerequisites below.

## Prior art

[Limine](https://github.com/Limine-Bootloader/Limine/blob/6fc3a9586270de622bf92391b031f7767ee9cd84/CONFIG.md) separates automatic startup from the interruptible menu. Use the browser's actual load interval for the interrupt. [OS.js](https://github.com/os-js/osjs-client/blob/12717e22f2a6c8ea2021afc302a91dd2c66f25cb/src/application.js) ties windows to an application lifetime. Keep that boundary here. Adopting its filesystem or [WinBox](https://github.com/nextapps-de/winbox) would duplicate Waffle's storage or window management.

Borrow workspace moves in the [niri overview](https://github.com/niri-wm/niri/blob/87b894424e1e190517690de099542679a0eddb97/docs/wiki/Overview.md) and grouped actions with shortcut hints from [Ninja Keys](https://github.com/ssleptsov/ninja-keys/tree/8a47b207371139dc265f781c0df308eb46c8ec94). Use `fuzzysort` for ranking, the existing `@shaulavo/hotkeys` dispatcher for input, Kobalte for accessible controls and `smol-toml` for the [pinned Omarchy palettes](../../src/desktop/themes/LICENSE.txt).

## Production prerequisites

- The [release pin](../../scripts/release-pin.ts) requires catalog schema 6 and host interface 11. The digest-verified [programs-v0.0.43 catalog](https://packages.waffleos.dev/v1/program-releases/programs-v0.0.43/catalog.json) supplies schema 5 and interface 10. The [pinned runtime](../../package.json) at `0.0.211` also uses interface 10. The build rejects the catalog and typecheck rejects the fork module addresses in [`PreparedReceipt.copies`](../../scripts/manifest.ts). Pin a compatible published runtime and program release together and update the lockfile. Keep receipt and archive verification intact.
- The 27 December trial verified the archives for a local kernel pack and 48 rebuilt programs. Separate checks reached Bash and saved files across reload and tab handoff. The integrated Chromium page stopped at [`createReadRectsPort`](https://github.com/waffle-computer/kernel/blob/bfc70212c69b13ccd458c04b204db54513721c76/packages/waffle/kernel/page/api/windows.ts#L59). [Both shell modes open Wayland before PID 1](../../src/session/session.ts). The kernel must supply rectangle reads, descriptor transfer, memfd, pipes and graphics boot support. Qualify shared mappings with clients rebuilt against matching libc and preparation tools. Retest strict package types, test filesystem `fillPending` and Worker entry isolation. Keep the real display path and compiler checks enabled.

## Implementation plan and ownership

### 1. Show firmware on the first paint

Paint firmware in [the initial HTML](../../index.html) before module downloads finish. Let F2 or a tap interrupt [automatic startup](../../src/main.ts) until handoff. `?boot=menu` opens the same menu directly without loading Desktop, Ghostty or a session. Keep diagnostics read-only and require explicit confirmation for a home reset. Cancel unused downloads and retire firmware listeners before handing off once. Honor the selected or remembered Console mode. Otherwise start Desktop automatically. Remove delayed reveals, simulated progress and any extra splash. Report actual failures through the existing retry, update and recovery controls.

### 2. Attach Solid to the running shell

Have [the page entry](../../src/ui/desktop.ts) lazy-load `desktopPresentation` from `src/desktop/host.ts` only in Desktop mode. Use the [existing shell contract](composition.md#keep-a-shell-running-across-view-changes). `PageHost` retains the stage, one `ShellWm`, compositor, terminal mounts, prompts, status and session lifecycle. One `ShellBinding` connects the active presentation, panels, viewport and touch row. Keep one keyboard router per document. Replace the default Desktop controls and launcher together. Keep Solid out of the shell contract and Console bundle.

[Session](../../src/session/session.ts) owns the OPFS lease, verified image, Wayland and host control sockets, and `/sbin/init`. Present init's login shell through `Terminals` and Ghostty exactly once per boot. Preserve early typing. Wait for [shell readiness](owners.md#shell-readiness) before showing Ready. The session can reach `Phase.Ready` while Bash is still starting. A view replacement, save notification or unlock must never start another shell. Detach cancels input and releases view resources. Shutdown joins the final save and close and reports failures.

Follow [Solid 2](https://github.com/solidjs/solid/blob/da97ee49016e36eea306415ce14fe9112e696d92/documentation/solid-2.0/MIGRATION.md) and the [alternate consumer](../../tests/consumers/solid.ts). Render with `@solidjs/web`. Feed signals from host subscriptions, derive labels and lists with memos, key rows by stable IDs and use split effects for external writes. Bind committed refs in `onSettled`. Return cleanup for subscriptions and dispose each render root with its window or presentation.

### 3. Connect actions, windows and touch

Expose live capabilities through typed services. The command bar, taskbar, context menus and shortcut guide share available apps, installed tools, file search, settings and WM actions. Run tools through the guest. Route new terminals, clipboard decisions and power requests through the host. Followers can type into granted terminals. Only the leader can open new terminals, access the disk directly or control power. Omit unavailable apps and sample commands.

Use one launcher layer for [Raycast-style search](https://www.raycast.com/). Command+P on Mac and Alt+Shift+K elsewhere open it. Leave Ctrl+P to Readline. Capture the target before focus moves, dismiss, then recheck the active mount and command eligibility before using the same executor as the keyboard. Drop stale actions and search results.

The compact top bar and full-width taskbar sit outside the measured work area. Distinguish pinned, running and focused apps. [Each output](../../src/wm/engine/outputs.ts) owns its viewport, layout and selected workspace. Workspaces retain stable IDs, membership, focus history, floating rectangles, tile splits and column widths. One layout applies across workspaces. Restore membership and selection by stable keys. Keep minimized and inactive clients mounted and inert. The overview reads the frame and sends move commands. Reuse `WmViews` for drag, resize and cards. The engine computes snap previews and drops in work-area coordinates. Phones show one app above the handle and touch keys.

### 4. Connect Files and Settings

Expose a [rooted port](../../src/session/home/files.ts) through `Session.openDesktopFiles` only while this tab leads a ready session. It opens Bash's `/home/user` on the `waffle-os-home` OPFS disk. Files and search share the model and watch guest changes. Revoke the port and stop the watch on shutdown, reset or ownership loss. Close any port that finishes opening for an expired boot and discard stale reads. Use the session's save path for durability. Leave earlier workspaces untouched.

Files and Settings are local app windows. Keep their field input out of Ghostty and Wayland. [Settings](../../src/desktop/preferences/index.ts) validates browser preferences, caches a custom image locally and remembers layout from published WM frames. Apply the same palette to bars, apps, cards and lock through CSS, and to open and future terminals through `setTerminalAppearance`. Start with Tokyo Night, fetch other defaults in the background and defer extra images. A superseded load cannot overwrite the latest choice.

## Threat model & non-goals

Treat guest output, file names and contents, snapshots and theme data as untrusted. Render text literally, reject traversal and symlinks, check entry identity, prevent overwrite and confirm deletion. Accept validated colors and decoded images only. Never execute theme scripts. Keep destructive host prompts outside guest input. Lock cancels gestures and confines input to the clock and unlock screen. It provides neither authentication nor encryption. Editor, browser, agent, music and widgets have separate scope.

## Acceptance gates

1. Run the [verification map](../../AGENTS.md#verification-map) with frozen dependencies. Exercise the built site in Chromium, Firefox and WebKit. Record the pins, browser results and failures. Run changed short tests two or three times. Compare cold paint, first prompt, WM layout and drag workloads and bundle size against main on the same host. Investigate regressions separately from correctness assertions.
2. Hold the startup module and verify visible firmware, F2 and tap. Check menu request isolation, both mode choices, cancelled reset, failed boot and retry, halt and return to the menu. Confirm a fresh automatic boot reaches one prompt, executes a pipeline and opens an independent second shell. Replace the view and confirm both PIDs survive.
3. Write unique text in Bash. Find and preview it in Files, rename it, create a folder and file, then verify the bytes in Bash. Run `save`, reload and check both views. Confirm deletion, test a failed save and retry, and transfer leadership between tabs with Files open. The old port must refuse further writes.
4. Change theme, custom wallpaper, font and layout with terminals open. Check live colors, new windows, shortcut labels and reload. Launch a tool from search. Close a command target mid-search and verify its replacement is untouched. Lock mid-drag. Verify Tab, global shortcuts, pointer and touch cannot act behind the lock. Unlock to the same shell PID.
5. Move and resize live windows, compare snap hints to results, maximize between bars, reorder workspaces and move a window through the overview. Check focus, empty workspaces and snapshot restore. Move a terminal to another output and close that output. Confirm the same process still takes input on Main. Check [guest pixels and input](../../tests/e2e/integrated-gate.spec.ts). On a phone, type with the software keyboard, use Ctrl, swipe, reorder and dismiss cards, then return to Files.
6. Keep [the independent test entry](../preview.md#desktop-without-booting), sample clients and memory disk outside the production graph. Run `bun run desktop:build` and `bun run desktop:e2e` for isolated Chromium and WebKit checks. Only the integrated runs above qualify the product.
