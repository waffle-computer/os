# Waffle OS ownership

| Boundary          | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/session/`    | Owns one runtime, its workspace lease, installed image, launch directory, base environment (`SHELL`, inline `TERMCAP`, `XDG_RUNTIME_DIR`, `WAYLAND_DISPLAY`), Wayland local listener, static US XKB keymap FD, VFS `readRects` port, and lazy display bridge. Tracks concurrent per-job lifetimes and per-terminal `TerminalChannel` PTYs; gates takeover on idle jobs, joins full-image publication before system-shell launches, applies `onLeaderExit: 'stop'` to foreground system shells, and joins all jobs before reset/close. |
| `src/compositor/` | Owns the generated Wayland wire tables, protocol server, damage mapper, revision latch, dedicated compositor Worker (`worker.ts`), scoped host clipboard pipe bridge (`selection-pipes.ts`), `zwp_text_input_v3` IME bridge (`ime-bridge.ts`), popup overlay (`popup-layer.ts`), cursor SHM controller (`cursor-dom.ts`), and `CompositorHost` (`host.ts`). Never imports `@waffle-os/**`.                                                                                                                                            |
| `src/wm/`         | Owns the swappable vanilla HTML/CSS/TS window manager contract (`WindowTree`, floating, Niri-style scrolling, Hyprland-style tiling, mobile switcher), inverse-transform hit-testing, evdev/XKB keyboard state, UTF-16→UTF-8 IME session guards, and 128 px cursor CSS URL management. Never imports `@waffle-os/**`.                                                                                                                                                                                                                 |
| `src/launcher/`   | Runs the per-terminal prompt and parses literal arguments. Passes directory and environment changes from `cd`, `export` and `unset` to `runForeground`. `exit` and `Ctrl-D` close only that terminal when sibling windows live; `poweroff`, `reboot` and confirmed `reset` remain session-wide.                                                                                                                                                                                                                                       |
| `src/terminal/`   | Owns one Ghostty instance per terminal window, font, theme, focus, prompt extension and subscriptions. Routes bytes to console prompts or the attached guest. Has no runtime handle and keeps escape-sequence clipboard writes disabled.                                                                                                                                                                                                                                                                                              |
| `src/ui/`         | Owns `WmShell`, viewport/keyboard inset adaptation, boot log, recovery prompts, multi-terminal orchestration and touch keys. Selects `initialProgram`.                                                                                                                                                                                                                                                                                                                                                                                |
| Waffle            | Manages files, writer exclusion, launch permissions, processes, signals, termios and the program cache.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Ghostty           | Parses VT sequences, encodes keys, fits the grid and paints the terminal.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Terminal design

Open Ghostty before acquiring the workspace. Keep the view alive across retries and discard the line editor and history when a session stops. Share executable lookup and cancellation with captured commands. A foreground command borrows one fresh PTY until its result settles. Stop input, close the master and join output before prompting again. Moving or hiding the view leaves the session running.

The UI selects the initial program. The session provides `SHELL=/bin/dash` and an inline `xterm-256color|xterm` `TERMCAP` entry through `defaults.env` without adding an `/etc` tree or global `PS1`. Launching `/bin/dash`, `/bin/sh` (`/usr/bin/sh`), or `/bin/bash` from the host joins publication of all remaining system image units through `Provisioner` outside the publication slot before attaching a PTY or spawning the shell (including resuming a partial pinned image after `resetHome()`, cancellable via `Ctrl-C`), so external commands run by the shell do not race `ENOENT`. Foreground system-shell launches pass `onLeaderExit: 'stop'` so exiting the shell tears down surviving background descendants and returns to the launcher cleanly without affecting sibling terminals, while captured and non-shell commands keep Waffle's default `'join'` policy.

Retiring `src/launcher/` and booting directly into an interactive shell remains a dedicated future cutover gated on four prerequisites: (1) runtime-owned guest-`execve` lazy materialization so cold-boot shell commands join `Provisioner` without racing `ENOENT`, (2) explicit workspace takeover consent for live shells and their process trees, (3) a host-controlled UX route for `status`, `pkg list|install|clean`, `save`, `reset`, `reboot`, and `poweroff` without introducing a second shell parser, and (4) a default-shell decision covering interactive line editing, history, and verified post-raw-mode PTY restoration.

### Threat model and non-goals

Treat input, files and guest output as untrusted. Parse literal arguments with unbash, send output to Ghostty and keep clipboard writes disabled. Require confirmation to reset home. The launcher has no shell evaluation or job control. The runtime owns process groups and signals. Use captured streams to check exact bytes when a guest exits.

### Prior art and verification

[WebVM](https://github.com/leaningtech/webvm) opens directly into a fitted console. Follow [v86](https://github.com/copy/v86) in testing observed console output. Ghostty supplies the terminal and line editor. Test the built site on Chromium, Firefox and WebKit, compare cold transfer and build size, and use captured streams for exact byte checks until the kernel provides a drain barrier.

Only a ready session accepts work. Close and reset stop admission before waiting for cleanup. Waffle holds the exclusive lease on the named OPFS root. Reset removes only `/home/user` and waits for a durable commit and a fresh session before reporting success.

## Touch input and private previews

The UI lays out a scrollable key row on coarse pointers. At normal zoom it fits the existing grid to the visible viewport when a keyboard covers part of the layout. Ghostty still measures the cells. The terminal owns one Ctrl latch per open view and offers modified keys back to Ghostty before the editor or PTY sees them. Paste and composition retain their original input types.

### Threat model and non-goals

The preview trusts a fixed build tree and serves regular files inside its canonical root. Every response carries isolation headers. Mesh controls access. There is no route for uploads or guest filesystem data. Concurrent changes to the staged files are outside this contract.

### Prior art and verification

Use Bun's file responses and HTTP server for the staged build. Vite preview remains the local development command. Follow the [Waffle PTY fixtures](https://github.com/waffle-computer/kernel/blob/6e3bce3a6b5ba618e651fb43f22bf5d6c4fbcf8b/packages/waffle/tests/fixtures/tty-guests.ts) and assemble a test guest with WABT. Verify signal delivery and terminal dimensions in the guest, then check echo and interrupts on its successor. Compare the production build and cold transfer with the previous terminal.

## System image

The build reads the package descriptors, checks the Wasm and archive digests, and hashes the layout and receipts independently of asset URLs. Only the bundled receipts authorize prepared execution. Waffle follows the chosen command path, checks permissions and runs its bytes.

The session publishes an empty image before the first prompt. Four downloads can run at once. Common commands come first. Python and its library publish together after the other downloads settle. A command can wait for an exact catalog path without occupying a PTY or the guest slot.

Each generation under `/.waffle/images` has a completion manifest. The fixed links for `/usr`, `/bin`, `/Lib` and `/cross-build` all pass through `/.waffle/current`. The session syncs the draft and its final name before switching that link. A matching boot reads the manifest and resumes only missing commands. The launcher keeps logical paths across switches.

### Threat model and non-goals

Trust the build, Waffle's exclusive lease and durable receipts. Treat downloads, guest edits and interrupted writes as fallible. Use rooted handles that reject traversal through symlinks. A durable intent identifies unfinished work. Reconcile an uncertain switch before reclaiming space. Preserve unknown entries and stop on unexpected anchors.

An upgrade verifies the previous inventory and hardlinks matching files. Keep edited generations until the user has copied their changes and confirmed removal. Reset validates the selected generation and home ancestors, replaces only `/home/user` and reopens the same image. Neither operation promises offline delivery of the web application.

### Prior art and verification

[OSTree](https://ostreedev.github.io/ostree/atomic-upgrades/) publishes deployments as complete trees. [Nix profiles](https://nix.dev/manual/nix/stable/package-management/profiles.html) switch generations through links. Waffle supplies the durable switch and disk recovery. The Python package verifies and expands its own archive.

Test closed-tab remounts with payload requests blocked, cancelled waits, executable copies, logical directories, interrupted upgrades, quota failures, edit retention and takeover during extraction. Compare cold and warm boots on the same engines.

## Wayland compositor, window managers and display

`src/session/wayland.ts` prepares `/run/user/1000` (`0700`, refusing symlinks on every ancestor), writes a NUL-terminated US QWERTY evdev XKB v1 keymap to `/run/user/1000/keymap.xkb` (`0444`; follow-up to migrate to a sealed `memfd` once host-side `memfd` creation with seals is exposed on `RuntimeLocalListener`), binds the exclusive local Unix socket `wayland-0` through `runtime.network().listenLocal`, opens the read-only keymap transfer handle via `listener.openFile`, opens a private `readRects` port from `runtime.filesystem.createReadRectsPort()`, and opens the display lazily for the first desktop command or surface. `src/compositor/worker.ts` runs the generated Wayland protocol server in a dedicated ES module worker, reading damaged SHM rectangles over `readRects` without exposing guest shared memory, bridging host clipboard pipes via `createPipe`/`readPipe`/`writePipe`/`cancelPipe`, and transferring packed `ArrayBuffer` frames and cursor images to `CompositorHost`.

`src/wm/` defines the swappable HTML/CSS/TS window manager contract (`WindowTree` + floating, Niri-style horizontal scrolling, Hyprland-style binary tiling, and mobile single-window switcher). Swapping layouts detaches wrapper chrome while preserving `entry.mount` identity, Wayland connections, OffscreenCanvases, cursor CSS/hotspots, Ghostty grids/scrollback, focus, and the persistent off-WM `zwp_text_input_v3` composition textarea. `xdg_popup` surfaces mount on a parent-linked overlay outside window overflow clipping and dismiss topmost-first on `Escape` or outside clicks.

`vite.config.ts` disables `singleFileWorkers` while keeping ES worker output so the display worker's lazy GPU replay chunk stays code-split and is never fetched during terminal or SHM sessions.

### Threat model and non-goals

Treat every client socket stream, transferred descriptor, SHM pool size, damage rectangle, cursor bitmap, selection payload and commit cadence as untrusted. Enforce per-client object, byte, FD, pool, buffer, surface and frame-callback quotas in `WaylandServer`; cap host clipboard pipe transfers at 1 MiB and cancel in-flight transfers on focus change or blur; cap custom CSS cursor bitmaps at 128 × 128 logical pixels and revoke replaced object URLs; fail malformed streams or invalid SHM descriptors with protocol errors without affecting sibling clients or Ghostty. `CompositorHost` unmaps and disposes every display surface and popup, revokes cursor URLs, and terminates the compositor worker on session close, reset or workspace takeover.

### WebGPU windows

Session lends each desktop command the same revocable graphics policy. Opening the display for the policy starts no GPU service. Only a guest's first GPU open supplies an image client. The page keeps that client and its display bindings private. The protocol worker identifies a window by connection, surface incarnation and binding key. Only the display's acknowledged binding ID goes on the wire.

A redeemed ticket travels with the surface commit through the existing per-window presentation queue. The display owns credit. Its publication reply retires that buffer and its frame callbacks independently of other windows. Replacing a pending attach abandons the ticket. Acknowledging a changed window size retires the binding and requires a new one. Closing a session revokes all command roots.

#### Threat model and non-goals

The worker advertises `waffle_webgpu_manager_v1` only on capable engines to connections marked graphics eligible by the runtime. The listener records the PID and image generation at connect time. The page matches both against the live GPU client before binding a canvas. After `exec`, an inherited socket still carries SHM frames. The new image must reconnect for GPU access. When the runtime aborts a client's signal, the page revokes that client's bindings, including outstanding bind requests.

Treat object IDs, dimensions, tickets and timing as guest input. Never accept guest claims of identity. Reject stale replies after reuse, loss or teardown. This slice covers desktop presentation. SDK event queues, Rust toolkit integration and atomic scanout are outside its scope.

#### Prior art and verification

Follow [Wayland's buffer lifetime](https://gitlab.freedesktop.org/wayland/wayland/-/blob/main/protocol/wayland.xml) and [Weston's surface commits](https://gitlab.freedesktop.org/wayland/weston/-/blob/main/libweston/compositor.c). Waffle supplies GPU transport and publication, so the compositor needs no second renderer. Verify the wire extension first, then the worker and page round trip, including a tick before publication, independent windows, cancellation and teardown. Run shell and SHM guests in the production build and check requests for premature replay downloads. Check real GPU pixels on adapter-capable engines.
