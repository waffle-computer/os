# Waffle OS ownership

| Boundary          | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/session/`    | Owns the firmware lifecycle for one runtime: capability checks, OPFS workspace lease, generation upgrades (including `/sbin` migration), `/etc/*` seeding, boot-critical unit pre-staging, kernel lazy-path materialization (`registerLazyPaths`), Wayland runtime setup, authenticated `/run/waffle-host.sock` server (`HostControlServer`), `TerminalIo` PTY bridges, PID 1 `runtime.boot('/sbin/init')`, and explicit live-session workspace release.                                                                                     |
| `src/compositor/` | Owns the generated Wayland wire tables, protocol server, damage mapper, revision latch, dedicated compositor Worker (`worker.ts`), scoped host clipboard pipe bridge (`selection-pipes.ts`), `zwp_text_input_v3` IME bridge (`ime-bridge.ts`), `zwp_pointer_constraints_v1`/`zwp_relative_pointer_v1` state (`pointer-constraints.ts`) and its page Pointer Lock controller (`pointer-lock.ts`), popup overlay (`popup-layer.ts`), cursor SHM controller (`cursor-dom.ts`), and `CompositorHost` (`host.ts`). Never imports `@waffle-os/**`. |
| `src/wm/`         | Owns the swappable vanilla HTML/CSS/TS window manager contract (`WindowTree`, floating, Niri-style scrolling, Hyprland-style tiling, mobile switcher), inverse-transform hit-testing, evdev/XKB keyboard state, UTF-16→UTF-8 IME session guards, and 128 px cursor CSS URL management. Never imports `@waffle-os/**`.                                                                                                                                                                                                                        |
| `src/terminal/`   | Owns one Ghostty instance per terminal window, font, theme, focus, touch-key Ctrl latch, and input forwarding to the attached `TerminalIo`. Has no runtime handle and keeps escape-sequence clipboard writes disabled.                                                                                                                                                                                                                                                                                                                       |
| `src/ui/`         | Owns `WmShell`, viewport/keyboard inset adaptation, host confirmation bar (`confirm-bar.ts`), halted/recovery/busy banners, multi-terminal orchestration, and touch keys. Prints no synthetic boot log; PID 1 and the guest shell own all normal console output.                                                                                                                                                                                                                                                                             |
| Waffle            | Manages files, writer exclusion, launch permissions, PID 1 root and orphan reparenting, processes, signals, termios, `/dev/console`, `/dev/pts/*`, lazy-path interception, and the program cache.                                                                                                                                                                                                                                                                                                                                            |
| Ghostty           | Parses VT sequences, encodes keys, fits the grid, and paints the terminal.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## Firmware boot and terminal design

Open Ghostty before acquiring the workspace and keep the primary view alive across reboots and retries. The browser host acts as firmware, hardware, and compositor: it mounts OPFS, migrates `/sbin` cleanly on pre-`/sbin` workspaces, seeds missing `/etc/*` configuration files without overwriting user edits, ensures boot-critical units (`init`, `hostctl`, `dash`, `bash`) are installed, registers remaining catalog paths and `/run/waffle-demos/` via `runtime.filesystem.registerLazyPaths`, opens the Wayland and host-control Unix sockets, and boots `/sbin/init` as PID 1 via `runtime.boot()`.

`/sbin/init` owns console output, `/etc/init.toml` parsing, `/run/init.sock`, child supervision, orphan reaping, and ordered shutdown (`SIGTERM` -> `SIGKILL` -> `sync(2)` -> `reboot(2)`). The default console shell is unmodified GNU `bash` (`/bin/bash --login`, with `/bin/sh` pointing to `/bin/dash`), which owns interactive line editing, history, job control, pipelines, and `$PATH` lookup. Opening an extra terminal calls `boot.openTerminal()`, waits for `terminal.ready`, keeps the master open across the handshake, and sends `open-tty` to PID 1 over the authenticated lifecycle connection. Closing a terminal drains buffered output with `closeAndDrain()` and notifies PID 1 via `close-tty`.

### Threat model and non-goals

Treat all guest processes, terminal escape sequences, and socket bytes as untrusted.

- **Authenticated PID 1 lifecycle channel:** `HostControlServer` binds `/run/waffle-host.sock` via `RuntimeLocalListener` and accepts at most one `init-lifecycle` registration per boot, verifying kernel-supplied `credentials.pid === 1` and `generation === booted.initImageGeneration`.
- **Host-owned confirmations:** Destructive host actions (`reset`, `pkg clean`, failed-reset recovery, and live workspace release) run through `src/ui/confirm-bar.ts` outside guest stdin/stdout. The confirmation bar is serialized (`EBUSY` on overlap), never intercepts global `Enter` while typing in Ghostty, cancels on `Escape` or client `SIGINT`/disconnect, and preserves `ownership.ts` fingerprint revalidation before retiring held generations.
- **Deliberate live-shell takeover:** While PID 1 is running, `onReleaseRequest` declines silent takeover immediately and shows a `[Release workspace]` bar in the owning tab. Only an explicit click powers off PID 1, checkpoints OPFS, and disposes the runtime. Unexpected ownership loss reports that ownership was lost without assuming another tab succeeded.
- **Bounded IPC:** `/run/waffle-host.sock` bounds request frames (16 KiB), outbound queues (64 KiB), write deadlines (5 s), and concurrent clients (32).

### Prior art and verification

[Linux](https://github.com/torvalds/linux) supplies PID 1 orphan reparenting, unhandled-signal immunity, `kill(-1, sig)`, and `reboot(2)` semantics. [BusyBox](https://git.busybox.net/busybox/) and [`gran-init`](https://github.com/loxal/gran) inform the single-threaded self-pipe reaper and ordered shutdown. [WebVM](https://github.com/leaningtech/webvm) and [v86](https://github.com/copy/v86) inform direct console boot and observed-screen verification. Test the built site on Chromium, Firefox, and WebKit across cold boot, lazy materialization, warm reload, multi-terminal exit/close, `hostctl` commands, confirmation guards, post-raw-mode PTY restoration, pre-`/sbin` upgrades, and live-shell takeover.

## Touch input and private previews

The UI lays out a scrollable key row on coarse pointers. At normal zoom it fits the existing grid to the visible viewport when a keyboard covers part of the layout. Ghostty still measures the cells. The terminal owns one Ctrl latch per open view and offers modified keys back to Ghostty before the PTY sees them. Paste and composition retain their original input types.

### Threat model and non-goals

The preview trusts a fixed build tree and serves regular files inside its canonical root. Every response carries isolation headers. Mesh controls access. There is no route for uploads or guest filesystem data. Concurrent changes to the staged files are outside this contract.

### Prior art and verification

Use Bun's file responses and HTTP server for the staged build. Vite preview remains the local development command. Follow the [Waffle PTY fixtures](https://github.com/waffle-computer/kernel/blob/6e3bce3a6b5ba618e651fb43f22bf5d6c4fbcf8b/packages/waffle/tests/fixtures/tty-guests.ts) and assemble a test guest with WABT. Verify signal delivery, terminal dimensions, raw-mode recovery after `SIGKILL`, and touch controls on the production build.

## System image

The build reads the package descriptors, checks the Wasm and archive digests, and hashes the layout and receipts independently of asset URLs. Only the bundled receipts authorize prepared execution. Waffle follows the chosen command path, checks permissions, and runs its bytes.

Cold boot installs only boot-critical units (`init`, `hostctl`, `dash`, `bash`) before starting PID 1. Remaining units download in the background (up to four at once) while `registerLazyPaths` materializes any invoked command or `/Lib/` file on demand and calls `markMaterialized` after each committed generation. Staged preview demos resolve on demand under `/run/waffle-demos/` into `/var/cache/waffle-demos/`.

Each generation under `/.waffle/images` has a completion manifest. The fixed links for `/usr`, `/bin`, `/sbin`, `/Lib`, and `/cross-build` pass through `/.waffle/current`. Upgrades from pre-`/sbin` workspaces create `/sbin -> /.waffle/current/sbin` durably when absent and derive required directories from each historical manifest so clean workspaces upgrade without holding old generations.

### Threat model and non-goals

Trust the build, Waffle's exclusive lease, and durable receipts. Treat downloads, guest edits, and interrupted writes as fallible. Use rooted handles that reject traversal through symlinks. A durable intent identifies unfinished work. Reconcile an uncertain switch before reclaiming space. Preserve unknown entries and stop on unexpected anchors.

An upgrade verifies the previous inventory and hardlinks matching files. Keep edited generations until the user has copied their changes and confirmed removal via the host confirmation bar. Reset validates the selected generation and home ancestors, replaces only `/home/user`, and reopens the same image. Neither operation promises offline delivery of the web application.

### Prior art and verification

[OSTree](https://ostreedev.github.io/ostree/atomic-upgrades/) publishes deployments as complete trees. [Nix profiles](https://nix.dev/manual/nix/stable/package-management/profiles.html) switch generations through links. Waffle supplies the durable switch and disk recovery. The Python package verifies and expands its own archive.

Test closed-tab remounts with payload requests blocked, cancelled lazy waits, executable copies, logical directories, interrupted upgrades, pre-`/sbin` clean and held-edit migrations, quota failures, edit retention, and live-shell takeover.

## Wayland compositor, window managers and display

`src/session/wayland.ts` prepares `/run/user/1000` (`0700`, refusing symlinks on every ancestor), binds the exclusive local Unix socket `wayland-0` through `runtime.network().listenLocal`, seals a NUL-terminated US QWERTY evdev XKB v1 keymap into an anonymous read-only transfer handle via `listener.createMemfd(keymapBytes, { name: 'xkb-keymap' })`, opens a private `readRects` port from `runtime.filesystem.createReadRectsPort()`, and supplies the revocable `GraphicsSession` to `runtime.boot()` so Wayland and WebGPU guests launched from any shell inherit it. `src/compositor/worker.ts` runs the generated Wayland protocol server in a dedicated ES module worker, reading damaged SHM rectangles over `readRects` without exposing guest shared memory, bridging host clipboard pipes via `createPipe`/`readPipe`/`writePipe`/`cancelPipe`, and transferring packed `ArrayBuffer` frames and cursor images to `CompositorHost`.

`src/wm/` defines the swappable HTML/CSS/TS window manager contract (`WindowTree` + floating, Niri-style horizontal scrolling, Hyprland-style binary tiling, and mobile single-window switcher). Swapping layouts detaches wrapper chrome while preserving `entry.mount` identity, Wayland connections, OffscreenCanvases, cursor CSS/hotspots, Ghostty grids/scrollback, focus, and the persistent off-WM `zwp_text_input_v3` composition textarea. `xdg_popup` surfaces mount on a parent-linked overlay outside window overflow clipping and dismiss topmost-first on `Escape` or outside clicks.

`vite.config.ts` disables `singleFileWorkers` while keeping ES worker output so the display worker's lazy GPU replay chunk stays code-split and is never fetched during terminal or SHM sessions.

### Threat model and non-goals

Treat every client socket stream, transferred descriptor, SHM pool size, damage rectangle, cursor bitmap, selection payload, and commit cadence as untrusted. Enforce per-client object, byte, FD, pool, buffer, surface, and frame-callback quotas in `WaylandServer`; cap host clipboard pipe transfers at 1 MiB and cancel in-flight transfers on focus change or blur; cap custom CSS cursor bitmaps at 128 × 128 logical pixels and revoke replaced object URLs; fail malformed streams or invalid SHM descriptors with protocol errors without affecting sibling clients or Ghostty. A client may lock or confine the pointer only on its own surface while that surface has pointer focus and the client has keyboard focus. Confinement clamps reported coordinates. A lock becomes `locked` only after the browser grants Pointer Lock to that surface's canvas. Escape, blur, focus changes, popup grabs and surface or client teardown end it with `unlocked`. A persistent lock re-arms only on the next click inside the surface. `CompositorHost` unmaps and disposes every display surface and popup, revokes cursor URLs, and terminates the compositor worker on session close, reset, or workspace release.

### WebGPU windows

Session lends the booted PID 1 tree one revocable graphics policy. Opening the display for the policy starts no GPU service. Only a guest's first GPU open supplies an image client. The page keeps that client and its display bindings private. The protocol worker identifies a window by connection, surface incarnation, and binding key. Only the display's acknowledged binding ID goes on the wire.

A redeemed ticket travels with the surface commit through the existing per-window presentation queue. The display owns credit. Its publication reply retires that buffer and its frame callbacks independently of other windows. Replacing a pending attach abandons the ticket. Acknowledging a changed window size retires the binding and requires a new one. Closing a session revokes the policy.

#### Threat model and non-goals

The worker advertises `waffle_webgpu_manager_v1` only on capable engines to connections marked graphics eligible by the runtime. The listener records the PID and image generation at connect time. The page matches both against the live GPU client before binding a canvas. After `exec`, an inherited socket still carries SHM frames. The new image must reconnect for GPU access. When the runtime aborts a client's signal, the page revokes that client's bindings, including outstanding bind requests.

Treat object IDs, dimensions, tickets, and timing as guest input. Never accept guest claims of identity. Reject stale replies after reuse, loss, or teardown. This slice covers desktop presentation. SDK event queues, Rust toolkit integration, and atomic scanout are outside its scope.

#### Prior art and verification

Follow [Wayland's buffer lifetime](https://gitlab.freedesktop.org/wayland/wayland/-/blob/main/protocol/wayland.xml) and [Weston's surface commits](https://gitlab.freedesktop.org/wayland/weston/-/blob/main/libweston/compositor.c). Waffle supplies GPU transport and publication, so the compositor needs no second renderer. Verify the wire extension first, then the worker and page round trip, including a tick before publication, independent windows, cancellation, and teardown. Run shell and SHM guests in the production build and check requests for premature replay downloads. Check real GPU pixels on adapter-capable engines.
