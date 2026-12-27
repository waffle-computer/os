# Desktop shell

## Prior art

[Raycast](https://www.raycast.com/) puts search and actions in one list. [Ninja Keys](https://github.com/ssleptsov/ninja-keys) groups actions and hints. Waffle already owns focus and keyboard routing, so only [fuzzysort](https://github.com/farzher/fuzzysort) needs to join the command path. [niri](https://github.com/niri-wm/niri/wiki/Overview) keeps a strip per workspace and lets you move windows in the overview. [WinBox](https://github.com/nextapps-de/winbox) would duplicate Waffle's frame, drag and resize owners. [Omarchy](https://github.com/omacom/omarchy) supplies palettes and [backgrounds](https://github.com/omacom/omarchy-themes-backgrounds). Use [smol-toml](https://github.com/squirrelchat/smol-toml) for the data and [Kobalte](https://github.com/kobaltedev/kobalte) for accessible controls in the Solid 2 consumer.

## One shell, two bars

Start with one terminal in Floating. The top bar holds workspaces, the layout menu, clock, theme and lock. The taskbar holds the command button and pinned apps, with separate running and focused marks. The two bars are rows outside the measured stage. Maximizing fills that stage. A phone keeps one client visible and uses the existing card picker.

Keep the session, compositor, terminal renderer and window manager framework independent. Use a narrow presentation port over the existing `src/ui/shell/wm.ts` host. The fixture constructs the host in isolation. An eventual booted mount must take the existing PageHost instance and its terminal appearance callback. The desktop presents its own title bars and taskbar through that host. It reuses `WmViews` for mounting, drag hints, resize grips, window input and phone gestures. The new client kind for DOM apps fits the assigned rectangle. Files and Settings must never receive terminal or Wayland input. Solid owns the desktop presentation and disposes its subscriptions, app roots and commands as windows close. Tailwind v4 and a shared desktop stylesheet hold the palette, dimensions, spacing and placement. The stock firmware page remains independently buildable.

Use the existing layer stack and hosted dispatcher in `src/wm/`. The command panel occupies the launcher layer instead of mounting the stock menu beside another launcher. One searchable list combines the WM catalogue with available apps, files, settings, themes and workspace actions. Its icons, hints and shortcuts invoke the same operations. Bind Command+P on Apple platforms and Alt+Shift+K elsewhere through `@shaulavo/hotkeys`. The published package provides the hosted core. Ctrl+P stays with Readline. Capture the intended client before the launcher takes focus. After dismissal, check the target is still live and active before invoking the same WM command executor as the keyboard. Never retarget a vanished window. Lock puts a dismissible clock and then an unlock screen over the same session and blocks background input. The router cancels active gestures and excludes the background and its global shortcuts. Keep the background inert until unlock.

## Where the order splits

Today each logical output in `src/wm/engine/outputs.ts` owns a single order and focus history. Split those and the floating rectangles, split tree and column widths by workspace **inside the engine**. The output still owns its viewport. A workspace has a stable identity independent of its position in the switcher. Layout changes apply across workspaces. A workspace is local to its output and does not create a browser window or another engine.

The frame exposes a workspace summary for the switcher. Active order drives focus, arrangement, layout and phone cards. All live clients retain their mount and frame identity, including inactive and minimized windows. Keep the active presentation list separate. Inactive clients cannot receive focus or pointer input. Switching restores the selected workspace's front window, including an empty desktop. Moving a window transfers its membership once. Closing, output loss and restore must reach inactive windows too. Persist membership and active workspace alongside the existing restore keys. Keep the single-workspace path cheap.

Dragging onto an edge in Floating uses the same region placement as a named action. The WM computes the preview and the constrained result in work-area coordinates. Preserve existing tiling and column drops. In the overview, dragging a window to a workspace sends a move command. The overview reads the frame and keeps no second window order.

## Apps and data

Files reads a rooted Waffle filesystem through a session-owned port. Show directory entries, navigate, inspect content, create, rename and remove. Search uses the same entries. Refresh after mutations and discard superseded reads. Settings owns validated user preferences. The shell applies a selected theme as one set of CSS variables and a wallpaper, including open clients, phone cards and the lock screen. The engine owns the current layout. Settings observes it even after a shortcut and persists the preference. Apply a theme to terminal appearance and CSS from the same validated choice and ignore superseded loads. Preserve a user's own image locally. Start with Tokyo Night, load other bundled defaults in the background and defer extra images to the picker.

## Threat model and non-goals

Unit tests use Waffle’s Bun test filesystem. The browser fixture supplies a disposable memory-backed Waffle filesystem without booting and closes it on teardown. Both use the same rooted Files port. Host files, credentials, arbitrary site embedding and installation are out of scope. Treat names, contents, saved preferences, snapshots and theme data as untrusted. Render text literally, confine actions to the supplied root, reject traversal, avoid silent replacement and confirm deletion. Read only validated colors and image assets. Never run theme scripts. Lock hides the desktop and offers no encryption. The preview supplies terminal data until kernel window calls are available. It neither boots the OS nor replaces its kernel or terminal.

## Delivery and checks

1. Test the pure command search, settings, theme reading, and file actions against Waffle's test filesystem. Test workspace isolation, transfer, ordering, restoration and snap geometry in the existing WM suites.
2. Mount the same shell and apps from a separate preview entry with fixture data. Keep that entry and its dependencies out of the firmware graph. Verify keyboard and touch, switch layouts, drag between desktops, maximize between both bars, update a theme with clients open, lock and unlock, and exercise file mutations in Chromium and WebKit.
3. Run the repository gates. Include stale command targets, lock during a drag, Tab and global shortcuts while locked, empty workspaces, output loss and out-of-order theme changes. Compare the existing WM workloads before and after changes to the solve path. Report boot-dependent checks separately until the new kernel can run them.
